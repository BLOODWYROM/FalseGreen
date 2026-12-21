from pathlib import Path
from time import monotonic

import pytest

from engine.executor import WORKER_FLAG, Attempt, Evidence, execute
from engine.isolation import snapshot
from engine.policies import ExecutionPolicy
from engine.verification import Outcome

TARGET = Path("demo.py")
TESTS = Path("test_demo.py")


def run(project: Path, suite: str, **limits: float) -> list[Attempt]:
    (project / TARGET).write_text("def check():\n    assert False\n")
    (project / TESTS).write_text("import demo, pytest\n" + suite)
    policy = ExecutionPolicy.model_validate({"max_retries": 0, **limits})
    with snapshot(project, TARGET, TESTS) as source:
        return execute(source, TARGET, TESTS, policy, deadline=monotonic() + 15)


@pytest.mark.parametrize(
    "collected, completed, expected",
    [
        ((), (), Outcome.OTHER_FAILURE),
        (("a", "b"), ("a",), Outcome.OTHER_FAILURE),
        (("a", "a", "b"), ("b", "a", "a"), Outcome.PASSED),
        (("a", "a", "b"), ("a", "b", "b"), Outcome.OTHER_FAILURE),
    ],
)
def test_pass_requires_nonempty_collection_and_matching_completion_counts(
    collected: tuple[str, ...], completed: tuple[str, ...], expected: Outcome
) -> None:
    evidence = Evidence(
        collected=collected,
        completed=completed,
        passed=collected,
        failed_assertions=(),
        skipped=(),
        errors=(),
        collection_errors=(),
        target_imported=True,
    )
    assert evidence.classify(status=0) is expected


@pytest.mark.parametrize(
    "passed, failed, expected",
    [
        (("b", "a"), ("a",), Outcome.ASSERTION_FAILED),
        (("a", "b"), ("b",), Outcome.OTHER_FAILURE),
        (("a",), ("b",), Outcome.OTHER_FAILURE),
        (("a", "a"), ("c",), Outcome.OTHER_FAILURE),
    ],
)
def test_combined_pass_and_failure_counts_must_match_collection(
    passed: tuple[str, ...], failed: tuple[str, ...], expected: Outcome
) -> None:
    evidence = Evidence(
        collected=("a", "a", "b"),
        completed=("b", "a", "a"),
        passed=passed,
        failed_assertions=failed,
        skipped=(),
        errors=(),
        collection_errors=(),
        target_imported=True,
    )
    assert evidence.classify(status=1) is expected


def test_assertion_and_pass_evidence_are_collected_without_console_output(tmp_path: Path) -> None:
    (attempt,) = run(tmp_path, "def test_one(): assert True\ndef test_two(): assert 1 == 2\n")
    assert attempt.outcome is Outcome.ASSERTION_FAILED
    assert attempt.exit_status == 1
    assert attempt.duration_seconds > 0
    evidence = attempt.evidence
    assert evidence is not None and evidence.target_imported
    assert evidence.passed == ("test_demo.py::test_one",)
    assert evidence.failed_assertions == ("test_demo.py::test_two",)
    assert evidence.collected == evidence.completed


@pytest.mark.parametrize(
    "suite, expected",
    [
        ("def test_skip(): pytest.skip()", Outcome.SKIPPED),
        ("def test_impl(): demo.check()", Outcome.ERROR),
        ("def test_error(): 1/0", Outcome.ERROR),
        ("def test_bad(): raise AssertionError()", Outcome.ERROR),
        ("def test_fail(): pytest.fail('DID NOT RAISE')", Outcome.ERROR),
        (
            "def helper():\n    with pytest.raises(ValueError): pass\ndef test_helper(): helper()",
            Outcome.ERROR,
        ),
        ("def test_wrong():\n    with pytest.raises(ValueError): 1/0", Outcome.ERROR),
        ("def test_false(): assert False\ndef test_other(): 1/0", Outcome.ERROR),
        ("def test_false(): assert False\ndef test_skip(): pytest.skip()", Outcome.SKIPPED),
        ("@pytest.fixture\ndef f(): assert False\ndef test_fixture(f): pass", Outcome.ERROR),
        ("@pytest.mark.xfail\ndef test_expected(): assert False", Outcome.SKIPPED),
        ("", Outcome.OTHER_FAILURE),
    ],
)
def test_ambiguous_results_are_never_assertion_evidence(
    tmp_path: Path, suite: str, expected: Outcome
) -> None:
    (attempt,) = run(tmp_path, suite)
    assert attempt.outcome is expected


def test_direct_pytest_raises_assertions_are_evidence(tmp_path: Path) -> None:
    (attempt,) = run(
        tmp_path,
        """
def test_missing():
    with pytest.raises(ValueError):
        pass

def test_mismatch():
    with pytest.raises(ValueError, match='expected'):
        raise ValueError('different')
""",
    )
    assert attempt.outcome is Outcome.ASSERTION_FAILED
    assert attempt.evidence is not None
    assert attempt.evidence.failed_assertions == (
        "test_demo.py::test_missing",
        "test_demo.py::test_mismatch",
    )


def test_collection_errors_record_ids_not_exception_text(tmp_path: Path) -> None:
    (attempt,) = run(tmp_path, "raise RuntimeError('sensitive-value')")
    assert attempt.outcome is Outcome.ERROR
    assert attempt.evidence is not None
    assert attempt.evidence.collection_errors == ("test_demo.py",)
    assert "sensitive-value" not in attempt.model_dump_json()


def test_timeout_and_retry_limit(tmp_path: Path) -> None:
    attempts = run(
        tmp_path,
        "def test_wait():\n    import time\n    time.sleep(20)",
        timeout_seconds=0.25,
        max_retries=1,
    )
    assert len(attempts) == 2
    assert all(a.outcome is Outcome.TIMEOUT and a.evidence is None for a in attempts)


def test_expired_deadline_never_runs_a_test(tmp_path: Path) -> None:
    (tmp_path / TARGET).touch()
    (tmp_path / TESTS).touch()
    with pytest.raises(TimeoutError, match="budget exhausted"):
        execute(tmp_path, TARGET, TESTS, ExecutionPolicy(), deadline=monotonic() - 1)


def test_wrong_import_cannot_pass_even_with_status_zero(tmp_path: Path) -> None:
    (attempt,) = run(tmp_path, "import sys\ndel sys.modules['demo']\ndef test_ok(): pass")
    assert attempt.exit_status == 0
    assert attempt.outcome is Outcome.ERROR
    assert attempt.evidence is not None and not attempt.evidence.target_imported


def test_child_does_not_inherit_secrets_or_modify_parent_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("UNRELATED_PRIVATE_VALUE", "sensitive-value")
    (attempt,) = run(
        tmp_path,
        """
import os
from pathlib import Path
@pytest.mark.parametrize('arg', ['sensitive-value'])
def test_env(arg):
    assert 'UNRELATED_PRIVATE_VALUE' not in os.environ
    assert os.environ['FALSEGREEN_PYTEST_WORKER'] == '1'
    assert Path(demo.__file__).parent == Path.cwd()
    Path('side_effect').touch()
""",
    )
    assert attempt.outcome is Outcome.PASSED
    assert "sensitive-value" not in attempt.model_dump_json()
    assert not (tmp_path / "side_effect").exists()


def test_generated_selection_must_be_a_file(tmp_path: Path) -> None:
    (tmp_path / TARGET).touch()
    (tmp_path / TESTS).touch()
    (tmp_path / "suite").mkdir()
    with pytest.raises(ValueError, match="generated Python test file"):
        execute(
            tmp_path,
            TARGET,
            TESTS,
            ExecutionPolicy(),
            deadline=monotonic() + 10,
            generated=Path("suite"),
        )


def test_nested_execution_is_blocked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(WORKER_FLAG, "1")
    with pytest.raises(RuntimeError, match="recursive"):
        execute(tmp_path, TARGET, TESTS, ExecutionPolicy(), deadline=monotonic() + 10)

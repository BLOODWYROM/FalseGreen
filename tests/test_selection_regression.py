from pathlib import Path
from shutil import copyfile
from time import monotonic

import pytest

from engine.executor import execute
from engine.isolation import validate_selection
from engine.mutations import discover
from engine.policies import ExecutionPolicy
from engine.scoring import Classification
from engine.verification import Outcome, Verdict
from integrations.regression import GENERATED, validate
from integrations.repair import observation, verify_once


@pytest.mark.parametrize("tests", ["tests/test_demo.py", "tests", "demo.py"])
def test_selection_fixture_distinguishes_both_supported_forms_and_same_target(
    tmp_path: Path, tests: str
) -> None:
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/test_demo.py").touch()
    if tests == "demo.py":
        with pytest.raises(ValueError, match="distinct"):
            validate_selection(tmp_path, Path("demo.py"), Path(tests))
    else:
        assert validate_selection(tmp_path, Path("demo.py"), Path(tests)) is None


REJECTION = """from pathlib import Path
from engine.isolation import validate_selection

def test_same_target(tmp_path):
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/test_demo.py").touch()
    try:
        validate_selection(tmp_path, Path("demo.py"), Path("demo.py"))
    except ValueError:
        actual = "ValueError"
    else:
        actual = "accepted"
    assert actual == "ValueError"
"""


@pytest.mark.parametrize(
    "behavior, expected",
    [
        ("raise ValueError", Outcome.PASSED),
        ("return None", Outcome.ASSERTION_FAILED),
        ("raise OSError", Outcome.ERROR),
        ("raise TimeoutError", Outcome.ERROR),
        ("raise AssertionError", Outcome.ERROR),
    ],
)
def test_only_an_observed_comparison_counts_as_selection_evidence(
    tmp_path: Path, behavior: str, expected: Outcome
) -> None:
    target = Path("engine/isolation.py")
    (tmp_path / target.parent).mkdir()
    (tmp_path / target.parent / "__init__.py").touch()
    (tmp_path / target).write_text(
        f"def validate_selection(root, target, tests):\n    {behavior}\n"
    )
    proposal = {"kind": "case", "inputs": ["demo.py", "demo.py"], "expected": "ValueError"}
    site = validate(REJECTION, "validate_selection", proposal)
    (tmp_path / GENERATED).write_text(REJECTION)
    (attempt,) = execute(
        tmp_path,
        target,
        GENERATED,
        ExecutionPolicy(max_retries=0),
        deadline=monotonic() + 10,
        generated=GENERATED,
    )
    result = observation(attempt, site)
    assert result.outcome == expected
    assert result.site == (None if expected == Outcome.ERROR else site)
    assert not attempt.timed_out


@pytest.mark.parametrize(
    "selection, expected, detects",
    [
        ("tests/test_demo.py", "accepted", True),
        ("tests", "accepted", False),
        ("demo.py", "ValueError", False),
    ],
)
def test_actual_suffix_mutation_with_existing_isolation_suite(
    tmp_path: Path, selection: str, expected: str, detects: bool
) -> None:
    # Reproduce the original experiment without adding the new regression tests to
    # its baseline. Use real discovery, mutation application and pytest observation.
    target = Path("engine/isolation.py")
    suite = Path("tests/test_isolation.py")
    root = Path(__file__).resolve().parents[1]
    for path in (target, Path("engine/mutations.py"), suite):
        (tmp_path / path.parent).mkdir(exist_ok=True)
        copyfile(root / path, tmp_path / path)
    (tmp_path / "engine/__init__.py").touch()
    source = (tmp_path / target).read_text()
    (edit,) = (
        item
        for item in discover(target, source)
        if item.function == "validate_selection"
        and item.original_expression == 'tests.suffix != ".py"'
    )
    assert edit.modified_expression == 'tests.suffix == ".py"'
    (baseline,) = execute(
        tmp_path, target, suite, ExecutionPolicy(max_retries=0), deadline=monotonic() + 10
    )
    text = REJECTION.replace('Path("demo.py"))', f'Path("{selection}"))').replace(
        'assert actual == "ValueError"', f'assert actual == "{expected}"'
    )
    case = {"kind": "case", "inputs": ["demo.py", selection], "expected": expected}
    site = validate(text, edit.function, case)
    result = verify_once(tmp_path, suite, edit, text, baseline, proposal=case)
    assert result["baseline"] == Classification.SURVIVED
    assert result["verification"] == (Verdict.VERIFIED if detects else Verdict.INCONCLUSIVE)
    for version in ("original", "mutated"):
        for group in ("existing", "generated", "augmented"):
            row = result[f"{version}_{group}"]
            fails = detects and version == "mutated" and group != "existing"
            assert row["outcome"] == (Outcome.ASSERTION_FAILED if fails else Outcome.PASSED)
            assert row["suite_matched"] and row["target_imported"] and not row["collection_error"]
            if group != "existing":
                assert row["intended_assertion"] and row["assertion_id"] == site.assertion_id
    assert (tmp_path / target).read_text() == source


def test_non_python_selection_is_excluded_before_the_suffix_comparison(tmp_path: Path) -> None:
    (tmp_path / "demo.py").touch()
    (tmp_path / "test_demo.txt").touch()
    with pytest.raises(ValueError, match="unavailable or excluded"):
        validate_selection(tmp_path, Path("demo.py"), Path("test_demo.txt"))

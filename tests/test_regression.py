import pytest

from engine.executor import Attempt, Evidence
from engine.verification import Outcome
from integrations.regression import validate
from integrations.repair import observation, summarize

SELECTION = """from pathlib import Path
from engine.isolation import validate_selection


def test_valid_file(tmp_path):
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/test_demo.py").touch()
    try:
        validate_selection(tmp_path, Path("demo.py"), Path("tests/test_demo.py"))
    except ValueError:
        actual = "ValueError"
    else:
        actual = "accepted"
    assert actual == "accepted"
"""


def test_validation_predeclares_one_direct_assertion() -> None:
    site = validate(SELECTION, "validate_selection")
    assert site.node_id == "test_falsegreen_regression.py::test_valid_file"
    assert site.assertion_id == "15"


@pytest.mark.parametrize(
    "text",
    [
        "import os\n" + SELECTION,
        "# coding: utf-7\n" + SELECTION,
        SELECTION + "def test_other(): assert True\n",
        SELECTION.replace("tmp_path):", "tmp_path=exit()):"),
        SELECTION.replace("tmp_path):", "tmp_path: exit()):"),
        SELECTION.replace("def test", "@exit()\ndef test"),
        SELECTION.replace(".touch()", ".unlink()"),
        SELECTION.replace('Path("demo.py")', 'Path("../demo.py")'),
        SELECTION.replace("validate_selection(tmp_path", "Mock()(tmp_path"),
        SELECTION.replace("except ValueError", "except Exception"),
        SELECTION.replace('actual = "accepted"', 'actual = "ValueError"'),
        SELECTION.replace('actual == "accepted"', 'False == "accepted"'),
        SELECTION.replace('actual == "accepted"', 'validate_selection.__code__ == "x"'),
        SELECTION.replace('actual == "accepted"', 'actual == "accepted", exit()'),
    ],
)
def test_only_permitted_behavioral_operations_are_executable(text: str) -> None:
    with pytest.raises(ValueError):
        validate(text, "validate_selection")


def test_policy_contracts_allow_calls_but_not_mock_outcomes() -> None:
    retry = """from engine.policies import ExecutionPolicy
from engine.verification import Outcome
def test_limit():
    policy = ExecutionPolicy(max_retries=1)
    assert policy.should_retry(Outcome.ERROR, retries_used=1) == False
"""
    timeout = """from engine.policies import ExecutionPolicy
def test_deadline():
    policy = ExecutionPolicy(timeout_seconds=1)
    try:
        actual = policy.execution_timeout(remaining_seconds=0)
    except TimeoutError:
        actual = "TimeoutError"
    assert actual == "TimeoutError"
"""
    assert validate(retry, "ExecutionPolicy.should_retry").assertion_id == "5"
    assert validate(timeout, "ExecutionPolicy.execution_timeout").assertion_id == "8"
    with pytest.raises(ValueError):
        validate(retry.replace("Outcome.ERROR", "Mock()"), "ExecutionPolicy.should_retry")


@pytest.mark.parametrize("failure", [False, True])
def test_requires_observed_site_and_only_intended_failure(failure: bool) -> None:
    site = validate(SELECTION, "validate_selection")
    nodes = (site.node_id, "old")
    evidence = Evidence(
        collected=nodes,
        completed=nodes,
        target_imported=True,
        passed=("old",) if failure else nodes,
        failed_assertions=(site.node_id,) if failure else (),
        skipped=(),
        errors=(),
        collection_errors=(),
        observed=(site,),
    )
    attempt = Attempt(duration_seconds=0.1, exit_status=int(failure), evidence=evidence)
    assert observation(attempt, site).site == site
    for update in (
        {"observed": ()},
        {"observed": (site, site)},
        {"target_imported": False},
        {"collection_errors": ("old",)},
        {"skipped": ("old",)},
        {"failed_assertions": nodes, "passed": ()},
    ):
        other = attempt.model_copy(update={"evidence": evidence.model_copy(update=update)})
        assert observation(other, site).site is None
    missing = Attempt(duration_seconds=1, exit_status=None)
    assert observation(missing, site).outcome == Outcome.ERROR
    assert not summarize(missing, {}, site)["suite_matched"]


@pytest.mark.parametrize(
    "text, function",
    [
        (SELECTION, "ExecutionPolicy.batches"),
        (SELECTION, "_excluded"),
        (SELECTION, []),
        (None, "validate_selection"),
        (b"pass", "validate_selection"),
        ("def incomplete(", "validate_selection"),
        ("   ", "validate_selection"),
    ],
)
def test_invalid_candidate_or_source_is_rejected(text, function) -> None:
    with pytest.raises(ValueError):
        validate(text, function)


@pytest.mark.parametrize(
    "remaining, expected",
    [
        ("0", '"TimeoutError"'),
        ("-1", '"TimeoutError"'),
        ("True", "1"),
        ("1", "True"),
        ("1e400", "1"),
        ("9" * 400, "1"),
        ("0.25", "1"),
    ],
)
def test_invalid_direct_timeout_call(remaining: str, expected: str) -> None:
    text = f"""from engine.policies import ExecutionPolicy
def test_budget():
    policy = ExecutionPolicy(timeout_seconds=1)
    assert policy.execution_timeout(remaining_seconds={remaining}) == {expected}
"""
    with pytest.raises(ValueError):
        validate(text, "ExecutionPolicy.execution_timeout")


def test_direct_timeout_call_accepts_a_positive_budget() -> None:
    text = """from engine.policies import ExecutionPolicy
def test_budget():
    policy = ExecutionPolicy(timeout_seconds=1)
    assert policy.execution_timeout(remaining_seconds=0.25) == 0.25
"""
    assert validate(text, "ExecutionPolicy.execution_timeout").assertion_id == "4"

import pytest

from integrations.regression import validate

RETRY = """from engine.policies import ExecutionPolicy
from engine.verification import Outcome

def test_retry():
    policy = ExecutionPolicy(max_retries=1)
    assert policy.should_retry(Outcome.ERROR, retries_used=1) == False
"""
BUDGET = """from engine.policies import ExecutionPolicy

def test_budget():
    policy = ExecutionPolicy(timeout_seconds=2)
    try:
        actual = policy.execution_timeout(remaining_seconds=0)
    except TimeoutError:
        actual = "TimeoutError"
    assert actual == "TimeoutError"
"""


@pytest.mark.parametrize(
    "source, method, inputs, expected, wrong_inputs, wrong_expected",
    [
        (RETRY, "should_retry", [1, "ERROR", 1], False, [1, "TIMEOUT", 1], True),
        (RETRY, "should_retry", [1, "ERROR", 1], False, [True, "ERROR", 1], 0),
        (BUDGET, "execution_timeout", [2, 0], "TimeoutError", [2, -1], 0),
    ],
)
def test_valid_code_must_exercise_the_exact_reviewed_case(
    source, method, inputs, expected, wrong_inputs, wrong_expected
) -> None:
    function = f"ExecutionPolicy.{method}"
    proposal = {"kind": "case", "inputs": inputs, "expected": expected}
    assert validate(source, function, proposal) == validate(source, function)
    for change in (
        {"inputs": wrong_inputs},
        {"expected": wrong_expected},
        {"kind": "insufficient"},
        {"extra": "ignored"},
    ):
        with pytest.raises(ValueError):
            validate(source, function, proposal | change)

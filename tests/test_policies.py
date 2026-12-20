import math

import pytest
from pydantic import ValidationError

from engine.policies import ExecutionPolicy, is_candidate_eligible
from engine.verification import Outcome, RunResult


@pytest.mark.parametrize("problem", [Outcome.ERROR, Outcome.TIMEOUT])
def test_retry_limit_counts_retries_not_the_initial_attempt(problem: Outcome) -> None:
    policy = ExecutionPolicy(max_retries=2)
    assert policy.should_retry(problem, retries_used=0)
    assert policy.should_retry(problem, retries_used=1)
    assert not policy.should_retry(problem, retries_used=2)
    assert not policy.should_retry(problem, retries_used=3)
    assert not ExecutionPolicy(max_retries=0).should_retry(problem, retries_used=0)


@pytest.mark.parametrize(
    "outcome", [Outcome.PASSED, Outcome.ASSERTION_FAILED, Outcome.SKIPPED, Outcome.OTHER_FAILURE]
)
def test_no_retry_for_test_outcomes(outcome: Outcome) -> None:
    assert not ExecutionPolicy().should_retry(outcome, retries_used=0)


def test_negative_retry_count_cannot_extend_limit() -> None:
    with pytest.raises(ValidationError):
        ExecutionPolicy().should_retry(Outcome.TIMEOUT, retries_used=-1)


def test_timeout_cannot_exceed_either_budget() -> None:
    policy = ExecutionPolicy(timeout_seconds=10)
    assert policy.execution_timeout(remaining_seconds=120) == 10
    assert policy.execution_timeout(remaining_seconds=0.25) == 0.25


@pytest.mark.parametrize("remaining", [-0.01, 0])
def test_no_execution_after_deadline(remaining: float) -> None:
    with pytest.raises(TimeoutError, match="budget exhausted"):
        ExecutionPolicy().execution_timeout(remaining_seconds=remaining)


@pytest.mark.parametrize("remaining", [math.inf, -math.inf, math.nan])
def test_reject_nonfinite_budget(remaining: float) -> None:
    with pytest.raises(ValidationError):
        ExecutionPolicy().execution_timeout(remaining_seconds=remaining)


def test_batching_streams_without_losing_the_tail() -> None:
    policy = ExecutionPolicy(batch_size=2)
    candidates = iter(range(5))
    groups = policy.batches(candidates)
    assert next(groups) == (0, 1)
    assert list(groups) == [(2, 3), (4,)]
    assert list(policy.batches([])) == []


@pytest.mark.parametrize(
    "settings",
    [
        {"max_retries": -1},
        {"max_retries": True},
        {"timeout_seconds": 0},
        {"timeout_seconds": math.inf},
        {"timeout_seconds": math.nan},
        {"batch_size": 0},
        {"batch_size": 1.5},
        {"batch_size": "8"},
        {"batch_szie": 8},
    ],
)
def test_malformed_limits_fail_before_scheduling(settings: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        ExecutionPolicy.model_validate(settings)


def test_only_fresh_survivors_are_eligible() -> None:
    clean = RunResult(outcome=Outcome.PASSED)
    runs = {"original_existing": clean, "modified_existing": clean}
    assert is_candidate_eligible(**runs)
    assert not is_candidate_eligible(**runs, already_attempted=True)
    assert not is_candidate_eligible(**runs, known_equivalent=True)


@pytest.mark.parametrize("outcome", [o for o in Outcome if o is not Outcome.PASSED])
def test_nonpassing_suite_on_either_version_blocks_generation(outcome: Outcome) -> None:
    clean = RunResult(outcome=Outcome.PASSED)
    failed = RunResult(outcome=outcome)
    assert not is_candidate_eligible(original_existing=failed, modified_existing=clean)
    assert not is_candidate_eligible(original_existing=clean, modified_existing=failed)

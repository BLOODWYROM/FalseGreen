import pytest

from engine.executor import Attempt, Evidence
from engine.scoring import Classification, classify, detection_score


def attempt(*, assertion: bool = False, node: str = "test_one", status: int = 0) -> Attempt:
    evidence = Evidence(
        collected=(node,),
        completed=(node,),
        passed=() if assertion else (node,),
        failed_assertions=(node,) if assertion else (),
        skipped=(),
        errors=(),
        collection_errors=(),
        target_imported=True,
    )
    return Attempt(duration_seconds=0.1, exit_status=status, evidence=evidence)


def test_only_matched_suites_can_produce_a_decision() -> None:
    clean = attempt()
    failed = attempt(assertion=True, status=1)
    assert classify(clean, clean) is Classification.SURVIVED
    assert classify(clean, failed) is Classification.DETECTED
    assert classify(failed, clean) is Classification.BASELINE_FAILED
    assert classify(clean, attempt(node="test_two")) is Classification.INCONCLUSIVE
    assert classify(clean, attempt(assertion=True)) is Classification.INCONCLUSIVE
    assert classify(clean, attempt(status=1)) is Classification.INCONCLUSIVE
    timeout = Attempt(duration_seconds=1, exit_status=None, timed_out=True)
    assert classify(clean, timeout) is Classification.INCONCLUSIVE


def test_only_conclusive_results_contribute_to_score() -> None:
    results = [
        Classification.DETECTED,
        Classification.SURVIVED,
        Classification.SURVIVED,
        Classification.INCONCLUSIVE,
        Classification.BASELINE_FAILED,
    ]
    assert detection_score(results) == pytest.approx(100 / 3)
    assert detection_score([Classification.SURVIVED]) == 0
    assert detection_score([Classification.DETECTED]) == 100
    assert detection_score([]) is None
    assert detection_score([Classification.INCONCLUSIVE]) is None

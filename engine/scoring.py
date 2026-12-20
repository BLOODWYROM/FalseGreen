"""Score only comparable, conclusive runs of the existing suite."""

from collections import Counter
from collections.abc import Iterable
from enum import StrEnum

from engine.executor import Attempt
from engine.verification import Outcome


class Classification(StrEnum):
    DETECTED = "DETECTED"
    SURVIVED = "SURVIVED"
    INCONCLUSIVE = "INCONCLUSIVE"
    BASELINE_FAILED = "BASELINE_FAILED"


def classify(baseline: Attempt, modified: Attempt) -> Classification:
    if baseline.outcome is not Outcome.PASSED or baseline.evidence is None:
        return Classification.BASELINE_FAILED
    if modified.evidence is None or Counter(baseline.evidence.collected) != Counter(
        modified.evidence.collected
    ):
        return Classification.INCONCLUSIVE
    match modified.outcome:
        case Outcome.ASSERTION_FAILED:
            return Classification.DETECTED
        case Outcome.PASSED:
            return Classification.SURVIVED
        case _:
            return Classification.INCONCLUSIVE


def detection_score(results: Iterable[Classification]) -> float | None:
    """Percentage detected, or no score when there are no conclusive experiments."""
    counts = Counter(results)
    detected = counts[Classification.DETECTED]
    denominator = detected + counts[Classification.SURVIVED]
    return detected / denominator * 100 if denominator else None

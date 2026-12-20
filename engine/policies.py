"""Pure scheduling decisions; these functions never start or retry a process."""

from collections.abc import Iterable, Iterator
from itertools import batched

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    NonNegativeInt,
    PositiveInt,
    validate_call,
)

from engine.verification import Outcome, RunResult


class ExecutionPolicy(BaseModel):
    """Limits for one run. Retries exclude the initial attempt."""

    model_config = ConfigDict(frozen=True, strict=True, extra="forbid")

    max_retries: NonNegativeInt = 2
    timeout_seconds: FiniteFloat = Field(default=60.0, gt=0)
    batch_size: PositiveInt = 8

    @validate_call(config=ConfigDict(strict=True))
    def should_retry(self, outcome: Outcome, *, retries_used: NonNegativeInt) -> bool:
        """Retry execution problems, never a test result or skipped test."""
        return outcome in (Outcome.ERROR, Outcome.TIMEOUT) and retries_used < self.max_retries

    @validate_call(config=ConfigDict(strict=True))
    def execution_timeout(self, *, remaining_seconds: FiniteFloat) -> float:
        """Bound one attempt by the remaining overall budget, including retries."""
        if remaining_seconds <= 0:
            raise TimeoutError("run budget exhausted")
        return min(self.timeout_seconds, remaining_seconds)

    def batches[T](self, candidates: Iterable[T]) -> Iterator[tuple[T, ...]]:
        """Consume candidates lazily, preserving order and the final partial batch."""
        return batched(candidates, self.batch_size, strict=False)


def is_candidate_eligible(
    *,
    original_existing: RunResult,
    modified_existing: RunResult,
    already_attempted: bool = False,
    known_equivalent: bool = False,
) -> bool:
    """Only new surviving mutations with a clean baseline warrant generation."""
    return (
        not already_attempted
        and not known_equivalent
        and original_existing.outcome is Outcome.PASSED
        and modified_existing.outcome is Outcome.PASSED
    )

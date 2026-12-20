"""Classify structured evidence, never pytest exit codes or output substrings."""

from enum import StrEnum
from typing import Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Outcome(StrEnum):
    PASSED = "PASSED"
    ASSERTION_FAILED = "ASSERTION_FAILED"
    ERROR = "ERROR"
    SKIPPED = "SKIPPED"
    TIMEOUT = "TIMEOUT"
    OTHER_FAILURE = "OTHER_FAILURE"


class Verdict(StrEnum):
    VERIFIED = "VERIFIED"
    ALREADY_DETECTED = "ALREADY_DETECTED"
    INVALID_TEST = "INVALID_TEST"
    INCONCLUSIVE = "INCONCLUSIVE"
    BASELINE_FAILED = "BASELINE_FAILED"


class _Evidence(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)


class AssertionSite(_Evidence):
    """A pytest node (including parameters) and a unique assertion within it."""

    node_id: str = Field(pattern=r"\S")
    assertion_id: str = Field(pattern=r"\S")


class RunResult(_Evidence):
    """Summary of one run supplied by a trusted test runner.

    PASSED means all selected tests ran and passed. ASSERTION_FAILED means a
    test-body assertion, not an exception in the implementation or a fixture.
    For a generated test, `site` identifies the observed passing or failing
    assertion. Mixed or ambiguous failures must be reported as OTHER_FAILURE.
    """

    outcome: Outcome
    site: AssertionSite | None = None

    @model_validator(mode="after")
    def check_site(self) -> Self:
        if self.site is not None and self.outcome not in (Outcome.PASSED, Outcome.ASSERTION_FAILED):
            raise ValueError("only a pass or assertion failure can carry an assertion site")
        return self


class VerificationCase(_Evidence):
    """Four runs for the same mutation, with intent fixed before execution."""

    original_existing: RunResult
    modified_existing: RunResult
    original_generated: RunResult
    modified_generated: RunResult
    intended: AssertionSite


def verify(case: VerificationCase) -> Verdict:
    """Evaluate the existing suite first, then the generated test in isolation."""
    if case.original_existing.outcome is not Outcome.PASSED:
        return Verdict.BASELINE_FAILED
    if case.modified_existing.outcome is Outcome.ASSERTION_FAILED:
        return Verdict.ALREADY_DETECTED
    if case.modified_existing.outcome is not Outcome.PASSED:
        return Verdict.INCONCLUSIVE

    original = case.original_generated
    if original.outcome is Outcome.ASSERTION_FAILED:
        return Verdict.INVALID_TEST
    if original.outcome is not Outcome.PASSED or original.site != case.intended:
        return Verdict.INCONCLUSIVE

    modified = case.modified_generated
    if modified.outcome is Outcome.ASSERTION_FAILED and modified.site == case.intended:
        return Verdict.VERIFIED
    return Verdict.INCONCLUSIVE

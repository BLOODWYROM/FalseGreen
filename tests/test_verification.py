import pytest
from pydantic import ValidationError

from engine.verification import AssertionSite, Outcome, RunResult, Verdict, VerificationCase, verify

TARGET = AssertionSite(node_id="test_prices.py::test_total[zero]", assertion_id="total == 0")
SUITE_PASS = RunResult(outcome=Outcome.PASSED)
TEST_PASS = RunResult(outcome=Outcome.PASSED, site=TARGET)
TEST_FAIL = RunResult(outcome=Outcome.ASSERTION_FAILED, site=TARGET)


def case(**overrides: RunResult) -> VerificationCase:
    runs = {
        "original_existing": SUITE_PASS,
        "modified_existing": SUITE_PASS,
        "original_generated": TEST_PASS,
        "modified_generated": TEST_FAIL,
    }
    return VerificationCase(intended=TARGET, **(runs | overrides))


def test_verified_evidence_survives_json_transport() -> None:
    evidence = VerificationCase.model_validate_json(case().model_dump_json())
    assert verify(evidence) is Verdict.VERIFIED


@pytest.mark.parametrize("outcome", [o for o in Outcome if o is not Outcome.PASSED])
def test_bad_baseline_takes_precedence_over_existing_detection(outcome: Outcome) -> None:
    evidence = case(original_existing=RunResult(outcome=outcome), modified_existing=TEST_FAIL)
    assert verify(evidence) is Verdict.BASELINE_FAILED


def test_existing_suite_detects_change_before_generated_test_is_considered() -> None:
    evidence = case(
        modified_existing=RunResult(outcome=Outcome.ASSERTION_FAILED),
        original_generated=TEST_FAIL,
    )
    assert verify(evidence) is Verdict.ALREADY_DETECTED


def test_generated_assertion_failing_on_original_is_invalid() -> None:
    assert verify(case(original_generated=TEST_FAIL)) is Verdict.INVALID_TEST


def test_passing_on_both_versions_does_not_detect_mutation() -> None:
    assert verify(case(modified_generated=TEST_PASS)) is Verdict.INCONCLUSIVE


@pytest.mark.parametrize("run", ["modified_existing", "original_generated", "modified_generated"])
@pytest.mark.parametrize(
    "outcome", [Outcome.SKIPPED, Outcome.TIMEOUT, Outcome.ERROR, Outcome.OTHER_FAILURE]
)
def test_non_assertion_outcomes_are_not_evidence(run: str, outcome: Outcome) -> None:
    assert verify(case(**{run: RunResult(outcome=outcome)})) is Verdict.INCONCLUSIVE


@pytest.mark.parametrize(
    "site",
    [
        None,
        AssertionSite(node_id=TARGET.node_id, assertion_id="currency == 'USD'"),
        AssertionSite(node_id="test_prices.py::test_total[one]", assertion_id=TARGET.assertion_id),
    ],
)
def test_both_generated_runs_must_observe_the_predeclared_assertion(
    site: AssertionSite | None,
) -> None:
    passed = RunResult(outcome=Outcome.PASSED, site=site)
    failed = RunResult(outcome=Outcome.ASSERTION_FAILED, site=site)
    assert verify(case(original_generated=passed)) is Verdict.INCONCLUSIVE
    assert verify(case(modified_generated=failed)) is Verdict.INCONCLUSIVE
    assert (
        verify(case(original_generated=passed, modified_generated=failed)) is Verdict.INCONCLUSIVE
    )


@pytest.mark.parametrize("node, assertion", [("", "total"), ("test_total", " \t")])
def test_empty_identity_is_not_evidence(node: str, assertion: str) -> None:
    with pytest.raises(ValidationError):
        AssertionSite(node_id=node, assertion_id=assertion)


def test_execution_error_cannot_be_tagged_as_an_assertion() -> None:
    with pytest.raises(ValidationError, match="only a pass or assertion failure"):
        RunResult(outcome=Outcome.ERROR, site=TARGET)


def test_rejects_extra_failure_information_instead_of_silently_dropping_it() -> None:
    with pytest.raises(ValidationError, match="extra_forbidden"):
        RunResult.model_validate({**TEST_FAIL.model_dump(), "timed_out": True})

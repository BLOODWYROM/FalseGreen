from dataclasses import replace
from pathlib import Path

import pytest

from engine.executor import Attempt, Evidence
from engine.mutations import discover
from engine.runner import run
from engine.scoring import Classification
from engine.verification import Outcome, Verdict
from integrations.regression import GENERATED, validate
from integrations.repair import repair, verify_once

TARGET = Path("engine/policies.py")
TESTS = Path("tests")
POLICY = """class ExecutionPolicy:
    def __init__(self, timeout_seconds):
        self.limit = timeout_seconds

    def execution_timeout(self, *, remaining_seconds):
        if remaining_seconds <= 0:
            raise TimeoutError
        return min(self.limit, remaining_seconds)
"""
EXISTING = """from engine.policies import ExecutionPolicy
from pathlib import Path

def test_positive():
    policy = ExecutionPolicy(timeout_seconds=1)
    assert policy.execution_timeout(remaining_seconds=2) == 1
"""
REGRESSION = """from engine.policies import ExecutionPolicy

def test_deadline():
    policy = ExecutionPolicy(timeout_seconds=1)
    try:
        actual = policy.execution_timeout(remaining_seconds=0)
    except TimeoutError:
        actual = "TimeoutError"
    assert actual == "TimeoutError"
"""


@pytest.mark.parametrize("conflict", [False, True])
def test_repair_in_disposable_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, conflict: bool
) -> None:
    monkeypatch.chdir(tmp_path)
    TARGET.parent.mkdir()
    (TARGET.parent / "__init__.py").touch()
    TARGET.write_text(POLICY)
    TESTS.mkdir()
    extra = f"    assert not Path('{GENERATED}').exists()\n" if conflict else ""
    (TESTS / "test_budget.py").write_text(EXISTING + extra)
    report = run(tmp_path, TARGET, TESTS)
    (trial,) = report.trials
    assert trial.classification == Classification.SURVIVED
    request = {"report": report.run_id, "mutation_id": trial.mutation.mutation_id}
    identity = repair({**request, "action": "prepare"})
    request.update(identity=identity, text=REGRESSION)
    assert repair({**request, "action": "validate"})["valid"]
    assert not repair({**request, "action": "validate", "text": None})["valid"]
    result = repair({**request, "action": "verify"})
    assert result["verification"] == (Verdict.INCONCLUSIVE if conflict else Verdict.VERIFIED)
    assert result["baseline"] == Classification.SURVIVED
    assert result["original_augmented"]["outcome"] == (
        Outcome.ASSERTION_FAILED if conflict else Outcome.PASSED
    )
    assert result["mutated_augmented"]["intended_assertion"] is not conflict
    for version, outcome in (("original", Outcome.PASSED), ("mutated", Outcome.ASSERTION_FAILED)):
        assert result[f"{version}_existing"]["outcome"] == Outcome.PASSED
        assert result[f"{version}_generated"]["outcome"] == outcome
        assert result[f"{version}_generated"]["intended_assertion"]
        for suite in ("existing", "generated", "augmented"):
            assert result[f"{version}_{suite}"]["suite_matched"]
    assert not GENERATED.exists()
    assert TARGET.read_text() == POLICY
    (TESTS / "changed.py").touch()
    with pytest.raises(ValueError, match="project changed"):
        repair({**request, "action": "verify"})
    GENERATED.touch()
    with pytest.raises(ValueError, match="path unavailable"):
        repair({**request, "action": "prepare"})


(EDIT,) = discover(TARGET, POLICY)
SITE = validate(REGRESSION, EDIT.function)
OLD = "tests/test_budget.py::test_positive"
NEW = SITE.node_id
RUNS = (
    "original_existing",
    "mutated_existing",
    "original_augmented",
    "mutated_augmented",
    "original_generated",
    "mutated_generated",
)


def attempt(nodes: tuple[str, ...], failures: tuple[str, ...] = (), **changes) -> Attempt:
    evidence = Evidence(
        collected=nodes,
        completed=nodes,
        passed=tuple(node for node in nodes if node not in failures),
        failed_assertions=failures,
        observed=(SITE,) if NEW in nodes else (),
        target_imported=True,
        skipped=(),
        errors=(),
        collection_errors=(),
    )
    return Attempt(
        duration_seconds=0.1,
        exit_status=int(bool(failures)),
        evidence=evidence.model_copy(update=changes),
    )


def check_runs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **overrides) -> dict:
    runs = {
        "original_existing": attempt((OLD,)),
        "mutated_existing": attempt((OLD,)),
        "original_augmented": attempt((OLD, NEW)),
        "mutated_augmented": attempt((OLD, NEW), (NEW,)),
        "original_generated": attempt((NEW,)),
        "mutated_generated": attempt((NEW,), (NEW,)),
        **overrides,
    }

    def execute(source, target, tests, policy, *, mutation, generated, deadline):
        version = "mutated" if mutation else "original"
        suite = "generated" if tests == GENERATED else "augmented" if generated else "existing"
        return [runs.pop(f"{version}_{suite}")]

    monkeypatch.setattr("integrations.repair.execute", execute)
    result = verify_once(tmp_path, TESTS, EDIT, REGRESSION, attempt((OLD,)))
    assert not runs
    return result


@pytest.mark.parametrize("name", RUNS)
@pytest.mark.parametrize("problem", ["missing", "timeout", "incomplete", "collection"])
def test_every_run_requires_complete_matching_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, problem: str
) -> None:
    nodes = (
        (OLD,)
        if name.endswith("existing")
        else (NEW,)
        if name.endswith("generated")
        else (OLD, NEW)
    )
    failures = (NEW,) if name.startswith("mutated") and NEW in nodes else ()
    if problem == "collection":
        # Internally consistent evidence for the wrong collection, including duplicates.
        bad = attempt((*nodes, OLD), failures)
    elif problem == "incomplete":
        bad = attempt(nodes, failures, completed=nodes[:-1])
    else:
        bad = Attempt(duration_seconds=10, exit_status=None, timed_out=problem == "timeout")
    result = check_runs(tmp_path, monkeypatch, **{name: bad})
    assert result["verification"] != Verdict.VERIFIED
    if problem == "collection":
        assert not result[name]["suite_matched"]
    if problem == "timeout":
        assert result[name]["outcome"] == Outcome.TIMEOUT


@pytest.mark.parametrize(
    "name, conflicting",
    [
        ("original_augmented", attempt((OLD, NEW), (OLD,))),
        ("original_augmented", attempt((OLD, NEW), observed=())),
        ("mutated_augmented", attempt((OLD, NEW))),
        ("mutated_augmented", attempt((OLD, NEW), (OLD,))),
        ("mutated_augmented", attempt((OLD, NEW), (OLD, NEW))),
        ("mutated_augmented", attempt((OLD, NEW), (NEW,), observed=(SITE, SITE))),
        ("mutated_augmented", attempt((OLD, NEW), (NEW,), errors=(OLD,))),
        ("mutated_augmented", attempt((OLD, NEW), (NEW,), collection_errors=(OLD,))),
        ("mutated_augmented", attempt((OLD, NEW), (NEW,), skipped=(OLD,))),
        ("mutated_generated", attempt((NEW,))),
    ],
)
def test_conflicting_results_are_inconclusive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, conflicting: Attempt
) -> None:
    result = check_runs(tmp_path, monkeypatch, **{name: conflicting})
    assert result["verification"] == Verdict.INCONCLUSIVE


def test_expired_worker_budget_is_not_a_test_assertion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def expired(*args, **kwargs):
        raise TimeoutError("run budget exhausted")

    monkeypatch.setattr("integrations.repair.execute", expired)
    result = verify_once(tmp_path, TESTS, EDIT, REGRESSION, attempt((OLD,)))
    assert result["verification"] == Verdict.BASELINE_FAILED
    for name in RUNS:
        assert result[name]["outcome"] == Outcome.TIMEOUT
        assert not result[name]["intended_assertion"]


def test_fresh_suite_must_match_report_even_if_both_versions_agree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    changed = attempt(("another",))
    result = check_runs(tmp_path, monkeypatch, original_existing=changed, mutated_existing=changed)
    assert result["baseline"] == Classification.SURVIVED
    assert result["verification"] == Verdict.INCONCLUSIVE


@pytest.mark.parametrize(
    "edit",
    [replace(EDIT, path="engine/isolation.py"), replace(EDIT, function="ExecutionPolicy.batches")],
)
def test_reject_unsupported_candidate_before_execution(tmp_path: Path, edit) -> None:
    with pytest.raises(ValueError, match="unsupported regression candidate"):
        verify_once(tmp_path, TESTS, edit, REGRESSION, attempt((OLD,)))
    assert not (tmp_path / GENERATED).exists()

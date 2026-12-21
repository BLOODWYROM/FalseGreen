"""Independent, fail-closed pytest verification for an Omega repair attempt."""

import hashlib
import json
import sys
from collections import Counter
from pathlib import Path
from time import monotonic

from engine.executor import Attempt, execute
from engine.isolation import snapshot
from engine.mutations import Mutation, discover
from engine.policies import ExecutionPolicy
from engine.scoring import Classification, classify
from engine.verification import AssertionSite, Outcome, RunResult, Verdict, VerificationCase, verify
from integrations.omega_reports import (
    checked_report,
    checked_survivors,
    report_digest,
    report_selection,
)
from integrations.regression import GENERATED, TARGETS, validate
from integrations.repair_evidence import EvidenceLog


def fingerprint(source: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(source.rglob("*.py")):
        if path.is_file():
            digest.update(path.relative_to(source).as_posix().encode() + b"\0")
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def observation(attempt: Attempt, intended: AssertionSite) -> RunResult:
    evidence = attempt.evidence
    outcome = attempt.outcome
    if (
        evidence
        and evidence.observed == (intended,)
        and (
            (outcome == Outcome.PASSED and intended.node_id in evidence.passed)
            or (
                outcome == Outcome.ASSERTION_FAILED
                and evidence.failed_assertions == (intended.node_id,)
            )
        )
    ):
        return RunResult(outcome=outcome, site=intended)
    return RunResult(outcome=outcome)


def summarize(attempt: Attempt, nodes: Counter[str], site: AssertionSite | None) -> dict:
    evidence = attempt.evidence
    return {
        "outcome": attempt.outcome,
        "target_imported": bool(evidence and evidence.target_imported),
        "collection_error": bool(evidence and evidence.collection_errors),
        "suite_matched": bool(evidence and Counter(evidence.collected) == nodes),
        "intended_assertion": bool(site and observation(attempt, site).site),
        "duration_seconds": attempt.duration_seconds,
    }


def _check_candidate(edit: Mutation) -> None:
    if TARGETS.get(edit.function) != edit.path:
        raise ValueError("unsupported regression candidate")


def verify_once(
    source: Path,
    tests: Path,
    edit: Mutation,
    text: str,
    baseline: Attempt,
    *,
    proposal: dict | None = None,
    receipts: EvidenceLog | None = None,
) -> dict:
    _check_candidate(edit)
    site = validate(text, edit.function, proposal)
    log = receipts or EvidenceLog({})
    if not baseline.evidence or baseline.outcome != Outcome.PASSED:
        raise ValueError("missing baseline")
    existing = Counter(baseline.evidence.collected)
    generated = Counter([site.node_id])
    if site.node_id in existing:
        raise ValueError("regression already exists")
    policy = ExecutionPolicy(max_retries=0, timeout_seconds=10)

    def run(selection: Path, mutation: Mutation | None, extra: Path | None = None) -> Attempt:
        started = monotonic()
        try:
            (attempt,) = execute(
                source,
                Path(edit.path),
                selection,
                policy,
                deadline=started + 12,
                mutation=mutation,
                generated=extra,
            )
        except TimeoutError:
            # The execution budget can expire before a worker even starts.
            return Attempt(duration_seconds=monotonic() - started, exit_status=None, timed_out=True)
        return attempt

    original = log.record("original_existing", lambda: run(tests, None))
    modified = log.record("mutated_existing", lambda: run(tests, edit))
    # Keep the baselines pristine, even for tests enumerating the project root.
    with (source / GENERATED).open("x", encoding="ascii") as file:
        file.write(text)
    combined = log.record("original_augmented", lambda: run(tests, None, GENERATED))
    combined_modified = log.record("mutated_augmented", lambda: run(tests, edit, GENERATED))
    alone = log.record("original_generated", lambda: run(GENERATED, None, GENERATED))
    alone_modified = log.record("mutated_generated", lambda: run(GENERATED, edit, GENERATED))
    case = VerificationCase(
        original_existing=RunResult(outcome=original.outcome),
        modified_existing=RunResult(outcome=modified.outcome),
        original_generated=observation(alone, site),
        modified_generated=observation(alone_modified, site),
        intended=site,
    )
    classification = classify(original, modified)
    runs = {
        "original_existing": summarize(original, existing, None),
        "mutated_existing": summarize(modified, existing, None),
        "original_augmented": summarize(combined, existing + generated, site),
        "mutated_augmented": summarize(combined_modified, existing + generated, site),
        "original_generated": summarize(alone, generated, site),
        "mutated_generated": summarize(alone_modified, generated, site),
    }
    for name, row in runs.items():
        row.update(log.times[name])
        if row["intended_assertion"]:
            row["assertion_id"] = site.assertion_id
    verdict = verify(case)
    # The isolated result is necessary, but the same assertion must also be the
    # only new failure when run alongside exactly the reported baseline tests.
    if verdict is Verdict.VERIFIED and not (
        classification is Classification.SURVIVED
        and all(run["suite_matched"] for run in runs.values())
        and combined.outcome is Outcome.PASSED
        and runs["original_augmented"]["intended_assertion"]
        and combined_modified.outcome is Outcome.ASSERTION_FAILED
        and runs["mutated_augmented"]["intended_assertion"]
    ):
        verdict = Verdict.INCONCLUSIVE
    return {"verification": verdict, "baseline": classification, **runs}


def repair(request: dict) -> dict:
    if not isinstance(request, dict) or not isinstance(request.get("report"), str):
        raise ValueError("expected a report id")
    report = request["report"]
    summary, rows, baseline = checked_report(report)
    if "report_digest" in request and request["report_digest"] != report_digest(summary, rows):
        raise ValueError("report changed during repair")
    target, tests = report_selection(summary)
    candidates = checked_survivors(summary, rows, baseline)
    if "mutation_id" not in request and "action" not in request:
        return {"target": target.as_posix() if target.as_posix() in TARGETS.values() else None}
    if request.get("action") not in ("prepare", "validate", "verify"):
        raise ValueError("unknown action")
    mutation_id = request.get("mutation_id")
    if not isinstance(mutation_id, str) or not mutation_id:
        raise ValueError("expected a mutation id")
    (selected,) = [row for row in candidates if row["mutation_id"] == mutation_id]
    if (Path.cwd() / GENERATED).exists() or GENERATED.is_symlink():
        raise ValueError("regression path unavailable")
    with snapshot(Path.cwd(), target, tests) as source:
        edits = discover(target, (source / target).read_bytes().decode("utf-8-sig"))
        (edit,) = [item for item in edits if item.mutation_id == selected["mutation_id"]]
        _check_candidate(edit)
        identity = {"snapshot": fingerprint(source), "target": edit.path, "tests": tests.as_posix()}
        if request["action"] == "prepare":
            return identity
        if request.get("identity") != identity:
            raise ValueError("project changed during repair")
        text = request.get("text")
        if request["action"] == "validate":
            try:
                site = validate(text, edit.function, request.get("proposal"))
            except ValueError:
                return {"valid": False}
            return {"valid": True, "site": site.model_dump()}
        return verify_once(
            source,
            tests,
            edit,
            text,
            baseline,
            proposal=request.get("proposal"),
            receipts=EvidenceLog(request),
        )


if __name__ == "__main__":
    print(json.dumps(repair(json.load(sys.stdin)), allow_nan=False))

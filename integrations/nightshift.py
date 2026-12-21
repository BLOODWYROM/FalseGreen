"""Fixed local audit catalog. No path or executable comes from scheduler state."""

import fcntl
import json
import re
import shutil
import sys
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from engine.isolation import snapshot, validate_selection
from engine.policies import ExecutionPolicy
from engine.runner import run
from engine.scoring import Classification
from engine.verification import Outcome
from integrations.omega_reports import final_attempt, read_report, report_digest, validate_trials
from integrations.repair import fingerprint

PAIRS = {
    "isolation": (Path("engine/isolation.py"), Path("tests/test_isolation.py")),
    "policies": (Path("engine/policies.py"), Path("tests/test_policies.py")),
    "scoring": (Path("engine/scoring.py"), Path("tests/test_scoring.py")),
    "mutations": (Path("engine/mutations.py"), Path("tests/test_mutations.py")),
    "verification": (Path("engine/verification.py"), Path("tests/test_verification.py")),
    "regression": (Path("integrations/regression.py"), Path("tests/test_regression.py")),
    "omega_reports": (Path("integrations/omega_reports.py"), Path("tests/test_omega_reports.py")),
}
# Cover the validators beyond their first ten comparisons without increasing
# either the agent candidate cap or the per-audit wall-clock budget.
MUTANT_LIMITS = {"regression": 32, "omega_reports": 32}
POLICY = ExecutionPolicy(max_retries=0, timeout_seconds=10)


def source_id() -> str:
    with snapshot(Path.cwd(), *PAIRS["isolation"]) as source:
        return fingerprint(source)


def inspect_audit(name: str, report_id: str) -> dict:
    target, tests = PAIRS[name]
    folder = Path("runs") / report_id
    if folder.parent.is_symlink() or folder.is_symlink():
        raise ValueError("invalid report directory")
    summary = read_report(folder / "summary.json")
    rows = read_report(folder / "mutations.json")
    settings = {
        **POLICY.model_dump(),
        "max_mutants": MUTANT_LIMITS.get(name, 10),
        "budget_seconds": 45,
    }
    if (
        summary["run_id"] != report_id
        or summary["target"] != target.as_posix()
        or summary["tests"] != tests.as_posix()
        or summary["settings"] != settings
    ):
        raise ValueError("audit identity mismatch")
    status = summary["status"]
    baseline = final_attempt(summary["baseline_attempts"]) if summary["baseline_attempts"] else None
    if summary["baseline_status"] != (baseline.outcome if baseline else "NOT_RUN"):
        raise ValueError("invalid baseline")
    counts = Counter(row["classification"] for row in rows)
    totals = {key.lower(): counts[key] for key in ("DETECTED", "SURVIVED", "INCONCLUSIVE")}
    if (
        len(rows) != summary["executed"]
        or sum(totals.values()) != len(rows)
        or any(summary[key] != value for key, value in totals.items())
    ):
        raise ValueError("inconsistent audit counts")
    if status == "COMPLETED":
        if not baseline or baseline.outcome != Outcome.PASSED:
            raise ValueError("invalid completed audit")
        validate_trials(target, summary, rows, baseline)
    elif status == Classification.BASELINE_FAILED:
        if not baseline or baseline.outcome == Outcome.PASSED or rows:
            raise ValueError("inconsistent failed baseline")
    elif status != "BUDGET_EXHAUSTED":
        raise ValueError("invalid status")
    # A budget-limited run can contain a valid prefix, never an eligible review.
    elif rows:
        if not baseline or baseline.outcome != Outcome.PASSED:
            raise ValueError("invalid partial audit")
        validate_trials(target, {**summary, "settings": {"max_mutants": len(rows)}}, rows, baseline)
    return {
        "status": status,
        "baseline": summary["baseline_status"],
        **totals,
        "digest": report_digest(summary, rows),
        "trials": [
            {
                "id": row["mutation_id"],
                "classification": row["classification"],
                "outcome": final_attempt(row["attempts"]).outcome,
            }
            for row in rows
        ],
    }


def audit(name: str, report_id: str, expected: str, *, replay: bool = False) -> dict:
    if name not in PAIRS or not re.fullmatch(r"[a-f0-9]{32}", report_id):
        raise ValueError("invalid audit reservation")
    root = Path.cwd()
    target, tests = PAIRS[name]
    validate_selection(root, target, tests)
    if not tests.is_file():
        raise ValueError("expected a test file")
    runs = root / "runs"
    if runs.is_symlink():
        raise ValueError("invalid report root")
    runs.mkdir(mode=0o700, exist_ok=True)
    folder = runs / report_id
    if folder.is_symlink():
        raise ValueError("invalid report path")
    if not folder.exists() and not replay:
        # Run on the exact pinned snapshot. Publish the entire report at once so a
        # restart sees either no evidence or a complete, independently checkable run.
        with snapshot(root, target, tests) as source:
            if fingerprint(source) != expected:
                raise ValueError("source changed")
            result = run(
                source,
                target,
                tests,
                max_mutants=MUTANT_LIMITS.get(name, 10),
                budget_seconds=45,
                policy=POLICY,
                run_id=report_id,
            )
            with TemporaryDirectory(dir=runs) as staging:
                staged = Path(staging) / report_id
                shutil.copytree(source / result.directory, staged)
                if folder.exists() or folder.is_symlink():
                    raise ValueError("report collision")
                staged.rename(folder)
    if source_id() != expected:
        raise ValueError("source changed")
    return inspect_audit(name, report_id)


if __name__ == "__main__":
    action, *args = sys.argv[1:]
    if action == "lock" and not args:
        # POSIX flock belongs to the inherited open file description, not a PID file.
        fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
    elif action == "snapshot" and not args:
        print(source_id())
    elif action in ("audit", "replay") and len(args) == 3:
        print(json.dumps(audit(*args, replay=action == "replay"), allow_nan=False))
    else:
        raise ValueError("invalid audit command")

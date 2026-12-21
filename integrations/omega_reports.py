"""Reduce a local engine report to independently checked survivor metadata for Scout."""

import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path

from engine.executor import Attempt
from engine.isolation import validate_selection
from engine.mutations import discover
from engine.scoring import Classification, classify
from engine.verification import Outcome


def read_report(path: Path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 8_000_000:
        raise ValueError("invalid report file")
    return json.loads(path.read_bytes())


def final_attempt(attempts: list[dict]) -> Attempt:
    data = attempts[-1]
    attempt = Attempt.model_validate_json(json.dumps(data))
    if attempt.outcome != data["outcome"]:
        raise ValueError("inconsistent execution evidence")
    return attempt


# Report fields select a supported experiment, never a filesystem path. Keep this
# narrower than the general runner, which accepts explicit operator selections.
_ISOLATION = Path("engine/isolation.py")
_POLICIES = Path("engine/policies.py")
_SUITE = Path("tests")
_REPORT_SELECTIONS = (
    (_ISOLATION, Path("tests/test_isolation.py")),
    (_ISOLATION, Path("tests/test_demo.py")),
    (_ISOLATION, _SUITE),
    (_POLICIES, Path("tests/test_policies.py")),
    (_POLICIES, _SUITE),
)


def report_selection(summary: dict) -> tuple[Path, Path]:
    """Match exact JSON strings before normalization or any selection-dependent I/O."""
    if isinstance(summary, dict):
        for target, tests in _REPORT_SELECTIONS:
            if (
                summary.get("target") == target.as_posix()
                and summary.get("tests") == tests.as_posix()
            ):
                return target, tests
    raise ValueError("unsupported report selection")


def checked_report(run_id: str) -> tuple[dict, list[dict], Attempt]:
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise ValueError("invalid report id")
    root = Path.cwd()
    folder = root / "runs" / run_id
    if folder.parent.is_symlink() or folder.is_symlink():
        raise ValueError("invalid report directory")
    summary = read_report(folder / "summary.json")
    target, tests = report_selection(summary)
    rows = read_report(folder / "mutations.json")
    if summary["run_id"] != run_id or summary["status"] != "COMPLETED":
        raise ValueError("expected a completed run")
    baseline = final_attempt(summary["baseline_attempts"])
    if baseline.outcome is not Outcome.PASSED or summary["baseline_status"] != baseline.outcome:
        raise ValueError("baseline did not pass")
    validate_selection(root, target, tests)
    if not ((root / tests).is_dir() if tests == _SUITE else (root / tests).is_file()):
        raise ValueError("invalid report test selection")
    counts = Counter(row["classification"] for row in rows)
    if len(rows) != summary["executed"] or any(
        counts[kind] != summary[kind.lower()]
        for kind in (Classification.SURVIVED, Classification.DETECTED, Classification.INCONCLUSIVE)
    ):
        raise ValueError("inconsistent report totals")
    return summary, rows, baseline


def report_digest(summary: dict, rows: list[dict]) -> str:
    evidence = json.dumps([summary, rows], sort_keys=True, allow_nan=False).encode()
    return hashlib.sha256(evidence).hexdigest()


def checked_survivors(summary: dict, rows: list[dict], baseline: Attempt) -> list[dict]:
    target, _ = report_selection(summary)
    return validate_trials(target, summary, rows, baseline)


def validate_trials(target: Path, summary: dict, rows: list[dict], baseline: Attempt) -> list[dict]:
    """Recompute classifications and mutation identities against a trusted selection."""
    edits = discover(target, target.read_bytes().decode("utf-8-sig"))
    if len(edits) != summary["discovered"] or len(rows) != min(
        len(edits), summary["settings"]["max_mutants"]
    ):
        raise ValueError("stale or incomplete report")
    candidates = []
    for edit, row in zip(edits[: len(rows)], rows, strict=True):
        metadata = {
            "mutation_id": edit.mutation_id,
            "path": edit.path,
            "function": edit.function,
            "line": edit.line,
            "column": edit.column,
            "original_operator": edit.original_operator,
            "replacement_operator": edit.replacement_operator,
        }
        if any(row[key] != value for key, value in metadata.items()):
            raise ValueError("mutation does not match current snapshot")
        outcome = classify(baseline, final_attempt(row["attempts"]))
        if row["classification"] != outcome:
            raise ValueError("inconsistent mutation evidence")
        if outcome is Classification.SURVIVED:
            candidates.append(metadata)
    return candidates


def survivors(run_id: str) -> list[dict]:
    return checked_survivors(*checked_report(run_id))


if __name__ == "__main__":
    summary, rows, baseline = checked_report(sys.argv[1])
    candidates = checked_survivors(summary, rows, baseline)
    if sys.argv[2:] == ["--identity"]:
        print(json.dumps({"digest": report_digest(summary, rows), "rows": candidates}))
    else:
        print(json.dumps(candidates))

"""Reduce bounded public audit JSON and source *data* supplied on stdin, never import a target."""

import hashlib
import json
import sys
from pathlib import Path

# Invoked with -I -B -S. Import only the dashboard installation's discovery code,
# never Python modules from the directory containing the evidence.
sys.path.append(str(Path(__file__).resolve().parents[1]))
from engine.mutations import discover

# An identity match does not make arbitrary source strings safe to publish.
FUNCTIONS = {
    "_excluded",
    "validate_selection",
    "ExecutionPolicy.should_retry",
    "ExecutionPolicy.execution_timeout",
    "classify",
    "Mutation.apply",
    "discover",
    "verify",
    "_same",
    "_import",
    "_assignment",
    "_selection",
    "_policy",
    "_validate",
    "read_report",
    "final_attempt",
    "report_selection",
    "checked_report",
    "validate_trials",
    "<module>",
}
COMPARISONS = {
    'path.suffix != ".py"',
    'target.suffix != ".py"',
    'tests.suffix != ".py"',
    "tests == target",
    "retries_used < self.max_retries",
    "remaining_seconds <= 0",
    "token.type == tokenize.OP",
    "original.site != case.intended",
    "modified.site == case.intended",
    "node.level == 0",
    "node.module == module",
    "limit > 0",
    "remaining <= 0",
    "tests == _SUITE",
}


def metadata(request: dict) -> dict:
    audit = request["audit"]
    summary = json.loads(request["summary"])
    rows = json.loads(request["mutations"])
    # Same encoding as integrations.omega_reports.report_digest. Preserve the raw
    # Python number types (e.g. 10.0) rather than round-tripping through JS.
    evidence = json.dumps([summary, rows], sort_keys=True, allow_nan=False).encode()
    path = Path(request["path"])
    if (
        hashlib.sha256(evidence).hexdigest() != audit["digest"]
        or summary["run_id"] != request["reportId"]
        or summary["target"] != path.as_posix()
        or summary["tests"] != f"tests/test_{path.stem}.py"
        or summary["status"] != audit["status"]
        or summary["baseline_status"] != audit["baseline"]
        or summary["baseline_attempts"][-1]["outcome"] != audit["baseline"]
        or any(summary[key] != audit[key] for key in ("detected", "survived", "inconclusive"))
        or summary["executed"] != len(rows)
        or len(rows) != len(audit["trials"])
    ):
        return {}

    edits = discover(path, request["source"])
    limit = 32 if path.parent.name == "integrations" else 10
    if summary["discovered"] != len(edits) or len(rows) != min(len(edits), limit):
        return {}
    result = {}
    for edit, row, trial in zip(edits[:limit], rows, audit["trials"], strict=True):
        if (
            trial["id"] != edit.mutation_id
            or trial["classification"] != row["classification"]
            or trial["outcome"] != row["attempts"][-1]["outcome"]
            or any(
                row[key] != getattr(edit, key)
                for key in (
                    "mutation_id",
                    "path",
                    "function",
                    "line",
                    "column",
                    "original_operator",
                    "replacement_operator",
                )
            )
        ):
            return {}
        if edit.function not in FUNCTIONS:
            continue
        show = edit.original_expression in COMPARISONS
        result[edit.mutation_id] = {
            "path": edit.path,
            "function": edit.function,
            "line": edit.line,
            "column": edit.column,
            "original": edit.original_expression if show else edit.original_operator,
            "replacement": edit.modified_expression if show else edit.replacement_operator,
            "expression": show,
        }
    return result


if __name__ == "__main__":
    print(json.dumps(metadata(json.load(sys.stdin))))

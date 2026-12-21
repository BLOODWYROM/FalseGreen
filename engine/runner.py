"""Sequential mutation experiments for a single explicitly selected Python module."""

import argparse
import math
import re
from pathlib import Path
from time import monotonic

from engine.executor import ensure_not_worker, execute
from engine.isolation import snapshot
from engine.mutations import discover
from engine.policies import ExecutionPolicy
from engine.reporting import RunReport, Trial
from engine.scoring import Classification, classify
from engine.verification import Outcome

_DEFAULTS = ExecutionPolicy()


def _evaluate(
    source: Path, report: RunReport, policy: ExecutionPolicy, deadline: float, max_mutants: int
) -> None:
    target, tests = report.target, report.tests
    started = monotonic()
    report.baseline = execute(source, target, tests, policy, deadline=deadline)
    report.event("baseline", report.baseline_status, started)
    if report.baseline_status != Outcome.PASSED:
        report.status = Classification.BASELINE_FAILED
        return

    started = monotonic()
    mutations = discover(target, (source / target).read_bytes().decode("utf-8-sig"))
    report.discovered = len(mutations)
    report.event("discover", "COMPLETED", started)
    for batch in policy.batches(mutations[:max_mutants]):
        for edit in batch:
            started = monotonic()
            attempts = execute(source, target, tests, policy, deadline=deadline, mutation=edit)
            outcome = classify(report.baseline[-1], attempts[-1])
            report.trials.append(Trial(edit, outcome, attempts))
            report.event("mutation", outcome, started, edit)


def run(
    root: Path,
    target: Path,
    tests: Path,
    *,
    max_mutants: int = 10,
    budget_seconds: float = 300.0,
    policy: ExecutionPolicy = _DEFAULTS,
    run_id: str | None = None,
) -> RunReport:
    ensure_not_worker()
    if run_id is not None and not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise ValueError("invalid reserved report ID")
    if max_mutants <= 0 or not math.isfinite(budget_seconds) or budget_seconds <= 0:
        raise ValueError("max-mutants and budget must be positive and finite")
    started = monotonic()
    report = RunReport(
        target,
        tests,
        settings={
            **policy.model_dump(),
            "max_mutants": max_mutants,
            "budget_seconds": budget_seconds,
        },
    )
    if run_id is not None:
        report.run_id = run_id
    with snapshot(root, target, tests) as source:
        try:
            _evaluate(source, report, policy, started + budget_seconds, max_mutants)
        except TimeoutError:
            report.status = "BUDGET_EXHAUSTED"
    report.duration_seconds = monotonic() - started
    report.event("finish", report.status, started)
    report.save(root)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--target", type=Path, required=True, help="relative Python module path")
    parser.add_argument("--tests", type=Path, required=True, help="relative test file or directory")
    parser.add_argument("--max-mutants", type=int, default=10)
    parser.add_argument("--budget", type=float, default=300, help="overall budget in seconds")
    parser.add_argument("--timeout", type=float, default=_DEFAULTS.timeout_seconds)
    parser.add_argument("--retries", type=int, default=_DEFAULTS.max_retries)
    args = parser.parse_args(argv)
    try:
        report = run(
            Path.cwd(),
            args.target,
            args.tests,
            max_mutants=args.max_mutants,
            budget_seconds=args.budget,
            policy=ExecutionPolicy(timeout_seconds=args.timeout, max_retries=args.retries),
        )
    except (ValueError, OSError, RuntimeError, SyntaxError) as exc:
        parser.error(str(exc))
    print(report.text())
    return 0 if report.status == "COMPLETED" else 1


if __name__ == "__main__":
    raise SystemExit(main())

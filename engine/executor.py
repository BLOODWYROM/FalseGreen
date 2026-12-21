"""Bounded pytest subprocesses with structured, conservative execution evidence."""

import os
import signal
import subprocess
import sys
from contextlib import suppress
from pathlib import Path
from time import monotonic

from pydantic import BaseModel, ConfigDict, Field, ValidationError, computed_field

from engine.isolation import experiment, validate_selection
from engine.mutations import Mutation
from engine.policies import ExecutionPolicy
from engine.verification import AssertionSite, Outcome

WORKER_FLAG = "FALSEGREEN_PYTEST_WORKER"
_WORKER = Path(__file__).with_name("_pytest_worker.py").resolve()


def _same_test_ids(expected: tuple[str, ...], observed: tuple[str, ...]) -> bool:
    if len(expected) != len(observed):
        return False
    remaining: dict[str, int] = {}
    for node_id in expected:
        remaining[node_id] = remaining.get(node_id, 0) + 1
    for node_id in observed:
        if not remaining.get(node_id):
            return False
        remaining[node_id] -= 1
    return True


class Evidence(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    collected: tuple[str, ...]
    passed: tuple[str, ...]
    failed_assertions: tuple[str, ...]
    skipped: tuple[str, ...]
    errors: tuple[str, ...]
    collection_errors: tuple[str, ...]
    completed: tuple[str, ...]
    target_imported: bool
    observed: tuple[AssertionSite, ...] = Field(default=(), exclude_if=lambda sites: not sites)

    def classify(self, status: int | None) -> Outcome:
        if self.collection_errors or self.errors or not self.target_imported:
            return Outcome.ERROR
        if self.skipped:
            return Outcome.SKIPPED
        if not self.collected:
            return Outcome.OTHER_FAILURE
        if not _same_test_ids(self.collected, self.completed):
            return Outcome.OTHER_FAILURE
        if not _same_test_ids(self.collected, self.passed + self.failed_assertions):
            return Outcome.OTHER_FAILURE
        if self.failed_assertions and status == 1:
            return Outcome.ASSERTION_FAILED
        if not self.failed_assertions and status == 0:
            return Outcome.PASSED
        return Outcome.OTHER_FAILURE


class Attempt(BaseModel):
    model_config = ConfigDict(frozen=True)

    duration_seconds: float
    exit_status: int | None
    evidence: Evidence | None = None
    timed_out: bool = False

    @computed_field
    @property
    def outcome(self) -> Outcome:
        if self.timed_out:
            return Outcome.TIMEOUT
        if self.evidence is None:
            return Outcome.ERROR
        return self.evidence.classify(self.exit_status)


def _attempt(
    project: Path, target: Path, tests: Path, timeout: float, generated: Path | None
) -> Attempt:
    result = project.parent / "evidence.json"
    env = {
        WORKER_FLAG: "1",
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
        "HOME": str(project.parent),
        "TMPDIR": str(project.parent),
        "PATH": os.pathsep.join((str(Path(sys.executable).parent), os.defpath)),
    }
    if generated is not None:
        env["FALSEGREEN_GENERATED"] = str(generated)
    command = [sys.executable, "-I", "-B", str(_WORKER), str(target), str(tests)]
    started = monotonic()
    timed_out = False
    with subprocess.Popen(
        command,
        cwd=project,
        env=env,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
        finally:
            # Reap descendants too, including background work left by a finished test.
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    evidence = None
    if not timed_out:
        with suppress(OSError, ValidationError):
            evidence = Evidence.model_validate_json(result.read_bytes())
    return Attempt(
        duration_seconds=monotonic() - started,
        exit_status=process.returncode,
        evidence=evidence,
        timed_out=timed_out,
    )


def ensure_not_worker() -> None:
    if os.environ.get(WORKER_FLAG):
        raise RuntimeError("recursive FalseGreen execution is disabled inside pytest workers")


def execute(
    source: Path,
    target: Path,
    tests: Path,
    policy: ExecutionPolicy,
    *,
    deadline: float,
    mutation: Mutation | None = None,
    generated: Path | None = None,
) -> list[Attempt]:
    """Run sequentially until a test outcome, retry limit or monotonic deadline."""
    ensure_not_worker()
    validate_selection(source, target, tests)
    if generated is not None:
        validate_selection(source, target, generated)
        if not (source / generated).is_file():
            raise ValueError("expected a generated Python test file")
    if mutation is not None and mutation.path != target.as_posix():
        raise ValueError("mutation does not match selected target")
    attempts: list[Attempt] = []
    while True:
        if monotonic() >= deadline:
            if attempts:
                break
            raise TimeoutError("run budget exhausted")
        with experiment(source, mutation) as project:
            remaining = deadline - monotonic()
            if remaining <= 0 and attempts:
                break
            timeout = policy.execution_timeout(remaining_seconds=remaining)
            attempts.append(_attempt(project, target, tests, timeout, generated))
        if not policy.should_retry(attempts[-1].outcome, retries_used=len(attempts) - 1):
            break
    return attempts

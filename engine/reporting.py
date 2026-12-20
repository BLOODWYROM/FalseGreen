"""Private run artifacts. Keep arbitrary stdout, tracebacks and source literals out."""

import json
from collections import Counter
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic
from uuid import uuid4

from engine.executor import Attempt
from engine.mutations import Mutation
from engine.scoring import Classification, detection_score


@dataclass(frozen=True)
class Trial:
    mutation: Mutation
    classification: Classification
    attempts: list[Attempt]

    def public_data(self) -> dict[str, object]:
        metadata = asdict(self.mutation)
        for key in ("original_expression", "modified_expression"):
            del metadata[key]
        return {
            **metadata,
            "classification": self.classification,
            "attempts": [a.model_dump() for a in self.attempts],
        }


@dataclass
class RunReport:
    target: Path
    tests: Path
    settings: dict[str, int | float]
    run_id: str = field(default_factory=lambda: uuid4().hex)
    baseline: list[Attempt] = field(default_factory=list)
    discovered: int = 0
    trials: list[Trial] = field(default_factory=list)
    events: list[dict[str, object]] = field(default_factory=list)
    status: str = "COMPLETED"
    duration_seconds: float = 0

    @property
    def directory(self) -> Path:
        return Path("runs") / self.run_id

    @property
    def baseline_status(self) -> str:
        return self.baseline[-1].outcome if self.baseline else "NOT_RUN"

    def event(
        self, action: str, outcome: str, started: float, mutation: Mutation | None = None
    ) -> None:
        self.events.append(
            {
                "timestamp": datetime.now(UTC).isoformat(),
                "run_id": self.run_id,
                "mutation_id": mutation.mutation_id if mutation else None,
                "action": action,
                "outcome": outcome,
                "duration_seconds": monotonic() - started,
            }
        )

    def summary(self) -> dict[str, object]:
        outcomes = [trial.classification for trial in self.trials]
        counts = Counter(outcomes)
        return {
            "run_id": self.run_id,
            "target": self.target.as_posix(),
            "tests": self.tests.as_posix(),
            "settings": self.settings,
            "status": self.status,
            "baseline_status": self.baseline_status,
            "discovered": self.discovered,
            "executed": len(outcomes),
            "detected": counts[Classification.DETECTED],
            "survived": counts[Classification.SURVIVED],
            "inconclusive": counts[Classification.INCONCLUSIVE],
            "score": detection_score(outcomes),
            "duration_seconds": self.duration_seconds,
        }

    def text(self) -> str:
        totals = self.summary()
        score = totals["score"]
        percent = "N/A" if score is None else f"{score:.2f}%"
        return "\n".join(
            [
                f"FalseGreen — {self.status}",
                f"Target module:       {self.target}",
                f"Tests:               {self.tests}",
                f"Baseline:            {self.baseline_status}",
                f"Mutations discovered: {self.discovered}",
                f"Mutations executed:   {len(self.trials)}",
                f"Mutations detected:   {totals['detected']}",
                f"Mutations survived:   {totals['survived']}",
                f"Inconclusive:         {totals['inconclusive']}",
                f"Mutation score:       {percent}",
                f"Total execution time: {self.duration_seconds:.3f}s",
                f"Reports:              {self.directory}/",
            ]
        )

    def save(self, root: Path) -> None:
        folder = root / self.directory
        if folder.parent.is_symlink():
            raise ValueError("runs directory cannot be a symlink")
        folder.mkdir(mode=0o700, parents=True)
        summary = {**self.summary(), "baseline_attempts": [a.model_dump() for a in self.baseline]}
        mutations = [trial.public_data() for trial in self.trials]
        for name, data in [("summary", summary), ("mutations", mutations)]:
            (folder / f"{name}.json").write_text(json.dumps(data, indent=2) + "\n")
        (folder / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in self.events))
        rows = [
            "# FalseGreen mutation report",
            "",
            "```text",
            self.text(),
            "```",
            "",
            "Survivors are investigation candidates, not confirmed defects.",
            "",
        ]
        for trial in self.trials:
            edit = trial.mutation
            rows.append(
                f"- **{trial.classification}** `{edit.mutation_id}`: `{edit.function}` "
                f"at {edit.line}:{edit.column}, `{edit.original_operator}` → "
                f"`{edit.replacement_operator}` ({trial.attempts[-1].outcome})"
            )
        (folder / "report.md").write_text("\n".join(rows) + "\n")

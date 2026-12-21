"""Private, immutable per-combination receipts for interrupted supervised verification."""

import hashlib
import json
import os
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile

from engine.executor import Attempt


def digest(value: object) -> str:
    data = json.dumps(value, sort_keys=True, allow_nan=False).encode()
    return hashlib.sha256(data).hexdigest()


class EvidenceLog:
    def __init__(self, request: dict) -> None:
        self.directory = None
        self.times: dict[str, dict] = {}
        if "author" not in request:
            return
        author = request["author"]
        repeat = request.get("repetition")
        run_id = request.get("run_id")
        if (
            author not in ("tirion", "scripted")
            or type(repeat) is not int
            or not 1 <= repeat <= 3
            or not isinstance(run_id, str)
            or not re.fullmatch("[a-f0-9]{32}", run_id)
            or not isinstance(request.get("proposal"), dict)
            or not request.get("report_digest")
        ):
            raise ValueError("invalid verification identity")
        root = Path(".omega")
        for path in (root, root / run_id):
            info = path.lstat()
            if (
                path.is_symlink()
                or not path.is_dir()
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
            ):
                raise ValueError("expected private storage")
        self.directory = root / run_id
        if request.get("alternative") is True:
            self.directory /= "alternative"
            info = self.directory.lstat()
            if (
                self.directory.is_symlink()
                or not self.directory.is_dir()
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
            ):
                raise ValueError("expected private alternative storage")
        self.prefix = f"repair-{author}-{repeat}"
        # Includes the validated proposal, test bytes, candidate, report and fresh snapshot.
        self.replay_only = request.get("replay_only") is True
        self.key = digest({k: v for k, v in request.items() if k != "replay_only"})

    def record(self, name: str, run: Callable[[], Attempt]) -> Attempt:
        path = self.directory / f"{self.prefix}-{name}.json" if self.directory else None
        if path and (path.is_symlink() or path.exists()):
            info = path.lstat()
            if (
                path.is_symlink()
                or not path.is_file()
                or info.st_mode & 0o077
                or info.st_uid != os.getuid()
                or info.st_size > 8_000_000
            ):
                raise ValueError("invalid receipt file")
            receipt = json.loads(path.read_bytes())
            checksum = receipt.pop("checksum")
            if checksum != digest(receipt) or receipt["key"] != self.key or receipt["run"] != name:
                raise ValueError("stale verification evidence")
            self.times[name] = receipt["times"]
            return Attempt.model_validate_json(json.dumps(receipt["attempt"]))

        if path and self.replay_only:
            raise ValueError("missing completed verification evidence")
        started = datetime.now(UTC).isoformat()
        attempt = run()
        times = {"started_at": started, "finished_at": datetime.now(UTC).isoformat()}
        self.times[name] = times
        if path:
            receipt = {
                "key": self.key,
                "run": name,
                "times": times,
                "attempt": attempt.model_dump(mode="json"),
            }
            receipt["checksum"] = digest(receipt)
            with NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8") as tmp:
                json.dump(receipt, tmp, allow_nan=False)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.link(tmp.name, path)  # No replacement, even on a racing retry.
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        return attempt

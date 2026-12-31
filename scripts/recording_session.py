#!/usr/bin/env python3
"""The latest recording session: one file on disk, in exactly one state.

A session is on disk before capture starts. Its recorder, and the capture it
runs, hold a lock until they end, and the outcome is written before the
recorder lets go. So the lock and the outcome together give the state:

    outcome written       -> "saved" or "failed"
    none, lock held       -> "recording"
    none, lock free       -> "interrupted"
    no session file       -> "idle"

Only the recorder writes the file. Everyone else reads it here.
"""

import argparse
import fcntl
import json
import os
import signal
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

INTERRUPTED = (
    "The recorder was interrupted before it could save an entry. "
    "Any video it captured is still in vlog/."
)
# A reader holds the lock only while it reads the file, so a recorder that
# finds it taken for longer than this has found another recorder.
LOCK_WAIT_SECONDS = 1.0


class SessionActive(Exception):
    """Another recording holds the lock."""


def session_path(root: Path) -> Path:
    return root / ".privledger" / "recording-session.json"


def lock_path(root: Path) -> Path:
    return root / ".privledger" / "recording-session.lock"


def try_lock(fd: int, operation: int) -> bool:
    try:
        fcntl.flock(fd, operation | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


class RecordingSession:
    """The recorder's side: the only writer of the session file."""

    def __init__(self, root: Path):
        self.path = session_path(root)
        self.reason_path = root / ".privledger" / "recording-failure.txt"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock_fd = os.open(lock_path(root), os.O_RDWR | os.O_CREAT, 0o600)
        deadline = time.monotonic() + LOCK_WAIT_SECONDS
        while not try_lock(self.lock_fd, fcntl.LOCK_EX):
            if time.monotonic() > deadline:
                os.close(self.lock_fd)
                raise SessionActive("a recording is already active")
            time.sleep(0.02)

        self.reason_path.unlink(missing_ok=True)
        self.record = {
            "session": uuid.uuid4().hex,
            "started_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "capture_pid": None,
            "outcome": None,
            "recording_id": None,
            "reason": None,
        }
        self._write()

    def _write(self) -> None:
        # Imported here so that reading the state, which the API does every
        # second, does not load the schema library.
        from metadata.writer import write_json_atomic

        write_json_atomic(self.path, self.record)

    def capturing(self, pid: int) -> None:
        """Record the process group that a stop request must reach."""
        self.record["capture_pid"] = pid
        self._write()

    def capture_reason(self) -> str | None:
        """Why the capture script gave up, if it said so."""
        try:
            return self.reason_path.read_text().strip() or None
        except FileNotFoundError:
            return None

    def saved(self, recording_id: str) -> None:
        self._end(outcome="saved", recording_id=recording_id)

    def failed(self, reason: str) -> None:
        self._end(outcome="failed", reason=reason)

    def _end(self, **outcome) -> None:
        self.record.update(outcome)
        self._write()
        os.close(self.lock_fd)


def load_record(root: Path) -> dict | None:
    try:
        return json.loads(session_path(root).read_text())
    except FileNotFoundError:
        return None


def read_session(root: Path) -> dict:
    """Classify the latest session."""
    if load_record(root) is None:
        return {
            "state": "idle",
            "session": None,
            "started_at": None,
            "recording_id": None,
            "reason": None,
        }

    fd = os.open(lock_path(root), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        # Keep the lock while reading: no recorder can start or end meanwhile.
        lock_free = try_lock(fd, fcntl.LOCK_SH)
        record = load_record(root)
    finally:
        os.close(fd)

    state = record["outcome"] or ("interrupted" if lock_free else "recording")
    return {
        "state": state,
        "session": record["session"],
        "started_at": record["started_at"],
        "recording_id": record["recording_id"],
        "reason": INTERRUPTED if state == "interrupted" else record["reason"],
    }


def stop_session(root: Path) -> dict:
    """End the active session, if any, and return the state it ended in."""
    first = current = read_session(root)
    signalled = False
    while current["state"] == "recording" and current["session"] == first["session"]:
        # Signal the capture, not the recorder: it holds the lock even if the
        # recorder was killed, and the recorder ends when its capture does.
        capture_pid = load_record(root)["capture_pid"]
        if capture_pid and not signalled:
            signalled = True
            try:
                os.killpg(capture_pid, signal.SIGINT)
            except ProcessLookupError:
                pass
        time.sleep(0.05)
        current = read_session(root)
    return current


def main() -> None:
    parser = argparse.ArgumentParser(description="Show or stop the latest recording.")
    parser.add_argument("action", choices=("status", "stop"))
    action = parser.parse_args().action
    session = stop_session(ROOT_DIR) if action == "stop" else read_session(ROOT_DIR)
    print(json.dumps(session))


if __name__ == "__main__":
    main()

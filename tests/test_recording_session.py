"""Session states with real processes, because the kernel lock decides them."""

import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))

from recording_session import read_session, stop_session  # noqa: E402

# A recorder that runs a capture and then waits for it, like privledger.py.
RECORDER = """
import signal, subprocess, sys
from pathlib import Path
from recording_session import RecordingSession
session = RecordingSession(Path(sys.argv[1]))
capture = subprocess.Popen(
    ["sleep", "30"],
    start_new_session=True,
    pass_fds=(session.lock_fd,),
    # A background shell makes its children ignore SIGINT; do not inherit that.
    preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL),
)
session.capturing(capture.pid)
print(capture.pid, flush=True)
capture.wait()
session.saved("2026-05-24-0630")
"""


@pytest.fixture
def recorder(tmp_path):
    process = subprocess.Popen(
        [sys.executable, "-c", RECORDER, str(tmp_path)],
        env={**os.environ, "PYTHONPATH": str(ROOT_DIR / "scripts")},
        stdout=subprocess.PIPE,
        text=True,
    )
    capture_pid = int(process.stdout.readline())
    yield process, capture_pid
    for kill in (process.kill, lambda: os.killpg(capture_pid, signal.SIGKILL)):
        try:
            kill()
        except ProcessLookupError:
            pass
    process.wait()
    process.stdout.close()


def stop_promptly(root):
    """Stop the session, failing if its capture ran to its own end instead."""
    started = time.monotonic()
    ended = stop_session(root)
    assert time.monotonic() - started < 10, "stop did not reach the capture"
    return ended


def test_no_session_file_is_idle(tmp_path):
    assert read_session(tmp_path)["state"] == "idle"
    assert stop_session(tmp_path)["state"] == "idle"


def test_stop_ends_the_capture_and_returns_the_outcome(recorder, tmp_path):
    active = read_session(tmp_path)
    ended = stop_promptly(tmp_path)

    assert active["state"] == "recording"
    assert ended["state"] == "saved"
    assert ended["session"] == active["session"]
    assert ended["recording_id"] == "2026-05-24-0630"


def test_capture_that_outlives_its_recorder_is_recording_until_stopped(
    recorder, tmp_path
):
    process, _capture_pid = recorder
    process.kill()
    process.wait()

    assert read_session(tmp_path)["state"] == "recording"

    ended = stop_promptly(tmp_path)
    assert ended["state"] == "interrupted"
    assert ended["recording_id"] is None
    assert "interrupted" in ended["reason"]


def test_session_with_neither_lock_nor_outcome_is_interrupted(recorder, tmp_path):
    process, capture_pid = recorder
    process.kill()
    process.wait()
    os.killpg(capture_pid, signal.SIGKILL)

    deadline = time.monotonic() + 5
    while read_session(tmp_path)["state"] == "recording":
        assert time.monotonic() < deadline, "the lock was never released"
        time.sleep(0.02)
    assert read_session(tmp_path)["state"] == "interrupted"

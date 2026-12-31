"""Runs the real record-linux.sh with stand-ins for ffmpeg, ffprobe, and pactl."""

import errno
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux recorder"
)

ROOT_DIR = Path(__file__).resolve().parent.parent
TIMESTAMP = "2026-05-24-0630"

# Records until SIGINT, then keeps writing for longer than the script's own
# one-second pause, like ffmpeg flushing a large file.
FAKE_FFMPEG = """#!{python}
import os, pathlib, signal, sys, time
out = pathlib.Path(sys.argv[-1])
def stop(*_args):
    time.sleep(2)
    out.write_text("finalized")
    os._exit(int(os.environ["FAKE_FFMPEG_EXIT"]))
signal.signal(signal.SIGINT, stop)
if "FAKE_FFMPEG_OPEN_EXIT" in os.environ:
    sys.exit(int(os.environ["FAKE_FFMPEG_OPEN_EXIT"]))
out.write_text("partial")
while True:
    time.sleep(0.05)
"""


@pytest.fixture
def recorder(tmp_path):
    scripts_dir = tmp_path / "scripts"
    bin_dir = tmp_path / "bin"
    vlog_dir = tmp_path / "vlog"
    for directory in (scripts_dir, bin_dir, vlog_dir):
        directory.mkdir()
    script = scripts_dir / "record-linux.sh"
    shutil.copy(ROOT_DIR / "scripts" / "record-linux.sh", script)

    commands = {
        "ffmpeg": FAKE_FFMPEG.format(python=sys.executable),
        "ffprobe": "#!/bin/sh\necho 10.0\n",
        "pactl": "#!/bin/sh\necho '1 mock-source'\n",
    }
    for name, body in commands.items():
        path = bin_dir / name
        path.write_text(body)
        path.chmod(0o755)

    def start(ffmpeg_exit=0, **extra_env):
        return subprocess.Popen(
            ["bash", str(script)],
            env={
                **os.environ,
                "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                "TIMESTAMP": TIMESTAMP,
                "VIDEO_DEV": "/dev/null",
                "AUDIO_SRC": "mock-source",
                "VAAPI_DEV": "/dev/null",
                "FAKE_FFMPEG_EXIT": str(ffmpeg_exit),
                "FAILURE_REASON_FILE": str(tmp_path / "reason.txt"),
                **extra_env,
            },
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    return start, vlog_dir


def stop_once_recording(process, vlog_dir):
    try:
        deadline = time.monotonic() + 10
        while not any(
            path.read_text() == "partial" for path in vlog_dir.glob("*.tmp.*")
        ):
            assert time.monotonic() < deadline, "fake ffmpeg did not start"
            time.sleep(0.02)
        os.killpg(process.pid, signal.SIGINT)
        return process.wait(timeout=15)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


@pytest.mark.parametrize(
    ("ffmpeg_exit", "script_exit", "artifact"),
    [
        (0, 0, f"{TIMESTAMP}.mkv"),
        (255, 0, f"{TIMESTAMP}.mkv"),
        (1, 1, f"{TIMESTAMP}.mkv.bad.mkv"),
    ],
)
def test_stop_waits_for_ffmpeg_and_uses_its_exit_status(
    recorder, ffmpeg_exit, script_exit, artifact
):
    start, vlog_dir = recorder

    code = stop_once_recording(start(ffmpeg_exit), vlog_dir)

    assert {path.name: path.read_text() for path in vlog_dir.iterdir()} == {
        artifact: "finalized"
    }
    assert code == script_exit


@pytest.mark.parametrize("suffix", [".mkv", ".mkv.bad.mkv"])
def test_existing_artifact_is_never_replaced(recorder, suffix):
    start, vlog_dir = recorder
    existing = vlog_dir / f"{TIMESTAMP}{suffix}"
    existing.write_text("earlier session")

    process = start()
    try:
        code = process.wait(timeout=5)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()

    assert code == 1
    assert [path.name for path in vlog_dir.iterdir()] == [existing.name]
    assert existing.read_text() == "earlier session"


@pytest.mark.parametrize(
    ("extra_env", "reason"),
    [
        (
            {"FAKE_FFMPEG_OPEN_EXIT": str(256 - errno.EBUSY)},
            "Camera is in use by another program",
        ),
        (
            {"FAKE_FFMPEG_OPEN_EXIT": str(256 - errno.EIO)},
            f"ffmpeg exit 251, see logs/{TIMESTAMP}-record.log",
        ),
        (
            {"VIDEO_DEV": "/dev/no-such-camera"},
            "Video device missing: /dev/no-such-camera",
        ),
    ],
)
def test_capture_that_never_started_says_why(recorder, tmp_path, extra_env, reason):
    start, vlog_dir = recorder

    code = start(**extra_env).wait(timeout=5)

    assert code == 1
    assert (tmp_path / "reason.txt").read_text().strip() == reason
    assert list(vlog_dir.iterdir()) == []

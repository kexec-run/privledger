#!/usr/bin/env python3

import json
import os
import platform
import signal
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import NoReturn

from dotenv import load_dotenv

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from metadata.check import check_invariants  # noqa: E402
from metadata.writer import write_metadata_atomic  # noqa: E402
from scripts.recording_session import RecordingSession, SessionActive  # noqa: E402

CONFIG_ENV = ROOT_DIR / "config" / "env"
SCHEMA_PATH = ROOT_DIR / "schemas" / "metadata.v1.schema.json"
CUSTOM_SCHEMA_PATH = ROOT_DIR / "config" / "custom_schema.yaml"

proc: subprocess.Popen | None = None


class CaptureFailed(SystemExit):
    """Ends the recorder. The reason becomes the session's outcome."""

    def __init__(self, reason: str, code: int):
        super().__init__(code)
        self.reason = reason


def fail(name: str, reason: str, code: int = 1, level: str = "ERROR") -> NoReturn:
    print(f"[{name}] {level}: {reason}", file=sys.stderr)
    raise CaptureFailed(reason, code)


@dataclass(frozen=True)
class RecorderConfig:
    name: str
    record_script: Path
    good_suffix: str
    bad_suffix: str
    required_env_vars: tuple[str, ...]
    video_device_env: str | None = None
    default_video_device: str = "unknown"


def linux_config() -> RecorderConfig:
    return RecorderConfig(
        name="privledger-linux",
        record_script=ROOT_DIR / "scripts" / "record-linux.sh",
        good_suffix=".mkv",
        bad_suffix=".mkv.bad.mkv",
        required_env_vars=(
            "VIDEO_DEV",
            "AUDIO_SRC",
            "VAAPI_DEV",
            "SCHEMA_VERSION",
            "PIPELINE_VERSION",
        ),
        video_device_env="VIDEO_DEV",
    )


def mac_config() -> RecorderConfig:
    return RecorderConfig(
        name="privledger-mac",
        record_script=ROOT_DIR / "scripts" / "record-mac.sh",
        good_suffix=".mov",
        bad_suffix=".mov.bad.mov",
        required_env_vars=(
            "SCHEMA_VERSION",
            "PIPELINE_VERSION",
        ),
        video_device_env="AVCAM_CAMERA",
        default_video_device="Brio",
    )


def load_config_env(config: RecorderConfig) -> tuple[dict, str, str]:
    if not CONFIG_ENV.exists():
        fail(config.name, "config/env missing (copy from config/env.sample)")

    load_dotenv(CONFIG_ENV)

    schema_version = os.getenv("SCHEMA_VERSION")
    pipeline_version = os.getenv("PIPELINE_VERSION")

    if not schema_version or not pipeline_version:
        fail(config.name, "missing required env values")

    env = os.environ.copy()
    missing = [key for key in config.required_env_vars if not env.get(key)]
    if missing:
        fail(config.name, f"missing required env vars: {', '.join(missing)}")

    return env, schema_version, pipeline_version


def load_schema(config: RecorderConfig) -> dict:
    if not SCHEMA_PATH.exists():
        fail(config.name, "schema file missing")
    return json.loads(SCHEMA_PATH.read_text())


def load_custom_schema():
    custom_enabled = os.getenv("CUSTOM_ENABLED", "false").lower() == "true"
    custom_fields = None

    if custom_enabled:
        try:
            from metadata.custom_schema import (
                load_custom_schema as load_custom_schema_file,
            )

            custom_fields, _, _ = load_custom_schema_file(CUSTOM_SCHEMA_PATH)
        except FileNotFoundError:
            custom_enabled = False
            custom_fields = None
        except ValueError as e:
            fail("privledger", f"invalid custom schema: {e}")

    return custom_enabled, custom_fields


def detect_video_device_name(config: RecorderConfig, env: dict) -> str:
    if not config.video_device_env:
        return config.default_video_device.lower()

    raw_value = env.get(config.video_device_env, config.default_video_device)

    if config.video_device_env == "VIDEO_DEV":
        try:
            node = os.path.basename(os.path.realpath(raw_value))
            name = (
                Path(f"/sys/class/video4linux/{node}/name").read_text().strip().lower()
            )
            return name if name else "unknown"
        except Exception:
            return "unknown"

    value = raw_value.strip().lower()
    return value if value else config.default_video_device.lower()


def handle_signal(signum, frame):
    if proc and proc.poll() is None:
        try:
            pgid = os.getpgid(proc.pid)
            os.killpg(pgid, signal.SIGINT)
        except ProcessLookupError:
            pass


def allocate_session_id(now: datetime) -> str | None:
    """Return an id no existing file uses, adding seconds if the minute is taken."""
    vlog_dir = ROOT_DIR / "vlog"
    for id_format in ("%Y-%m-%d-%H%M", "%Y-%m-%d-%H%M%S"):
        session_id = now.strftime(id_format)
        # Matches media, metadata, and a capture still being written.
        if not any(vlog_dir.glob(f"{session_id}.*")):
            return session_id
    return None


def classify_artifact(config: RecorderConfig, timestamp: str):
    good_path = ROOT_DIR / "vlog" / f"{timestamp}{config.good_suffix}"
    bad_path = ROOT_DIR / "vlog" / f"{timestamp}{config.bad_suffix}"

    good_exists = good_path.exists()
    bad_exists = bad_path.exists()

    if good_exists and bad_exists:
        fail(
            config.name,
            "both good and bad artifacts exist - pipeline invariant violated",
            code=2,
            level="FATAL",
        )

    if not good_exists and not bad_exists:
        return None, None

    if good_exists:
        return good_path, "basic"

    return bad_path, "bad"


def run_enrichment(metadata_path: Path):
    enrich_script = ROOT_DIR / "scripts" / "enrich.py"
    if not enrich_script.exists():
        print("[privledger] ERROR: enrich.py not found", file=sys.stderr)
        sys.exit(1)

    result = subprocess.run([sys.executable, str(enrich_script), str(metadata_path)])
    if result.returncode != 0:
        print(
            f"[privledger] ERROR: enrich.py failed with exit {result.returncode}",
            file=sys.stderr,
        )
        sys.exit(result.returncode)


def supervise_capture(config: RecorderConfig, enrich_after_record: bool = False):
    try:
        session = RecordingSession(ROOT_DIR)
    except SessionActive as e:
        # The session file belongs to the other recorder, so leave it alone.
        fail(config.name, str(e))

    try:
        metadata_path, exit_code = capture_entry(config, session)
    except CaptureFailed as failure:
        session.failed(failure.reason)
        raise
    session.saved(metadata_path.stem)
    print(f"[{config.name}] Metadata written -> {metadata_path.name}", flush=True)

    if exit_code != 0:
        print(
            f"[{config.name}] Capture finished with bad artifact (exit {exit_code})",
            file=sys.stderr,
        )
        sys.exit(exit_code)

    if enrich_after_record:
        run_enrichment(metadata_path)

    print(f"[{config.name}] Capture finished cleanly.", flush=True)
    sys.exit(0)


def capture_entry(
    config: RecorderConfig, session: RecordingSession
) -> tuple[Path, int]:
    """Capture one entry and write its metadata, or raise CaptureFailed."""
    global proc

    env, schema_version, pipeline_version = load_config_env(config)
    schema = load_schema(config)
    custom_enabled, custom_fields = load_custom_schema()

    if not config.record_script.exists():
        fail(config.name, f"{config.record_script.name} not found")

    now = datetime.now(timezone.utc)
    timestamp = allocate_session_id(now)
    if timestamp is None:
        fail(config.name, "a recording already exists for this second")
    timestamp_utc_iso = now.replace(microsecond=0).isoformat().replace("+00:00", "Z")
    timestamp_local_iso = now.astimezone().replace(microsecond=0).isoformat()
    env["TIMESTAMP"] = timestamp
    env["FAILURE_REASON_FILE"] = str(session.reason_path)

    print(f"[{config.name}] Starting capture at {timestamp}...", flush=True)

    try:
        proc = subprocess.Popen(
            [str(config.record_script)],
            env=env,
            start_new_session=True,
            # Capture that outlives this process still counts as recording.
            pass_fds=(session.lock_fd,),
        )

        signal.signal(signal.SIGINT, handle_signal)
        signal.signal(signal.SIGTERM, handle_signal)
        session.capturing(proc.pid)

        exit_code = proc.wait()

    except KeyboardInterrupt:
        handle_signal(signal.SIGINT, None)
        exit_code = proc.wait()

    media_path, metadata_quality = classify_artifact(config, timestamp)
    if media_path is None:
        fail(
            config.name,
            session.capture_reason()
            or f"no media artifact found for {timestamp} - preflight or early failure",
            code=exit_code if exit_code != 0 else 1,
        )

    metadata_path = ROOT_DIR / "vlog" / f"{timestamp}.json"
    optional_fields = {
        "timestamp_local": timestamp_local_iso,
        "video_device": detect_video_device_name(config, env),
    }

    if custom_enabled:
        optional_fields["custom"] = None

    try:
        if custom_enabled:
            check_invariants(
                {"custom": optional_fields.get("custom")},
                custom_fields,
            )

        write_metadata_atomic(
            output_path=metadata_path,
            entry_id=timestamp,
            timestamp_utc=timestamp_utc_iso,
            media_file=media_path.name,
            metadata_quality=metadata_quality,
            schema_version=int(schema_version),
            pipeline_version=pipeline_version,
            optional_fields=optional_fields,
            schema=schema,
        )
    except Exception as e:
        fail(config.name, f"metadata write failed: {e}")

    if metadata_quality == "bad" and exit_code == 0:
        exit_code = 1
    return metadata_path, exit_code


def main():
    args = sys.argv[1:]
    allowed_args = {"--enrich"}
    unknown_args = [arg for arg in args if arg not in allowed_args]
    if unknown_args:
        print(
            f"Usage: privledger.py [--enrich]\nUnknown argument: {unknown_args[0]}",
            file=sys.stderr,
        )
        sys.exit(1)

    enrich_after_record = "--enrich" in args

    if platform.system() == "Darwin":
        supervise_capture(mac_config(), enrich_after_record=enrich_after_record)
    else:
        supervise_capture(linux_config(), enrich_after_record=enrich_after_record)


if __name__ == "__main__":
    main()

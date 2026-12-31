import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConfig } from "../src/config.js";
import { openDatabase } from "../src/db/connection.js";

export function createTestContext() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "privledger-api-"));
  const vlogDir = path.join(repoRoot, "vlog");
  const transcriptDir = path.join(vlogDir, "transcripts");
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "scripts"), { recursive: true });
  copySessionOwner(repoRoot);
  const config = createConfig({
    repoRoot,
    vlogDir,
    transcriptDir,
    dbPath: path.join(repoRoot, ".privledger", "test.sqlite"),
    thumbnailDir: path.join(repoRoot, ".privledger", "thumbnails"),
    recordCommand: ["python3", path.join(repoRoot, "scripts", "privledger.py")],
    enrichCommand: ["python3", path.join(repoRoot, "scripts", "enrich.py")],
    thumbnailCommand: ["ffmpeg"],
    ffprobeCommand: ["ffprobe"],
    transcribeCommand: [
      "python3",
      path.join(repoRoot, "scripts", "transcript_batch.py"),
      "transcribe",
      "--apply",
    ],
  });
  const db = openDatabase(config.dbPath);
  return { repoRoot, vlogDir, transcriptDir, config, db };
}

/** The real session code: a copy finds its data under the test's own root. */
function copySessionOwner(repoRoot: string) {
  const source = path.resolve(import.meta.dirname, "../../..");
  for (const file of ["scripts/recording_session.py", "metadata", "schema_validation.py"]) {
    fs.cpSync(path.join(source, file), path.join(repoRoot, file), { recursive: true });
  }
}

/** A recorder that runs `body` with an open session and a `save(id)` function. */
export function writeFakeRecorder(
  repoRoot: string,
  body: string[],
  name = "fake-recorder.py",
) {
  const script = path.join(repoRoot, "scripts", name);
  fs.writeFileSync(
    script,
    [
      "import json, os, pathlib, signal, sys, time",
      "from recording_session import RecordingSession, ROOT_DIR",
      "session = RecordingSession(ROOT_DIR)",
      "def save(ts):",
      "    print('saving', flush=True)",
      "    (ROOT_DIR / 'vlog' / f'{ts}.json').write_text(json.dumps({'id': ts, 'timestamp_utc': '2026-06-29T04:40:00Z', 'schema_version': 1, 'pipeline_version': '0.1.0', 'metadata_quality': 'basic', 'media_file': f'{ts}.mov', 'tags': []}))",
      "    session.saved(ts)",
      ...body,
      "",
    ].join("\n"),
  );
  return ["python3", script];
}

/** Body of a recorder that runs `onStop` when it is told to stop. */
export function untilStopped(onStop: string) {
  return [
    "def stop(*_args):",
    `    ${onStop}`,
    "    sys.exit(0)",
    "signal.signal(signal.SIGINT, stop)",
    "session.capturing(os.getpid())",
    "while True: time.sleep(0.05)",
  ];
}

export function writeJson(pathname: string, payload: unknown) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  fs.writeFileSync(pathname, `${JSON.stringify(payload, null, 2)}\n`);
}

export function baseMetadata(overrides: Record<string, unknown> = {}) {
  return {
    id: "2026-06-29-0930",
    timestamp_utc: "2026-06-29T04:00:00Z",
    timestamp_local: "2026-06-29T09:30:00+05:30",
    schema_version: 1,
    pipeline_version: "0.1.0",
    metadata_quality: "full",
    media_file: "2026-06-29-0930.mov",
    video_device: "brio",
    transcript_file: "transcripts/2026-06-29-0930.whisper-large-v3-source.json",
    mood: 3,
    energy: 4,
    stress: 2,
    sleepiness: 1,
    sleep_hours: 7.5,
    caffeine_mg: 120,
    body_weight: 70.2,
    focus_domain: "work",
    tags: ["work", "planning"],
    location: "desk",
    custom: { schema_hash: "abcdef123456", data: { marker: true } },
    ...overrides,
  };
}

export function transcriptPayload() {
  return {
    result: { language: "en" },
    transcription: [
      {
        timestamps: { from: "00:00:00,000", to: "00:00:01,000" },
        offsets: { from: 0, to: 1000 },
        text: "hello privledger",
      },
    ],
  };
}

export async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

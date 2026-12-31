import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/connection.js";
import { refreshIndex } from "../indexer/scanVlog.js";

const run = promisify(execFile);

/**
 * The latest recording session, as recording_session.py classifies it.
 *
 * Nothing about a session is kept here: the recorder outlives this process.
 */
type RecorderSession = {
  state: "idle" | "recording" | "saved" | "failed" | "interrupted";
  /** Identifies one session; a new one replaces it. */
  session: string | null;
  startedAt: string | null;
  /** Entry this session saved, or null if it saved none. */
  recordingId: string | null;
  /** Why the session saved nothing. */
  reason: string | null;
};

async function runSessionCommand(
  config: AppConfig,
  action: "status" | "stop",
): Promise<RecorderSession> {
  const [command, ...args] = config.sessionCommand;
  const { stdout } = await run(command, [...args, action], { cwd: config.repoRoot });
  const session = JSON.parse(stdout);
  return {
    state: session.state,
    session: session.session,
    startedAt: session.started_at,
    recordingId: session.recording_id,
    reason: session.reason,
  };
}

export function getRecorderStatus(config: AppConfig): Promise<RecorderSession> {
  return runSessionCommand(config, "status");
}

export async function startRecording(config: AppConfig): Promise<RecorderSession> {
  const previous = await getRecorderStatus(config);
  if (previous.state === "recording") {
    const error = new Error("recording already active");
    error.name = "ConflictError";
    throw error;
  }

  // A file, not a pipe: the recorder keeps writing if this process goes away.
  const outputPath = path.join(config.repoRoot, "logs", "recorder-output.log");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const output = fs.openSync(outputPath, "w");
  const [command, ...args] = config.recordCommand;
  const child = spawn(command, args, {
    cwd: config.repoRoot,
    env: process.env,
    detached: true,
    stdio: ["ignore", output, output],
  });
  fs.closeSync(output);
  child.unref();

  let ended: string | null = null;
  child.once("error", (error) => {
    ended = error.message;
  });
  child.once("exit", (code, signal) => {
    const lastLine = fs.readFileSync(outputPath, "utf8").trim().split("\n").at(-1);
    ended = lastLine || `recorder ended with ${signal ?? `code ${code}`}`;
  });

  // The recorder puts its session on disk before it does anything else.
  while (true) {
    const reason = ended;
    const current = await getRecorderStatus(config);
    if (current.session !== previous.session) return current;
    if (reason !== null) throw new Error(`recorder could not start: ${reason}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Ends the active session, or reports the latest one if it already ended.
 */
export async function stopRecording(
  db: Database,
  config: AppConfig,
): Promise<RecorderSession & { refresh: ReturnType<typeof refreshIndex> }> {
  const session = await runSessionCommand(config, "stop");
  return { ...session, refresh: refreshIndex(db, config) };
}

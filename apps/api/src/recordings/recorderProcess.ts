import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/connection.js";
import { refreshIndex } from "../indexer/scanVlog.js";

type RecorderStateName = "idle" | "recording" | "stopping" | "last_error";

type RecorderState = {
  state: RecorderStateName;
  pid: number | null;
  startedAt: string | null;
  lastExitCode: number | null;
  lastError: string | null;
  recentLogs: string[];
  /** Entry saved by the latest session, or null if it saved none. */
  recordingId: string | null;
};

const state: RecorderState = {
  state: "idle",
  pid: null,
  startedAt: null,
  lastExitCode: null,
  lastError: null,
  recentLogs: [],
  recordingId: null,
};

let proc: ChildProcessWithoutNullStreams | null = null;

function readLine(line: string): void {
  if (!line) return;
  state.recentLogs = [...state.recentLogs, line].slice(-100);

  const written = line.match(/Metadata written -> ([^.]+)\.json/);
  if (written) state.recordingId = written[1];

  // The first error is the cause; later ones are its consequences.
  const reported = line.match(/^\[[^\]]+\] ERROR: (.+)$/);
  if (reported) state.lastError ??= reported[1];
}

export function getRecorderStatus(): RecorderState {
  return { ...state, recentLogs: [...state.recentLogs] };
}

export function startRecording(config: AppConfig): RecorderState {
  if (proc) {
    const error = new Error("recording already active");
    error.name = "ConflictError";
    throw error;
  }

  const [command, ...args] = config.recordCommand;
  const child = spawn(command, args, {
    cwd: config.repoRoot,
    env: process.env,
    detached: true,
  });
  proc = child;

  state.state = "recording";
  state.pid = child.pid ?? null;
  state.startedAt = new Date().toISOString();
  state.lastExitCode = null;
  state.lastError = null;
  state.recentLogs = [];
  state.recordingId = null;

  createInterface({ input: child.stdout }).on("line", readLine);
  createInterface({ input: child.stderr }).on("line", readLine);
  child.on("error", (error) => {
    state.lastError ??= error.message;
  });
  // "close" rather than "exit": by then every output line has been read.
  child.on("close", (code, signal) => {
    const requestedStop = state.state === "stopping";
    state.state = code === 0 || requestedStop ? "idle" : "last_error";
    state.lastExitCode = code;
    state.pid = null;
    if (code !== 0) {
      state.lastError ??=
        code === null
          ? `recorder was ended by ${signal}`
          : `recorder exited with code ${code}`;
    }
    proc = null;
  });

  return getRecorderStatus();
}

/**
 * Ends the active session, or reports the latest one if it already ended.
 */
export async function stopRecording(
  db: Database,
  config: AppConfig,
): Promise<RecorderState & { refresh?: ReturnType<typeof refreshIndex> }> {
  const child = proc;
  if (child) {
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      state.state = "stopping";
      process.kill(-child.pid, "SIGINT");
    }
    await closed;
  } else if (!state.recordingId) {
    return getRecorderStatus();
  }

  const refresh = refreshIndex(db, config);
  return { ...getRecorderStatus(), refresh };
}

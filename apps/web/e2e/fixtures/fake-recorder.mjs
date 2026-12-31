import fs from "node:fs";
import path from "node:path";

const repoRoot = process.env.PRIVLEDGER_E2E_ROOT;
if (!repoRoot || !path.isAbsolute(repoRoot)) {
  throw new Error("PRIVLEDGER_E2E_ROOT is required to run the fake recorder safely.");
}
const vlogDir = path.join(repoRoot, "vlog");
const cacheDir = path.join(repoRoot, ".privledger");
const modeFile = path.join(cacheDir, "e2e-recorder-mode");
const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8") : "normal";

function pad(value) {
  return String(value).padStart(2, "0");
}

function buildId(date) {
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function writeRecording() {
  fs.mkdirSync(vlogDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const now = new Date();
  const id = `e2e-fake-${buildId(now)}`;
  const mediaFile = `${id}.mov`;
  const metadata = {
    id,
    timestamp_utc: now.toISOString(),
    timestamp_local: now.toISOString(),
    schema_version: 1,
    pipeline_version: "e2e-fake",
    metadata_quality: "basic",
    media_file: mediaFile,
    video_device: "fake-recorder",
    transcript_file: null,
    mood: null,
    energy: null,
    stress: null,
    sleepiness: null,
    sleep_hours: null,
    caffeine_mg: null,
    body_weight: null,
    focus_domain: null,
    // Only this mode's entry is saved from the form, which rejects unknown tags.
    tags: mode === "ends-early" ? [] : ["e2e"],
    location: null,
  };

  fs.writeFileSync(path.join(vlogDir, mediaFile), "fake media\n");
  fs.writeFileSync(path.join(vlogDir, `${id}.json`), JSON.stringify(metadata, null, 2));
  fs.writeFileSync(path.join(cacheDir, "e2e-last-fake-id"), id);
  // The API learns which entry a session saved from this line, as with privledger.py.
  console.log(`[fake-recorder] Metadata written -> ${id}.json`);
}

let stopped = false;

function stop() {
  if (stopped) return;
  stopped = true;
  writeRecording();
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

if (mode === "camera-missing") {
  console.error("[fake-recorder] ERROR: Video device missing: /dev/fake-camera");
  console.error("[fake-recorder] ERROR: no media artifact found");
  process.exit(1);
}
if (mode === "ends-early") setTimeout(stop, 500);
setInterval(() => {}, 1000);
console.log("fake-recorder: ready");

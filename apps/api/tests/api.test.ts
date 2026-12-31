import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { createConfig } from "../src/config.js";
import { openDatabase } from "../src/db/connection.js";
import { refreshIndex } from "../src/indexer/scanVlog.js";
import {
  baseMetadata,
  createTestContext,
  transcriptPayload,
  waitFor,
  writeJson,
} from "./helpers.js";

test("recording and calendar APIs return indexed data", async () => {
  const { config, db, vlogDir, transcriptDir } = createTestContext();
  fs.writeFileSync(path.join(vlogDir, "2026-06-29-0930.mov"), "");
  writeJson(path.join(vlogDir, "2026-06-29-0930.json"), baseMetadata());
  writeJson(
    path.join(transcriptDir, "2026-06-29-0930.whisper-large-v3-source.json"),
    transcriptPayload(),
  );
  refreshIndex(db, config);

  const app = buildApp({ config, db });

  const list = await app.inject({ method: "GET", url: "/api/recordings" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().recordings.length, 1);
  assert.equal(list.json().recordings[0].life.sleepHours, 7.5);
  assert.equal(list.json().recordings[0].media.url, "/api/recordings/2026-06-29-0930/media");
  assert.equal(
    list.json().recordings[0].media.thumbnailUrl,
    "/api/recordings/2026-06-29-0930/thumbnail",
  );
  assert.equal(
    list.json().recordings[0].media.infoUrl,
    "/api/recordings/2026-06-29-0930/media-info",
  );
  assert.equal("full_text" in list.json().recordings[0], false);

  const full = await app.inject({
    method: "GET",
    url: "/api/recordings/2026-06-29-0930/full",
  });
  assert.equal(full.statusCode, 200);
  assert.equal(full.json().life.tags[0], "work");

  const metadata = await app.inject({
    method: "GET",
    url: "/api/recordings/2026-06-29-0930/metadata",
  });
  assert.equal(metadata.statusCode, 200);
  assert.equal(metadata.json().sleep_hours, 7.5);

  const calendar = await app.inject({
    method: "GET",
    url: "/api/calendar?month=2026-06",
  });
  assert.equal(calendar.statusCode, 200);
  assert.equal(calendar.json().days[0].recording_count, 1);
  assert.equal(calendar.json().days[0].avg_mood, 3);
  assert.deepEqual(calendar.json().days[0].tags, ["planning", "work"]);

  const facets = await app.inject({ method: "GET", url: "/api/facets" });
  assert.equal(facets.statusCode, 200);
  assert.deepEqual(facets.json().tags, ["planning", "work"]);

  await app.close();
});

test("app startup refreshes the SQLite index from vlog", async () => {
  const { config, db, vlogDir } = createTestContext();
  writeJson(path.join(vlogDir, "2026-06-29-0930.json"), baseMetadata());

  const app = buildApp({ config, db });
  const list = await app.inject({ method: "GET", url: "/api/recordings" });

  assert.equal(list.statusCode, 200);
  assert.equal(list.json().recordings.length, 1);
  await app.close();
});

test("recording guide API parses questions markdown into sections", async () => {
  const { config, db, repoRoot } = createTestContext();
  fs.mkdirSync(path.join(repoRoot, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "docs", "questions.md"),
    [
      "# Recording Guide",
      "",
      "## Opening",
      "1. Why this recording?",
      "2. What happened recently?",
      "",
      "## Reflection",
      "- What felt useful?",
      "",
    ].join("\n"),
  );

  const app = buildApp({ config, db });
  const response = await app.inject({
    method: "GET",
    url: "/api/recording-guide",
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().sections, [
    {
      title: "Opening",
      prompts: ["Why this recording?", "What happened recently?"],
    },
    {
      title: "Reflection",
      prompts: ["What felt useful?"],
    },
  ]);
  await app.close();
});

test("media thumbnail and duration are derived into app cache", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  const ts = "2026-06-29-0930";
  fs.writeFileSync(path.join(vlogDir, `${ts}.mov`), "media");
  writeJson(path.join(vlogDir, `${ts}.json`), baseMetadata({ id: ts }));
  const fakeThumbnail = path.join(repoRoot, "scripts", "fake-thumbnail.py");
  fs.writeFileSync(
    fakeThumbnail,
    [
      "import pathlib",
      "import sys",
      "pathlib.Path(sys.argv[-1]).write_bytes(b'jpg')",
      "",
    ].join("\n"),
  );
  const fakeProbe = path.join(repoRoot, "scripts", "fake-ffprobe.py");
  fs.writeFileSync(
    fakeProbe,
    [
      "import json",
      "print(json.dumps({'format': {'duration': '12.5'}}))",
      "",
    ].join("\n"),
  );
  config.thumbnailCommand = ["python3", fakeThumbnail];
  config.ffprobeCommand = ["python3", fakeProbe];

  const app = buildApp({ config, db });
  const mediaInfo = await app.inject({
    method: "GET",
    url: `/api/recordings/${ts}/media-info`,
  });
  assert.equal(mediaInfo.statusCode, 200);
  assert.equal(mediaInfo.json().durationSeconds, 12.5);
  assert.equal(mediaInfo.json().thumbnailUrl, `/api/recordings/${ts}/thumbnail`);

  const thumbnail = await app.inject({
    method: "GET",
    url: `/api/recordings/${ts}/thumbnail`,
  });
  assert.equal(thumbnail.statusCode, 200);
  assert.equal(thumbnail.headers["content-type"], "image/jpeg");
  assert.equal(
    fs.existsSync(path.join(config.thumbnailDir, `${ts}.json`)),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(config.thumbnailDir, `${ts}.jpg`)),
    true,
  );
  await app.close();
});

test("facets return real tags sorted by occurrence", async () => {
  const { config, db, vlogDir } = createTestContext();
  writeJson(path.join(vlogDir, "2026-06-29-0930.json"), baseMetadata());
  writeJson(
    path.join(vlogDir, "2026-06-29-0940.json"),
    baseMetadata({
      id: "2026-06-29-0940",
      timestamp_utc: "2026-06-29T04:10:00Z",
      timestamp_local: "2026-06-29T09:40:00+05:30",
      media_file: "2026-06-29-0940.mov",
      tags: ["work"],
    }),
  );

  const app = buildApp({ config, db });
  const facets = await app.inject({ method: "GET", url: "/api/facets" });

  assert.equal(facets.statusCode, 200);
  assert.deepEqual(facets.json().tags, ["work", "planning"]);
  assert.deepEqual(facets.json().tagCounts, { work: 2, planning: 1 });
  await app.close();
});

test("recordings API validates filters and paginates", async () => {
  const { config, db, vlogDir } = createTestContext();
  writeJson(path.join(vlogDir, "2026-06-29-0930.json"), baseMetadata());
  writeJson(
    path.join(vlogDir, "2026-06-29-0940.json"),
    baseMetadata({
      id: "2026-06-29-0940",
      timestamp_utc: "2026-06-29T04:10:00Z",
      timestamp_local: "2026-06-29T09:40:00+05:30",
      media_file: "2026-06-29-0940.mov",
    }),
  );
  refreshIndex(db, config);

  const app = buildApp({ config, db });
  const page = await app.inject({
    method: "GET",
    url: "/api/recordings?limit=1&offset=1",
  });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().pagination.count, 1);

  const badDate = await app.inject({
    method: "GET",
    url: "/api/recordings?date=2026-06",
  });
  assert.equal(badDate.statusCode, 400);

  const badQuality = await app.inject({
    method: "GET",
    url: "/api/recordings?metadata_quality=great",
  });
  assert.equal(badQuality.statusCode, 400);
  await app.close();
});

test("stop handles no active recording cleanly", async () => {
  const { config, db } = createTestContext();
  const app = buildApp({ config, db });

  const response = await app.inject({
    method: "POST",
    url: "/api/recordings/stop",
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().state, "idle");
  await app.close();
});

test("start returns conflict when a recording is already active", async () => {
  const { config, db, repoRoot } = createTestContext();
  fs.writeFileSync(
    path.join(repoRoot, "scripts", "privledger.py"),
    [
      "import signal",
      "import sys",
      "import time",
      "signal.signal(signal.SIGINT, lambda *_args: sys.exit(0))",
      "print('fake recorder started', flush=True)",
      "while True:",
      "    time.sleep(1)",
      "",
    ].join("\n"),
  );

  const app = buildApp({ config, db });
  const started = await app.inject({
    method: "POST",
    url: "/api/recordings/start",
  });
  assert.equal(started.statusCode, 200);
  assert.equal(started.json().state, "recording");

  const conflict = await app.inject({
    method: "POST",
    url: "/api/recordings/start",
  });
  assert.equal(conflict.statusCode, 409);

  const stopped = await app.inject({
    method: "POST",
    url: "/api/recordings/stop",
  });
  assert.equal(stopped.statusCode, 200);
  assert.equal(stopped.json().state, "idle");
  await app.close();
});

test("record command override drives start endpoint", async () => {
  const { config, db, repoRoot } = createTestContext();
  const fakeRecorder = path.join(repoRoot, "scripts", "fake-recorder.py");
  fs.writeFileSync(
    fakeRecorder,
    [
      "import signal",
      "import sys",
      "import time",
      "signal.signal(signal.SIGINT, lambda *_args: sys.exit(0))",
      "while True:",
      "    time.sleep(1)",
      "",
    ].join("\n"),
  );
  config.recordCommand = ["python3", fakeRecorder];

  const app = buildApp({ config, db });
  const started = await app.inject({
    method: "POST",
    url: "/api/recordings/start",
  });
  assert.equal(started.statusCode, 200);
  assert.equal(started.json().state, "recording");

  const stopped = await app.inject({
    method: "POST",
    url: "/api/recordings/stop",
  });
  assert.equal(stopped.statusCode, 200);
  assert.equal(stopped.json().state, "idle");
  await app.close();
});

test("record command strips interactive enrichment flag", () => {
  const config = createConfig({
    repoRoot: "/tmp/privledger-test-root",
    recordCommand: ["python3", "scripts/privledger.py", "--enrich"],
  });

  assert.deepEqual(config.recordCommand, ["python3", "scripts/privledger.py"]);
});

test("stop returns latest recording created by recorder process", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  writeJson(
    path.join(vlogDir, "2026-06-29-1020.json"),
    baseMetadata({
      id: "2026-06-29-1020",
      timestamp_utc: "2026-06-29T04:50:00Z",
      timestamp_local: "2026-06-29T10:20:00+05:30",
      media_file: "2026-06-29-1020.mov",
      tags: [],
    }),
  );
  const fakeRecorder = path.join(repoRoot, "scripts", "fake-recorder.py");
  fs.writeFileSync(
    fakeRecorder,
    [
      "import json",
      "import pathlib",
      "import signal",
      "import sys",
      "import time",
      `vlog = pathlib.Path(${JSON.stringify(vlogDir)})`,
      "def stop(*_args):",
      "    ts = '2026-06-29-1010'",
      "    (vlog / f'{ts}.mov').write_text('media')",
      "    (vlog / f'{ts}.json').write_text(json.dumps({",
      "        'id': ts,",
      "        'timestamp_utc': '2026-06-29T04:40:00Z',",
      "        'timestamp_local': '2026-06-29T10:10:00+05:30',",
      "        'schema_version': 1,",
      "        'pipeline_version': '0.1.0',",
      "        'metadata_quality': 'basic',",
      "        'media_file': f'{ts}.mov',",
      "        'video_device': 'fake',",
      "        'transcript_file': None,",
      "        'tags': []",
      "    }))",
      "    print(f'Metadata written -> {ts}.json', flush=True)",
      "    sys.exit(0)",
      "signal.signal(signal.SIGINT, stop)",
      "while True:",
      "    time.sleep(1)",
      "",
    ].join("\n"),
  );
  config.recordCommand = ["python3", fakeRecorder];

  const app = buildApp({ config, db });
  await app.inject({ method: "POST", url: "/api/recordings/start" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stopped = await app.inject({ method: "POST", url: "/api/recordings/stop" });

  assert.equal(stopped.statusCode, 200);
  assert.equal(stopped.json().recordingId, "2026-06-29-1010");
  assert.equal(stopped.json().latestRecording.id, "2026-06-29-1010");
  assert.equal(stopped.json().latestRecording.quality, "basic");
  await app.close();
});

test("enrichment API delegates describe and submit to enrich script", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  const ts = "2026-06-29-0930";
  writeJson(path.join(vlogDir, `${ts}.json`), baseMetadata({ id: ts }));
  refreshIndex(db, config);

  const fakeEnrich = path.join(repoRoot, "scripts", "fake-enrich.py");
  fs.writeFileSync(
    fakeEnrich,
    [
      "import json",
      "import pathlib",
      "import sys",
      `vlog = pathlib.Path(${JSON.stringify(vlogDir)})`,
      "mode, ts = sys.argv[1], sys.argv[2]",
      "if mode == '--describe':",
      "    print(json.dumps({'id': ts, 'tag_vocabulary': ['planning', 'sleep'], 'custom': {'enabled': False, 'schema_hash': None, 'fields': []}}))",
      "elif mode == '--json':",
      "    payload = json.load(sys.stdin)",
      "    path = vlog / f'{ts}.json'",
      "    data = json.loads(path.read_text())",
      "    data.update(payload)",
      "    path.write_text(json.dumps(data))",
      "    print(json.dumps({'ok': True, 'id': ts, 'metadata': data, 'changed': sorted(payload), 'field_errors': {}, 'message': None}))",
      "else:",
      "    sys.exit(2)",
      "",
    ].join("\n"),
  );
  config.enrichCommand = ["python3", fakeEnrich];

  const app = buildApp({ config, db });
  const described = await app.inject({
    method: "GET",
    url: `/api/recordings/${ts}/enrichment`,
  });
  assert.equal(described.statusCode, 200);
  assert.deepEqual(described.json().tag_vocabulary, ["planning", "sleep"]);

  const submitted = await app.inject({
    method: "POST",
    url: `/api/recordings/${ts}/enrichment`,
    payload: { mood: 5, tags: ["sleep"] },
  });
  assert.equal(submitted.statusCode, 200);

  const full = await app.inject({ method: "GET", url: `/api/recordings/${ts}/full` });
  assert.equal(full.json().life.mood, 5);
  assert.deepEqual(full.json().life.tags, ["sleep"]);
  await app.close();
});

test("enrichment describe does not require a preexisting SQLite row", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  const ts = "2026-06-29-0930";
  const fakeEnrich = path.join(repoRoot, "scripts", "fake-enrich.py");
  fs.writeFileSync(
    fakeEnrich,
    [
      "import json",
      "import pathlib",
      "import sys",
      `vlog = pathlib.Path(${JSON.stringify(vlogDir)})`,
      "mode, ts = sys.argv[1], sys.argv[2]",
      "if mode == '--describe':",
      "    json.loads((vlog / f'{ts}.json').read_text())",
      "    print(json.dumps({'id': ts, 'tag_vocabulary': ['work'], 'custom': {'enabled': False, 'schema_hash': None, 'fields': []}}))",
      "else:",
      "    sys.exit(2)",
      "",
    ].join("\n"),
  );
  config.enrichCommand = ["python3", fakeEnrich];

  const app = buildApp({ config, db });
  writeJson(path.join(vlogDir, `${ts}.json`), baseMetadata({ id: ts }));

  const described = await app.inject({
    method: "GET",
    url: `/api/recordings/${ts}/enrichment`,
  });

  assert.equal(described.statusCode, 200);
  assert.deepEqual(described.json().tag_vocabulary, ["work"]);
  await app.close();
});

test("enrichment API preserves structured validation errors", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  const ts = "2026-06-29-0930";
  writeJson(path.join(vlogDir, `${ts}.json`), baseMetadata({ id: ts }));
  refreshIndex(db, config);

  const fakeEnrich = path.join(repoRoot, "scripts", "fake-enrich-error.py");
  fs.writeFileSync(
    fakeEnrich,
    [
      "import json",
      "import sys",
      "mode, ts = sys.argv[1], sys.argv[2]",
      "if mode == '--json':",
      "    print(json.dumps({'ok': False, 'id': ts, 'metadata': {'id': ts}, 'changed': [], 'field_errors': {'tags': 'tags must exist in configured tag vocabulary'}, 'message': 'Validation failed'}))",
      "    sys.exit(1)",
      "print(json.dumps({'id': ts, 'tag_vocabulary': [], 'custom': {'enabled': False, 'schema_hash': None, 'fields': []}}))",
      "",
    ].join("\n"),
  );
  config.enrichCommand = ["python3", fakeEnrich];

  const app = buildApp({ config, db });
  const response = await app.inject({
    method: "POST",
    url: `/api/recordings/${ts}/enrichment`,
    payload: { tags: ["bad"] },
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().field, "tags");
  assert.equal(response.json().field_errors.tags, "tags must exist in configured tag vocabulary");
  assert.match(response.json().error, /Validation failed/);
  await app.close();
});

test("search follows transcripts through refresh, edit, and removal", async () => {
  const { config, db, vlogDir, transcriptDir } = createTestContext();
  const ts = "2026-06-29-0930";
  const metadataPath = path.join(vlogDir, `${ts}.json`);
  const transcriptPath = path.join(transcriptDir, `${ts}.whisper-large-v3-source.json`);
  const say = (text: string) =>
    writeJson(transcriptPath, { result: { language: "en" }, transcription: [{ text }] });
  writeJson(metadataPath, baseMetadata());
  writeJson(
    path.join(vlogDir, "2026-06-29-0940.json"),
    baseMetadata({ id: "2026-06-29-0940", transcript_file: null }),
  );
  say("walked beside the harbour");

  const app = buildApp({ config, db });
  const search = async (word: string) => {
    const response = await app.inject({ method: "GET", url: `/api/recordings?q=${word}` });
    assert.equal(response.statusCode, 200);
    return response.json().recordings.map((recording: { id: string }) => recording.id);
  };
  const refresh = () => app.inject({ method: "POST", url: "/api/index/refresh" });
  const indexedRows = () =>
    db.prepare("SELECT count(*) AS n FROM recordings_fts").get()?.n;

  assert.deepEqual(await search("harbour"), [ts]);
  assert.deepEqual(await search("mountain"), []);

  await refresh();
  assert.equal(indexedRows(), 1);

  say("climbed the mountain");
  await refresh();
  assert.deepEqual(await search("harbour"), []);
  assert.deepEqual(await search("mountain"), [ts]);

  fs.rmSync(metadataPath);
  await refresh();
  assert.equal(indexedRows(), 0);
  await app.close();
});

test("search works on an index created before the search table was fixed", async () => {
  const { config, db, vlogDir, transcriptDir } = createTestContext();
  const ts = "2026-06-29-0930";
  writeJson(path.join(vlogDir, `${ts}.json`), baseMetadata());
  writeJson(
    path.join(transcriptDir, `${ts}.whisper-large-v3-source.json`),
    transcriptPayload(),
  );
  db.exec(`
    DROP TABLE recordings_fts;
    CREATE VIRTUAL TABLE recordings_fts USING fts5(
      id UNINDEXED, full_text, text_preview, content=''
    );
    INSERT INTO recordings_fts VALUES ('${ts}', 'stale', 'stale');
  `);
  db.close();

  const app = buildApp({ config, db: openDatabase(config.dbPath) });
  const response = await app.inject({ method: "GET", url: "/api/recordings?q=privledger" });

  assert.equal(response.json().recordings[0]?.id, ts);
  await app.close();
});

test("only local pages can reach the API", async () => {
  const { config, db, repoRoot } = createTestContext();
  const started = path.join(repoRoot, "recorder-started");
  const fakeRecorder = path.join(repoRoot, "scripts", "fake-recorder.py");
  fs.writeFileSync(
    fakeRecorder,
    `import pathlib\npathlib.Path(${JSON.stringify(started)}).touch()\n`,
  );
  config.recordCommand = ["python3", fakeRecorder];
  const app = buildApp({ config, db });
  const statusFor = async (headers: { host: string; origin?: string }) =>
    (await app.inject({ method: "GET", url: "/api/status", headers })).statusCode;

  for (const headers of [
    { host: "127.0.0.1:4577" },
    { host: "localhost:4577" },
    { host: "[::1]:4577" },
    { host: "192.168.1.20:4577" },
    { host: "127.0.0.1:4577", origin: "http://127.0.0.1:5173" },
    { host: "127.0.0.1:4577", origin: "http://localhost:5173" },
    { host: "192.168.1.20:4577", origin: "http://192.168.1.20:5173" },
  ]) {
    assert.equal(await statusFor(headers), 200, JSON.stringify(headers));
  }

  for (const headers of [
    { host: "attacker.example" },
    { host: "localhost.attacker.example" },
    { host: "127.0.0.1.attacker.example" },
    { host: "127.0.0.1:4577", origin: "https://attacker.example" },
    { host: "127.0.0.1:4577", origin: "http://127.0.0.1.attacker.example" },
    { host: "127.0.0.1:4577", origin: "http://192.168.1.20" },
    { host: "127.0.0.1:4577", origin: "null" },
  ]) {
    assert.equal(await statusFor(headers), 403, JSON.stringify(headers));
  }

  const start = await app.inject({
    method: "POST",
    url: "/api/recordings/start",
    headers: { origin: "https://attacker.example" },
  });
  assert.equal(start.statusCode, 403);
  const status = await app.inject({ method: "GET", url: "/api/status" });
  assert.equal(status.json().recorder.pid, null);
  assert.equal(fs.existsSync(started), false);
  await app.close();
});

test("a configured bind hostname is an allowed host", async () => {
  const { config, db } = createTestContext();
  config.host = "journal.lan";
  const app = buildApp({ config, db });
  const response = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { host: "journal.lan:4577" },
  });

  assert.equal(response.statusCode, 200);
  await app.close();
});

test("media endpoint serves byte ranges so players can seek", async () => {
  const { config, db, vlogDir } = createTestContext();
  const media = "0123456789";
  const { length } = media;
  const last = length - 1;
  const recordings = { "2026-06-29-0930": ".mov", "2026-06-29-0940": ".mkv" };
  for (const [id, suffix] of Object.entries(recordings)) {
    fs.writeFileSync(path.join(vlogDir, `${id}${suffix}`), media);
    writeJson(
      path.join(vlogDir, `${id}.json`),
      baseMetadata({ id, media_file: `${id}${suffix}` }),
    );
  }
  const app = buildApp({ config, db });
  const get = (range?: string, id = "2026-06-29-0930") =>
    app.inject({
      method: "GET",
      url: `/api/recordings/${id}/media`,
      headers: range ? { range } : {},
    });

  for (const range of [undefined, "bytes=5-2", "bytes=-", "bytes=0-1,4-5", "items=0-1"]) {
    const full = await get(range);
    assert.equal(full.statusCode, 200, `${range}`);
    assert.equal(full.body, media, `${range}`);
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.equal(full.headers["content-length"], String(length));
    assert.equal(full.headers["content-type"], "video/quicktime");
  }
  assert.equal(
    (await get(undefined, "2026-06-29-0940")).headers["content-type"],
    "video/x-matroska",
  );

  for (const [range, start, end] of [
    ["bytes=2-4", 2, 4],
    ["bytes=0-", 0, last],
    [`bytes=${last}-${last}`, last, last],
    [`bytes=4-${length}`, 4, last],
    ["bytes=-3", length - 3, last],
    [`bytes=-${length + 1}`, 0, last],
  ] as const) {
    const partial = await get(range);
    assert.equal(partial.statusCode, 206, range);
    assert.equal(partial.body, media.slice(start, end + 1), range);
    assert.equal(partial.headers["content-range"], `bytes ${start}-${end}/${length}`);
    assert.equal(partial.headers["content-length"], String(end - start + 1));
  }

  for (const range of [`bytes=${length}-`, "bytes=-0"]) {
    const outside = await get(range);
    assert.equal(outside.statusCode, 416, range);
    assert.equal(outside.headers["content-range"], `bytes */${length}`);
  }
  await app.close();
});

function writeFakeRecorder(repoRoot: string, vlogDir: string, body: string[]) {
  const script = path.join(repoRoot, "scripts", "fake-recorder.py");
  fs.writeFileSync(
    script,
    [
      "import json, pathlib, signal, sys, time",
      `vlog = pathlib.Path(${JSON.stringify(vlogDir)})`,
      "def save(ts):",
      "    (vlog / f'{ts}.json').write_text(json.dumps({'id': ts, 'timestamp_utc': '2026-06-29T04:40:00Z', 'schema_version': 1, 'pipeline_version': '0.1.0', 'metadata_quality': 'basic', 'media_file': f'{ts}.mov', 'tags': []}))",
      "    print(f'[fake] Metadata written -> {ts}.json', flush=True)",
      ...body,
      "",
    ].join("\n"),
  );
  return ["python3", script];
}

test("a session that saved nothing never returns an earlier entry", async () => {
  const failures = [
    {
      name: "ends by itself",
      body: [
        "print(\"+ echo '[fake] ERROR: traced, not reported'\", file=sys.stderr)",
        "print('[fake] ERROR: camera missing', file=sys.stderr)",
        "print('[fake] ERROR: no media artifact found', file=sys.stderr)",
        "sys.exit(1)",
      ],
      lastError: "camera missing",
    },
    {
      name: "fails while stopping",
      body: [
        "signal.signal(signal.SIGINT, lambda *_args: sys.exit(3))",
        "print('ready', flush=True)",
        "while True: time.sleep(0.05)",
      ],
      lastError: "recorder exited with code 3",
      stopWhen: "ready",
    },
    { name: "cannot be launched", command: ["/no/such/recorder"], lastError: /ENOENT/ },
  ];

  for (const { name, body, command, lastError, stopWhen } of failures) {
    const { config, db, repoRoot, vlogDir } = createTestContext();
    writeJson(path.join(vlogDir, "2026-06-29-0930.json"), baseMetadata());
    config.recordCommand = command ?? writeFakeRecorder(repoRoot, vlogDir, body ?? []);
    const app = buildApp({ config, db });
    const recorder = async () =>
      (await app.inject({ method: "GET", url: "/api/status" })).json().recorder;

    await app.inject({ method: "POST", url: "/api/recordings/start" });
    await waitFor(async () => {
      const current = await recorder();
      return stopWhen
        ? current.recentLogs.includes(stopWhen)
        : current.state === "last_error";
    });
    const stopped = await app.inject({ method: "POST", url: "/api/recordings/stop" });

    assert.equal(stopped.statusCode, 200, name);
    assert.equal(stopped.json().recordingId, null, name);
    assert.equal(stopped.json().latestRecording ?? null, null, name);
    if (typeof lastError === "string") {
      assert.equal(stopped.json().lastError, lastError, name);
    } else {
      assert.match(stopped.json().lastError, lastError, name);
    }
    await app.close();
  }
});

test("a session that ended by itself is still found by stop", async () => {
  const { config, db, repoRoot, vlogDir } = createTestContext();
  const ts = "2026-06-29-1010";
  writeJson(
    path.join(vlogDir, "2026-06-29-1020.json"),
    baseMetadata({ id: "2026-06-29-1020", timestamp_utc: "2026-06-29T04:50:00Z" }),
  );
  config.recordCommand = writeFakeRecorder(repoRoot, vlogDir, [`save('${ts}')`]);
  const app = buildApp({ config, db });

  await app.inject({ method: "POST", url: "/api/recordings/start" });
  await waitFor(async () => {
    const status = await app.inject({ method: "GET", url: "/api/status" });
    return status.json().recorder.state === "idle";
  });
  const stopped = await app.inject({ method: "POST", url: "/api/recordings/stop" });

  assert.equal(stopped.json().recordingId, ts);
  assert.equal(stopped.json().latestRecording.id, ts);
  await app.close();
});

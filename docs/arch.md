# Privledger Architecture

Privledger is a filesystem-authoritative recording and metadata pipeline.

For operational docs, see:

- [operations.md](./operations.md) - setup, commands, recording, and verification
- [metadata.md](./metadata.md) - schema fields, writers, validation, and tag/focus invariants
- [enrichment.md](./enrichment.md) - user-editable metadata, prompts, typo resolution, and re-prompt behavior
- [transcript.md](./transcript.md) - transcript sidecars, metadata linking, and translation artifacts
- [tags.md](./tags.md) - tag semantics and vocabulary rules
- [test.md](./test.md) - behavior matrix and failure cases

## Core Principle

The filesystem determines capture outcome. Process exit codes are advisory.

Single session = one timestamp = one media classification = one metadata record.

## Layer Boundaries

Each layer owns one class of responsibility. Cross-layer leakage should be treated as an architectural problem.

| Layer | Owns | Must Not Own |
|---|---|---|
| `config/` | local runtime inputs and controlled vocabulary files | capture classification or validation logic |
| `scripts/record-linux.sh` / `scripts/record-mac.sh` | media capture, temporary file lifecycle, final media artifact | metadata classification |
| `scripts/privledger.py` | platform detection, shared orchestration, timestamp generation, artifact classification, metadata write | user enrichment prompts |
| `scripts/privledger-linux.py` / `scripts/privledger-mac.py` | debug-only platform recorder configuration shims | duplicated metadata logic |
| `scripts/recording_session.py` | the session file and its lock, session state, stop requests | media classification or metadata |
| `apps/api/` | starting the recorder, serving what the pipeline reports | recording state of its own |
| filesystem | capture outcome evidence | schema interpretation |
| `metadata/writer.py` | metadata construction, invariant check, schema validation, atomic write | user interaction |
| `metadata/rewrite.py` | allowed-field metadata rewrites and narrow transcript link patches | prompt UI or transcript generation |
| `metadata/check.py` | strict stored-data invariants | fuzzy typo correction |
| `metadata/tags.py` | exact tag vocabulary loading and tag/focus predicates | prompt UI |
| `metadata/custom_schema.py` | custom metadata schema loading and type normalization | prompt rendering or persistence |
| `schema_validation.py` | JSON schema validation wrapper | semantic invariant definitions |
| `scripts/enrich.py` | user input, typo resolution, re-prompt behavior | durable invariant definitions |
| `schemas/` | runtime JSON schema contracts | production behavior or schema-specific code |
| `tests/` | behavior verification and mock capture cases | changing production behavior |

## Data Flow

```text
user
↓
scripts/privledger.py        # detect platform, load env/schema, timestamp, supervision, metadata write
↓
scripts/record-linux.sh      # Linux: device checks, run ffmpeg, manage lifecycle
or scripts/record-mac.sh     # macOS: run avcam-cli, manage lifecycle
↓
ffmpeg or avcam-cli          # capture → temp file
↓
record script                # validate duration advisory, finalize media artifact
↓
filesystem
├── TS.mkv / TS.mov          # successful artifact
├── TS.mkv.bad.mkv / TS.mov.bad.mov
└── no file                  # preflight failure
↓
scripts/privledger.py        # classify state from filesystem
↓
metadata/writer.py           # build + validate + atomic write
↓
vlog/TS.json                 # final metadata
```

Optional enrichment:

```text
scripts/enrich.py            # load TS.json → prompt user → update mutable fields
↓
metadata/rewrite.py          # enforce allowed fields
↓
metadata/writer.py           # validate + atomic overwrite
↓
vlog/TS.json
```

Optional transcription:

```text
scripts/transcript_batch.py transcribe  # media artifact -> source transcript sidecar
↓
metadata/rewrite.py          # patch transcript_file + metadata_quality only
↓
metadata/writer.py           # atomic overwrite primitive
↓
vlog/TS.json
```

## Stage Contracts

| Stage | Input | Output | Purpose |
|---|---|---|---|
| `privledger.py` | platform + env + schema | timestamp + recorder process + metadata | platform selection and shared supervision |
| `privledger-linux.py` / `privledger-mac.py` | debug flag | forced platform config | platform-specific debugging only |
| `record-linux.sh` / `record-mac.sh` | timestamp + env | media artifact, bad artifact, or no artifact | produce media artifact |
| `ffmpeg` | devices | temp media file | encode audio/video |
| recorder script post | temp file | final media artifact | validate + finalize |
| `privledger.py` post | filesystem | classification | determine outcome |
| `writer.py` | metadata fields | `.json` | validate + persist |
| `rewrite.py` | existing `.json` + allowed updates | updated `.json` | constrain rewrite surface |
| `enrich.py` | existing `.json` | updated `.json` | user-driven enrichment |
| `transcript_batch.py transcribe` | good media artifact + metadata | source transcript sidecar + metadata link | source-language transcription |
| `transcript_batch.py translate` | good media artifact + source transcript | English translated sidecar | Whisper speech translation |

## Artifact Model

Exactly one of these should exist per session:

- `TS.mkv`
- `TS.mkv.bad.mkv`
- `TS.mov`
- `TS.mov.bad.mov`
- no media artifact

Both good and bad artifacts for the same timestamp are an invariant violation. For example, `TS.mkv` plus `TS.mkv.bad.mkv`, or `TS.mov` plus `TS.mov.bad.mov`.

Metadata exists only if a media artifact exists and metadata validation succeeds.

## Session Model

`.privledger/recording-session.json` describes the latest recording session. The recorder writes it before it does anything else, and holds a lock on `recording-session.lock` until the session ends. The capture script and ffmpeg share that lock. The recorder writes the outcome before it lets go, so every session is in exactly one state:

| Outcome in the file | Lock | State |
|---|---|---|
| `saved`, with the entry id | any | `saved` |
| `failed`, with the reason | any | `failed` |
| none | held | `recording` |
| none | free | `interrupted` |
| no session file | any | `idle` |

`saved` means an entry was written; a degraded capture is a saved entry with `metadata_quality=bad`.

A capture script says why it gave up by writing one line to `FAILURE_REASON_FILE`. The recorder uses it as the reason only when no media artifact exists.

`recording_session.py status` prints the state, and `recording_session.py stop` ends the active session and prints its outcome. The API uses these two commands, so restarting it does not affect a recording, and a recording started in a terminal is visible to it.

## Invariants

These invariants describe boundaries that should remain true as the project evolves.

- A1: The filesystem is authoritative for capture classification; recorder exit status is advisory.
- A2: A session has one timestamp and at most one final media artifact. Its id is the UTC minute (`YYYY-MM-DD-HHMM`), or the UTC second (`YYYY-MM-DD-HHMMSS`) when files for that minute already exist. A new session never reuses an existing id.
- A3: Metadata is written only after media artifact classification succeeds.
- A4: Media artifacts are not deleted when metadata validation or writing fails.
- A5: `metadata/writer.py` owns the atomic JSON write primitive used by production metadata write paths.
- A6: `metadata/check.py` validates stored-data invariants strictly; it does not interpret typos.
- A7: `metadata/tags.py` owns exact tag vocabulary loading and reusable tag/focus predicates.
- A8: `scripts/enrich.py` resolves human input before validation; it must not redefine durable tag/focus rules.
- A9: Schema validation rejects unknown fields and shape-level metadata violations.
- A10: Tests should encode documented behavior before behavior is changed.
- A11: A session is on disk before capture starts and is in exactly one state. Only the recorder writes it; `scripts/recording_session.py` alone classifies it.
- A12: At most one session is active. The lock decides this, not a process id.

## Failure Matrix

| Condition | Artifact | Metadata | Exit Code |
|---|---|---|---|
| Successful capture | `TS.mkv` | written as `basic` | `0` |
| Degraded capture after start | `TS.mkv.bad.mkv` | written as `bad` | non-zero |
| Preflight failure | none | none | non-zero |
| Another session is active | none | none | `1`; the active session is unchanged |
| Recorder killed during capture | capture continues until stopped; its file remains | none | session is `interrupted` |
| Minute and second ids both already used | earlier files unchanged | earlier files unchanged | `1` |
| Both good and bad artifacts exist | both | none | `2` |
| Metadata validation/write failure | media artifact remains | none | `1` |

## Project Tree

Generated artifacts and local data volume details are omitted. The ignored runtime directories are created locally.

```text
.
├── apps/
│   ├── api/ - Fastify API, SQLite index, and pipeline process control
│   └── web/ - React dashboard and isolated Playwright tests
├── config/ - sample runtime configuration and controlled vocabularies
│   ├── custom_schema.yaml
│   ├── env.sample
│   └── tags.txt
├── docs/ - architecture, operations, schemas, and test guidance
├── metadata/ - metadata invariants, rewrite policy, and persistence
├── schemas/ - runtime JSON schema contracts
├── scripts/ - Python pipeline, platform recorder commands, and dev lifecycle
│   └── dev.sh
├── tests/ - Python behavior and schema verification
├── tools/avcam-cli - macOS camera capture submodule
├── README.md
├── requirements.txt
└── schema_validation.py

Local ignored runtime directories:
  vlog/          durable recordings, metadata, and transcripts
  logs/          disposable capture logs
  .privledger/   rebuildable SQLite index, thumbnails, latest session, and dev service state
```
```

## Known Tradeoffs

- The current CLI prompt is linear. It rejects invalid focus/tag states and re-prompts, but it does not yet offer a full tag-removal UI.
- Webcam-dependent recording behavior is tested through mocks unless the process has macOS camera and microphone permission.

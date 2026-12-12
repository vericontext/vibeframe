---
type: Reference
title: "Implementation Status: Execution Contract (M1) And Durable Jobs (M2)"
description: "What the M1 execution contract slice and the M2 durable jobs and local runtime actually do, and how each claim was verified."
tags: [execution-contract, jobs, runtime, status, verification]
---

# Implementation Status: Execution Contract (M1) And Durable Jobs (M2)

This ledger records what the M1 slice of the execution contract does and how each claim was verified, and, in [its M2 section](#m2-durable-jobs-and-the-local-runtime), the same for durable jobs and the local runtime.
The M1 sections were written on 2026-12-12 against commit `f22563c` (`feat: capability list and operation execute commands and MCP tools`) on Node v22.23.3, pnpm 9.15.4 and FFmpeg 8.1 on macOS.
The design and its reasons are in [ADR 0002](../adr/0002-execution-contract.md); the plan it belongs to is [the migration plan](../architecture/migration-plan.md).

## Verification tags

Every claim below carries exactly one tag:

- **UNIT-VERIFIED**: pure logic, covered by in-process tests with no external tool and no faked network.
- **MOCK-VERIFIED**: covered by tests that run the real code path against the fake provider network (`packages/cli/src/testing/fake-provider-network.ts`), which replaces `fetch` and answers like the provider; no real host is contacted.
- **LOCAL-INTEGRATION-VERIFIED**: covered by tests or runs that execute real local tools (FFmpeg, ffprobe) or the built CLI process on this machine.
- **UNVERIFIED**: built but not exercised by any test or run recorded here.

Nothing tagged MOCK-VERIFIED has been run against a live provider.
No paid provider call was made for M1.

## Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| CLI command | `vibe capability list [--operation <id>]` | `listCapabilities()`, `getCapability()` |
| CLI command | `vibe operation execute <operation> --params '<json>'` | `executeOperation()` |
| MCP tool | `capability_list` (cost tier `free`) | `listCapabilities()`, `getCapability()` |
| MCP tool | `operation_execute` (cost tier `high`) | `executeOperation()` |

- The contract module is `packages/cli/src/execution/`.
- The MCP tools are defined in `packages/cli/src/tools/manifest/operation.ts` and included in the manifest in `packages/cli/src/tools/manifest/index.ts`.
- The CLI commands are `packages/cli/src/commands/capability.ts` and `packages/cli/src/commands/operation.ts`, registered in `packages/cli/src/index.ts`.
- The JSON Schemas are in `packages/cli/schemas/execution/`: `capability.schema.json`, `request.schema.json` and `receipt.schema.json` (draft 2020-12, contract version `"1"`).
- With `--json`, `vibe capability list` prints the success envelope with `data.contractVersion` and `data.capabilities`, and `vibe operation execute` prints it with `data.receipt`.
- `vibe schema --list` lists `capability.list` (cost `free`, surface `agent`) and `operation.execute` (cost `high`, surface `agent`) alongside the 81 paths it listed at `bf7ec34`, 83 paths in total.

## Capability ledger

### Discovery

| Claim | Tag | Evidence |
| --- | --- | --- |
| The listing describes `image.generate`, `media.resize`, `media.thumbnail` and `media.inspect` with media types, a parameter schema, execution mode, cost and location. | UNIT-VERIFIED | `execute.test.ts`: "describes the five operations with parameters, cost, mode, and location" |
| The `image.generate` providers, models, aliases and defaults equal what the catalog returns through `listModels()` and `defaultModel()`, plus the mock. | UNIT-VERIFIED | `execute.test.ts`: "lists exactly the catalog's image providers and models, plus the mock" |
| The new non-test source contains no catalog model id literal. | UNIT-VERIFIED | `grep -rnE 'gpt-image\|nano-banana\|grok-imagine'` over the new source files, excluding tests, matched nothing (exit 1) |
| `vibe capability list --json` runs with no keys, no `.env` and an empty config home. | LOCAL-INTEGRATION-VERIFIED | `operation.test.ts`: "lists the five operations as JSON without keys, video.generate as async"; the keyless run below |
| `capability_list` returns the same descriptors as `listCapabilities()`. | UNIT-VERIFIED | `tools/manifest/operation.test.ts`: "returns the same descriptors as listCapabilities()" |

### Mock image generation

| Claim | Tag | Evidence |
| --- | --- | --- |
| The mock provider writes byte-identical PNGs for the same request, whatever the output path, with zero cost and no take. | UNIT-VERIFIED | `execute.test.ts`: "writes the same bytes for the same request, with a full receipt and no cost" |
| A different prompt or seed gives different pixels. | UNIT-VERIFIED | `execute.test.ts`: "draws different pixels for a different prompt or seed" |
| The mock PNG is valid: signature, IHDR size and chunk CRCs. | UNIT-VERIFIED | `execute.test.ts`: "writes a valid PNG: signature, IHDR size, and chunk CRCs" |
| The mock is not registered in the ai-providers registry, the provider resolver, doctor, setup or the catalog. | UNIT-VERIFIED | `grep` for `"mock"` in `packages/ai-providers/src`, `provider-resolver.ts`, `doctor.ts` and `setup.ts` (non-test) matched nothing; the descriptor test asserts the provider list is `IMAGE_GENERATOR_PROVIDERS` plus the mock |

The mock provider is a local fixture.
It says nothing about the behavior or output of any real provider.

### Real image adapter

| Claim | Tag | Evidence |
| --- | --- | --- |
| `image.generate` with `openai` runs the real `executeImageGenerate` and adapter, and the receipt names the provider and the catalog default model. | MOCK-VERIFIED | `execute.network.test.ts`: "returns a receipt linked to the one take and ledger line the generation wrote" |
| That run writes one take file and exactly one ledger line, and the receipt's `takeId`, cost, basis and output hash match the take. | MOCK-VERIFIED | same test |
| The receipt carries one cost summary (`usd`, `currency`, `basis`, `verified`) and does not contain the API key it was given. | MOCK-VERIFIED | same test; `schemas.test.ts`: "validate a real-adapter receipt over the fake network" |
| The take records the surface: `operation execute` from the CLI, `operation_execute` from MCP. | MOCK-VERIFIED | `execute.network.test.ts`: "records the MCP surface on the take" |
| An image of the wrong size fails technical validation, and the receipt still links the take that was paid for. | MOCK-VERIFIED | `execute.network.test.ts`: "fails technical validation when the image is not the size asked for" |
| With `VIBE_TAKES=off`, the receipt carries the catalog estimate and no take or ledger line is written. | MOCK-VERIFIED | `execute.network.test.ts`: "falls back to the catalog estimate when takes are off" |
| `image.generate` with `gemini` or `grok` through the contract. | UNVERIFIED | No contract test runs these providers; their adapters have their own tests outside the contract |
| Live paid generation through the contract against any real provider. | UNVERIFIED | No paid call was made |

### Local media operations

| Claim | Tag | Evidence |
| --- | --- | --- |
| `media.resize` writes exactly the requested size, and its receipt lists the source as an input with the same hash as the generate receipt's output. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: "generates, resizes, thumbnails, and inspects with matching artifact records"; the keyless run below |
| `media.thumbnail` writes a cover-scaled, center-cropped frame of the requested size from an image or a video at a given time. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: the test above and "crops a video frame to cover the thumbnail size" |
| `media.inspect` returns ffprobe streams and format in `result`, with technical validation `skipped`. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: the first test; the keyless run below |
| Local receipts name no provider or model and report `usd: 0`, basis `none`. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`; the keyless run below |
| A failing FFmpeg run returns a failed receipt with `EXECUTION_FAILED` and no outputs. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: "fails a receipt whose output does not match the request" |
| A refused `time` on a still image writes nothing. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: "refuses a time for a still image" |
| A missing FFmpeg is refused before anything runs. | UNVERIFIED | The check exists in `prepareInput` in `execute.ts`; no test removes FFmpeg |

### Artifacts and validation

| Claim | Tag | Evidence |
| --- | --- | --- |
| Artifact hashes are sha256 from `hashFile` and equal `shasum -a 256` of the file; `bytes` equals the file size. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts` compares against `node:crypto` and `statSync`; the keyless run below compares against `shasum -a 256` and `wc -c` |
| MIME type is detected from magic bytes, so a JPEG named `.png` fails the `mime` check. | LOCAL-INTEGRATION-VERIFIED | `execute.ffmpeg.test.ts`: "fails a receipt whose output does not match the request" (the fixture JPEG is made with FFmpeg) |
| A wrong-size output fails the `dimensions` check. | LOCAL-INTEGRATION-VERIFIED | same test |
| Semantic validation is reported as `not-performed`. | UNIT-VERIFIED | `execute.test.ts`: "writes the same bytes for the same request, with a full receipt and no cost" asserts `semantic: { status: "not-performed" }` |

### Strict rejection

| Claim | Tag | Evidence |
| --- | --- | --- |
| An unknown operation, unknown parameter, wrongly typed parameter, missing required parameter, unlisted provider, unlisted model, parameter the provider does not take, mock without dimensions or with a non-PNG output, or missing input is refused with a structured error, and no file, take or ledger line is written. | UNIT-VERIFIED | `execute.test.ts`: the "refused requests write nothing" block (nine tests besides the key test below) |
| A real provider without its key is refused as `API_KEY_MISSING` and writes nothing. | UNIT-VERIFIED | `execute.test.ts`: "a real provider without its key, as API_KEY_MISSING" |
| The CLI refuses an unknown operation and an unknown parameter with exit code 2 and the JSON error envelope, and writes nothing. | LOCAL-INTEGRATION-VERIFIED | `operation.test.ts` (spawns the built CLI); the keyless run below |
| The CLI refuses `--params` that is not JSON. | LOCAL-INTEGRATION-VERIFIED | `operation.test.ts`: "refuses --params that is not JSON" |
| `operation_execute` returns `success: false` with a structured failure for an unknown operation or parameter. | UNIT-VERIFIED | `tools/manifest/operation.test.ts`: the two "fails with a structured error" tests |
| A request whose `schemaVersion` is not `"1"` is refused. | UNVERIFIED | The check is in `executeOperation`; no test sends another version |
| A retired catalog model is refused. | UNVERIFIED | The check calls `modelLifecycle`; no test uses a retired model |

### File-access bounds

A security review of the first M1 commits found that an output could be written outside the working directory, that FFmpeg would open any input regardless of its content, and that `operation_execute` was annotated as non-destructive while it overwrote files.
The first was reproduced end to end (`"output":"../escaped.png"` wrote a file one directory up); the FFmpeg 8.1 build used here refused the playlist trick on its own, which older builds are not guaranteed to do.
These rows record the fix.

| Claim | Tag | Evidence |
| --- | --- | --- |
| A relative output that climbs out of the working directory is refused for CLI and MCP callers, and nothing is written. | UNIT-VERIFIED | `execute.bounds.test.ts`: "refuses a relative output that climbs out of the working directory" |
| An MCP caller cannot read or write outside its workspace, through an absolute path, a symlinked directory, or a dangling symlink; a CLI caller may still name an absolute output. | UNIT-VERIFIED | `execute.bounds.test.ts`: the absolute-path, symlink, and "MCP inputs" tests |
| String parameters with control characters are refused (a newline in a prompt is allowed). | UNIT-VERIFIED | `execute.bounds.test.ts`: "refuses control characters", "still allows a newline in a prompt" |
| An input is accepted only when its magic bytes are a type the operation lists; a playlist named `.png` is refused by resize, thumbnail, and inspect. | LOCAL-INTEGRATION-VERIFIED | `execute.bounds.test.ts`: "refuses a playlist disguised as an image" (runs FFmpeg); the built CLI refused the same file |
| Every FFmpeg and ffprobe call opens its input with the file protocol only and the media demuxers only. | LOCAL-INTEGRATION-VERIFIED | `execute.bounds.test.ts`: "keeps FFmpeg on the file protocol and the media demuxers" |
| No operation replaces a file: an existing output is refused, the mock writes with `wx`, and FFmpeg runs with `-n`, so the `destructive: false` annotation holds. | UNIT-VERIFIED | `execute.bounds.test.ts`: "no operation replaces a file", "refuses a resize onto an existing file" |

### Schemas, MCP and compatibility

| Claim | Tag | Evidence |
| --- | --- | --- |
| The committed schemas compile under Ajv (draft 2020-12), every capability descriptor validates, and mock receipts validate while malformed ones (wrong version, cost without fields, `md5` hash, extra `apiKey` field, no `executionId`) do not. | UNIT-VERIFIED | `schemas.test.ts`: "each has an $id and the contract's schema version", "validate every capability descriptor, sync and async", "validate requests", "validate a mock receipt and reject a malformed one" |
| Real-adapter receipts, completed and failed, validate against the receipt schema. | MOCK-VERIFIED | `schemas.test.ts`: "validate a real-adapter receipt over the fake network" |
| Local operation receipts validate against the receipt schema. | LOCAL-INTEGRATION-VERIFIED | `schemas.test.ts`: "validate local operation receipts" (skipped without FFmpeg; it ran here) |
| `operation_execute` returns a completed receipt for a mock run, through the same `executeOperation`. | UNIT-VERIFIED | `tools/manifest/operation.test.ts`: "returns a completed receipt for a mock image run" |
| The MCP server exposes 70 tools, including the two new ones, in sync with the CLI manifest. | UNIT-VERIFIED | `packages/mcp-server/src/index.test.ts` and `packages/mcp-server/src/tools/cli-sync.test.ts` |
| `vibe schema --list` still lists all 81 baseline paths, plus the two new ones with a cost tier and a surface. | LOCAL-INTEGRATION-VERIFIED | `cli-compat.test.ts` (runs the built CLI); `node packages/cli/dist/index.js schema --list` printed 83 entries |
| Existing JSON envelopes are unchanged. | LOCAL-INTEGRATION-VERIFIED | `envelope-snapshots.test.ts` and `error-envelopes.test.ts` (spawn the built CLI) |

## Keyless command sequence

This sequence needs no provider key, no network and no `.env`.
It needs Node 20 or later, FFmpeg with ffprobe, and a built CLI (`pnpm install && pnpm build` in the repository).
`<repo>` is the repository root and `<scratch>` any empty directory.

`VIBEFRAME_CONFIG_HOME` points the CLI at an empty config directory, so no saved key or setting is read.
`VIBE_NO_DOTENV=1` is needed when the working directory is inside the repository tree, because `loadEnv` (`packages/cli/src/utils/api-key.ts`) walks up from the working directory and also loads the monorepo root `.env`.

```sh
mkdir -p <scratch>/work <scratch>/config
cd <scratch>/work
export VIBEFRAME_CONFIG_HOME=<scratch>/config VIBE_NO_DOTENV=1
unset OPENAI_API_KEY GOOGLE_API_KEY XAI_API_KEY

node <repo>/packages/cli/dist/index.js capability list --json > cap.json
node <repo>/packages/cli/dist/index.js operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"gen.png"}' --json > gen.json
node <repo>/packages/cli/dist/index.js operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"gen2.png"}' --json > gen2.json
cmp gen.png gen2.png
node <repo>/packages/cli/dist/index.js operation execute media.resize --params '{"input":"gen.png","width":320,"height":180,"output":"small.png"}' --json > resize.json
node <repo>/packages/cli/dist/index.js operation execute media.thumbnail --params '{"input":"gen.png","width":160,"height":90,"output":"thumb.jpg"}' --json > thumb.json
node <repo>/packages/cli/dist/index.js operation execute media.inspect --params '{"input":"small.png"}' --json > inspect.json

ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 gen.png
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 small.png
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 thumb.jpg
shasum -a 256 gen.png gen2.png small.png thumb.jpg
```

Each `operation execute` step prints the success envelope with the receipt in `data.receipt`.

### Recorded run

Run on 2026-12-12 in the run's scratch directory (inside the repository tree), with the provider key variables unset, `VIBEFRAME_CONFIG_HOME` set to an empty directory and `VIBE_NO_DOTENV=1`.
The tag for this run is LOCAL-INTEGRATION-VERIFIED.

| Step | Exit code | Result |
| --- | --- | --- |
| `capability list --json` | 0 | `contractVersion` `"1"`; `image.generate` remote, paid; `media.resize`, `media.thumbnail`, `media.inspect` local, free; all `sync` |
| `operation execute image.generate` (mock, 640x360, `gen.png`) | 0 | `status: "completed"`, `schemaVersion: "1"`, `provider: "mock"`, `model: null`, cost `0` basis `none`, checks `exists`, `mime`, `dimensions` passed |
| `operation execute image.generate` (same request, `gen2.png`) | 0 | `status: "completed"` |
| `cmp gen.png gen2.png` | 0 | identical bytes; both sha256 `14393b9c1f6a16d5a0e408c4497afe9b58fcbcedcb5a723b71e394bac2efdbe0` |
| `operation execute media.resize` (320x180, `small.png`) | 0 | `status: "completed"`, `provider: null`, input hash equals the generate receipt's output hash, output `image/png` 320x180 |
| `operation execute media.thumbnail` (160x90, `thumb.jpg`) | 0 | `status: "completed"`, output `image/jpeg` 160x90, validation passed |
| `operation execute media.inspect` (`small.png`) | 0 | `status: "completed"`, no outputs, `result` has `streams` and `format`, technical validation `skipped` |
| `ffprobe ... gen.png` | 0 | `640,360` |
| `ffprobe ... small.png` | 0 | `320,180` |
| `ffprobe ... thumb.jpg` | 0 | `160,90` |
| `shasum -a 256` and `wc -c` | 0 | every output hash and byte count equals its receipt's `hash.value` and `bytes` (`gen.png` 47379 bytes, `small.png` 15261, `thumb.jpg` 6740) |
| `operation execute nope.unknown --params '{}' --json` | 2 | JSON error envelope on stderr, `success: false`, `code: "USAGE_ERROR"`, message names `nope.unknown` |
| `operation execute media.resize` with an extra `bogusParam` and output `never.png` | 2 | JSON error envelope, `code: "USAGE_ERROR"`, message names `bogusParam`; `never.png` was not created (`test -e never.png` exited 1) |

The config directory was still empty after the run: the mock and local operations wrote no take and no ledger line.

The `small.png` and `thumb.jpg` hashes depend on the FFmpeg build and are not expected to match on another machine; only the mock outputs are deterministic.

## Commands run for this ledger

All from the repository root on 2026-12-12 unless a directory is named.

| Command | Exit code |
| --- | --- |
| `pnpm build` | 0 |
| `pnpm lint` | 0 |
| `pnpm typecheck` | 0 |
| `pnpm gen:reference:check` | 0 |
| `pnpm gen:models:check` | 0 |
| `pnpm agent-sync:check` | 0 |
| `bash scripts/sync-counts.sh --check` | 0 |
| `pnpm providers:check --offline` | 0 |
| `npx vitest run src/execution/` (in `packages/cli`) | 0 |
| `npx vitest run src/commands/operation.test.ts src/commands/cli-compat.test.ts src/tools/manifest/operation.test.ts` (in `packages/cli`) | 0 |
| `npx vitest run src/commands/envelope-snapshots.test.ts src/commands/error-envelopes.test.ts` (in `packages/cli`) | 0 |
| `npx vitest run src/index.test.ts src/tools/cli-sync.test.ts` (in `packages/mcp-server`) | 0 |
| `node packages/cli/dist/index.js schema --list` | 0 |

The full suite, `pnpm test`, is the gate check for this milestone and is run by the tester; this ledger records no result or count from it.

## Not built in M1

These are out of scope for M1 and are not claimed anywhere above:

- receipt persistence, a receipt store or a `receipt show` command;
- signed receipts, a content-addressed artifact store or BLAKE3;
- asynchronous execution, jobs, budgets or policies through the contract;
- `video.generate`, audio, speech, caption or composition operations;
- routing existing commands (`vibe generate image`, `vibe edit`, `vibe media`, `vibe run`) through the contract;
- shipping the JSON Schemas in the published npm package.

## M2: Durable jobs and the local runtime

This section maps every M2 done-when item (AC-1 to AC-18) to the tests that cover it.
It was written on 2026-12-12 against commit `e397805` (`test: real-process runtime tests for client independence, single writer, and SIGKILL recovery`).
The design and its reasons are in [ADR 0003](../adr/0003-durable-jobs-and-local-runtime.md); the M2 slice of [the migration plan](../architecture/migration-plan.md) says what moved and what stayed.

The tags are the ones defined above.
A test that spawns real OS processes against the fake provider network is tagged MOCK-VERIFIED, because the provider side is faked.
Test names are quoted exactly as they appear in the test files; a name with `%s` is a parameterized test, and the cases are named beside it.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M2.

M2 renamed three M1 tests when `video.generate` joined the contract, and the M1 rows above use the current names.
The M1 counts above (70 MCP tools, 83 schema paths) describe `f22563c`; M2 adds seven MCP tools (77 in total) and eight command paths (91 in total).

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| CLI command | `vibe job submit <operation> --params '<json>' [--idempotency-key <key>] [--wait]` | `executeJobSubmit()`, through the runtime |
| CLI command | `vibe job inspect <id>` | `executeJobInspect()`, read-only |
| CLI command | `vibe job list [--state <state>]` | `executeJobList()`, read-only |
| CLI command | `vibe job cancel <id>` | `executeJobCancel()`, through the runtime |
| CLI command | `vibe job retry <id> [--acknowledge-unknown]` | `executeJobRetry()`, through the runtime |
| CLI command | `vibe job events <id> [--after <seq>]` | `executeJobEvents()`, read-only |
| CLI command | `vibe runtime start [--concurrency <n>] [--poll-interval <ms>]` | `startRuntime()` |
| CLI command | `vibe runtime status` | `executeRuntimeStatus()`, read-only |
| MCP tool | `job_submit` and `job_retry` (cost tier `high`), `job_inspect`, `job_list`, `job_cancel`, `job_events`, `runtime_status` (cost tier `free`) | the same executors |

- Every command takes the state directory (`--state-dir`), else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`.
  The MCP tools take none: they always use `VIBEFRAME_RUNTIME_DIR` or the default.
- Every MCP tool except `job_submit` sees only jobs submitted from the agent's workspace.
- `vibe runtime start` has no MCP tool: it is a long-lived foreground process the user starts.
- The executors are in `packages/cli/src/runtime/executors.ts`, the commands in `packages/cli/src/commands/job.ts` and `commands/runtime.ts`, and the tools in `packages/cli/src/tools/manifest/job.ts`.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/`.

#### AC-1: a job outlives the process that submitted it

| Claim | Tag | Evidence |
| --- | --- | --- |
| A job submitted by one CLI process completes after that process exited, and a separate process reads it as `completed` with its receipt and an artifact whose sha256 and byte size match the file. | LOCAL-INTEGRATION-VERIFIED | `runtime/process.test.ts`: "completes after the submitter exits, and a third process reads its receipt, artifact, and events" |
| The MCP tools submit a job and read it back completed with a receipt and artifact references, never media bytes. | UNIT-VERIFIED | `tools/manifest/job.test.ts`: "submits a mock image job and inspects, lists, and reads its events" |

#### AC-2: runtime kill and restart loses no job and does not resubmit

| Claim | Tag | Evidence |
| --- | --- | --- |
| After SIGKILL of a real runtime process and a restart on the same state directory, every job is listed, the job that was `waiting_external` completes by polling its stored external id, the fake provider logged exactly one submit and at least one poll after the restart, and the local job is completed or failed with a recorded reason. | MOCK-VERIFIED | `runtime/process-recovery.network.test.ts`: "loses no job, never resubmits, and completes the waiting video job by polling after the restart" |
| An abandoned runtime (no graceful shutdown, lock left behind) is replaced, every job is still listed, and waiting jobs complete by polling with one submit each and a `recovered` event. | MOCK-VERIFIED | `runtime/recovery.network.test.ts`: "keeps every job and completes the waiting ones by polling, never resubmitting" |
| A local job interrupted in `running` is `failed` with `RUNTIME_INTERRUPTED` and a recorded reason after the restart. | UNIT-VERIFIED | `runtime/engine.test.ts`: "fails a job interrupted in running with RUNTIME_INTERRUPTED after a crash" |

#### AC-3: an unknown submit is not completed, not failed and not retried

| Claim | Tag | Evidence |
| --- | --- | --- |
| A submit the provider accepts but answers with a timeout leaves the job in `unknown_external_state` with the may-have-billed error; further ticks and a restart send no second submit; `job retry` is refused with `RETRY_NEEDS_ACKNOWLEDGEMENT` and accepted only with the acknowledgement. | MOCK-VERIFIED | `runtime/recovery.network.test.ts`: "is unknown_external_state, never resubmitted on its own, and retried only with acknowledgement" |
| A crash after the provider accepted but before the handle was stored is `unknown_external_state` after the restart, and is never queued again. | MOCK-VERIFIED | `runtime/recovery.network.test.ts`: "leaves a submit the provider accepted before its handle was stored in unknown_external_state" |
| The paid submit makes exactly one HTTP attempt under `withSingleAttempt`, where `providerRequest` otherwise retries. | MOCK-VERIFIED | `testing/simulated-video-provider.network.test.ts`: "sends exactly one submit on a thrown network error under withSingleAttempt"; `packages/ai-providers/src/shared/http.test.ts`: "makes exactly one attempt on a network error, where the default retries", "makes one attempt on a retryable status", "applies only inside its callback" |

#### AC-4: idempotency keys

| Claim | Tag | Evidence |
| --- | --- | --- |
| The same key and request returns the same job id with one provider submit; the same key with a different request is refused with `IDEMPOTENCY_CONFLICT`. | MOCK-VERIFIED | `runtime/engine.network.test.ts`: "returns the same job for the same key and request, with one provider submit", "refuses the same key with a different request" |
| Two `vibe job submit --json` processes with the same key print the same job id, and `vibe job list --json` shows one job. | LOCAL-INTEGRATION-VERIFIED | `runtime/process.test.ts`: "returns the same job for the same key and request, and lists one job" |
| The store finds a job by its key and refuses a second job with the same key; equal requests hash equally regardless of key order. | UNIT-VERIFIED | `jobs/store.test.ts`: "finds a job by key and refuses a second job with the same key", "hashes equal requests equally regardless of key order" |
| `job_submit` returns the existing job for a repeated key. | UNIT-VERIFIED | `tools/manifest/job.test.ts`: "returns the existing job for a repeated idempotency key" |

#### AC-5: cancel

| Claim | Tag | Evidence |
| --- | --- | --- |
| A queued job is cancelled. | UNIT-VERIFIED | `runtime/engine.test.ts`: "cancels a queued job" |
| A waiting job on a provider that cancels moves to `cancel_requested`, then to `cancelled` once a poll confirms it. | MOCK-VERIFIED | `runtime/cancel.network.test.ts`: "a cancelling provider: cancel_requested, then cancelled once a poll confirms it" |
| With a provider that has no cancel API (Grok) or refuses the cancel (Runway), the job stays `waiting_external`, the cancel error (`CANCEL_NOT_SUPPORTED` or `CANCEL_REFUSED`) is visible in `job inspect` and as one `cancel_failed` event, and the job still completes when the provider does. | MOCK-VERIFIED | `runtime/cancel.network.test.ts`: "%s (%s): the job is not cancelled and carries the cancel error" (cases `grok` with no cancel API and `runway` with `refuse`) |
| Cancel on a terminal job is refused with `JOB_ALREADY_TERMINAL`. | MOCK-VERIFIED | `runtime/cancel.network.test.ts`: "refuses to cancel a terminal job"; `runtime/engine.test.ts`: "refuses to cancel or retry a completed job" |

#### AC-6: artifact integrity

| Claim | Tag | Evidence |
| --- | --- | --- |
| A truncated download and a download whose bytes do not match the declared digest both fail the job with `ARTIFACT_INTEGRITY_FAILED`, leave no store entry and no output file, send no second submit, and `job retry` collects again from the same external id to `completed`. | MOCK-VERIFIED | `runtime/integrity.network.test.ts`: "a %s download fails the job, stores nothing, and retry re-collects without a submit" (cases `truncated` and `corrupt-digest`) |
| The artifact store refuses bytes shorter than declared or with another digest and leaves no entry and no staged file; an entry whose bytes no longer match its address is detected and replaced. | UNIT-VERIFIED | `jobs/artifact-store.test.ts`: "refuses truncated bytes against declaredBytes and leaves no entry and no staged file", "refuses bytes whose digest is not the declared sha256 and leaves nothing behind", "detects bytes changed on disk", "replaces an existing entry whose bytes no longer match its address" |
| The simulated provider serves fewer bytes than it declares, or a digest the bytes do not match, and every registered video provider returns the same bytes from `fetchVideo` as from `downloadVideo`. | MOCK-VERIFIED | `testing/simulated-video-provider.network.test.ts`: "serves fewer bytes than it declares when truncated", "declares a digest the bytes do not match when corrupt"; `packages/ai-providers/src/video/contract.testkit.ts`: "fetches the same bytes with fetchVideo as with downloadVideo" (run by each provider's contract test) |

#### AC-7: one runtime per state directory

| Claim | Tag | Evidence |
| --- | --- | --- |
| A second `vibe runtime start` on the same state directory exits non-zero with `RUNTIME_ALREADY_RUNNING` naming the first pid, `vibe runtime status` still reports the first runtime, which keeps running jobs, and after SIGKILL of the first a new runtime starts and lists the earlier jobs. | LOCAL-INTEGRATION-VERIFIED | `runtime/process.test.ts`: "refuses a second runtime, and after SIGKILL of the first a new one starts with the earlier job" |
| In process, a second start is refused while the first keeps serving with its nonce in the lock. | UNIT-VERIFIED | `runtime/transport.test.ts`: "refuses a second runtime on the same state directory while the first keeps serving" |
| The lock is owner-only, refuses a second holder while the first answers its nonce, and is taken over when its pid is dead, when the pid belongs to a process started after the lock was written (pid reuse, read with `ps`), when it names this process and no runtime here holds it, or when it is unparsable after the starting window. | UNIT-VERIFIED | `jobs/lock.test.ts`: "creates an owner-only lock holding pid, nonce and start time", "refuses a second acquire while the holder answers its nonce, and leaves the lock intact", "takes over a lock whose pid is dead", "takes over a lock whose live pid does not echo the nonce (pid reuse)", "takes over a live pid that started after the lock was written (pid reuse), read with ps", "takes over an unparsable lock after the starting window", "takes over a lock left by a runtime in this process that is gone" |
| A live original holder is never taken over because it is silent: one that stops answering, one that has not published an endpoint, one whose endpoint answers another nonce, and one whose start time cannot be read are all refused with `responding: false`, and a holder that answers again within the window (a blocked event loop that recovers) is refused as running. | UNIT-VERIFIED | `jobs/lock.test.ts`: "never takes over a live original holder that stops answering (busy or hung), and leaves its lock alone", "never takes over a live original holder that has not published an endpoint yet", "does not treat an answer with another nonce as proof the live holder is gone", "refuses when the holder's start time cannot be read and it does not answer", "accepts a holder that answers again within the window (a blocked event loop that recovers)" |

#### AC-8: the state machine rejects invalid transitions

| Claim | Tag | Evidence |
| --- | --- | --- |
| The test enumerates every pair of states with every reason and accepts exactly the table's edges, nothing leaves `completed`, `failed` and `cancelled` are left only through `retry`, and `unknown_external_state` reaches `completed` never and `failed` only with `reconcile`. | UNIT-VERIFIED | `jobs/states.test.ts`: "accepts exactly the table's pairs, honouring the gating reason", "lets nothing out of completed", "leaves failed and cancelled only through an explicit retry", "never settles an unknown external state without reconcile or an acknowledged retry" |
| An invalid transition throws and leaves the stored job byte-for-byte unchanged, including `completed` or `failed` from `unknown_external_state` without `reconcile`. | UNIT-VERIFIED | `jobs/store.test.ts`: "throws on an invalid transition and leaves the stored job byte-for-byte unchanged", "refuses completed or failed from unknown_external_state without reconcile" |
| Each accepted transition appends one history entry and one event whose sequence number is greater than the previous one. | UNIT-VERIFIED | `jobs/store.test.ts`: "adds one history entry and one event with a strictly greater seq per accepted transition" |

#### AC-9: commands and MCP tools

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe schema --list` lists `job.submit`, `job.inspect`, `job.list`, `job.cancel`, `job.retry`, `job.events`, `runtime.start` and `runtime.status` on the agent surface, `job.submit` as `high` and the rest as `free`, beside every baseline path. | LOCAL-INTEGRATION-VERIFIED | `commands/cli-compat.test.ts`: "lists the job and runtime commands on the agent surface, job submit as high and the rest free" |
| The MCP server exposes 77 tools, and every job and runtime subcommand maps to a manifest tool (`runtime start` is CLI-only). | UNIT-VERIFIED | `packages/mcp-server/src/index.test.ts`: "should have 77 tools total"; `packages/mcp-server/src/tools/cli-sync.test.ts`: "every CLI subcommand has a CLI_TO_MANIFEST entry (mapped or null)", "every mapped manifest tool name in CLI_TO_MANIFEST exists in the manifest", "every manifest entry shows up in mcp-server's tools array" |
| The tools call the same executors as the commands and answer with and without a runtime. | UNIT-VERIFIED | `tools/manifest/job.test.ts`: "submits a mock image job and inspects, lists, and reads its events", "job_submit fails with RUNTIME_NOT_RUNNING; reads and runtime_status still answer" |
| The commands print JSON envelopes and structured errors from the built CLI. | LOCAL-INTEGRATION-VERIFIED | `commands/job.test.ts`: "exits non-zero with RUNTIME_NOT_RUNNING and the command that starts one", "refuses --params that is not JSON, or not an object, before contacting a runtime", "reports not running with the start hint and zero counts" |

#### AC-10: the event log

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe job events <id> --json` returns events with strictly increasing sequence numbers whose states equal the job's history from submit to `completed`, and `--after <seq>` returns only the later events. | LOCAL-INTEGRATION-VERIFIED | `runtime/process.test.ts`: "completes after the submitter exits, and a third process reads its receipt, artifact, and events" |
| Sequence numbers are store-wide across jobs, and a read after a given sequence number returns only later events. | UNIT-VERIFIED | `jobs/store.test.ts`: "numbers events across jobs and reads only those after a given seq" |

#### AC-11: bounded concurrency

| Claim | Tag | Evidence |
| --- | --- | --- |
| With a limit of 2 and five jobs, the observed maximum of jobs in an active state is exactly 2, three wait queued, and all five complete. | UNIT-VERIFIED | `runtime/engine.test.ts`: "never runs more than the concurrency limit at once, and finishes every job" |
| `unknown_external_state` and `queued` hold no slot, and terminal states are never active. | UNIT-VERIFIED | `jobs/states.test.ts`: "separates terminal and slot-holding states" |

#### AC-12: legacy job records keep working

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe status job <id> --no-refresh --json` reads a `schemaVersion` `"1"` record in `.vibeframe/jobs` with no runtime running and returns `kind: "job"` with the record. | LOCAL-INTEGRATION-VERIFIED | `runtime/process.test.ts`: "vibe status job reads a schemaVersion 1 record with no runtime" |
| Legacy records are written and read in the pre-M2 `JobRecord` shape; this test file, `status-jobs.ts` and `takes/settle.ts` are unchanged since `bf7ec34`. | UNIT-VERIFIED | `commands/_shared/status-jobs.test.ts`: "writes and reads local job records" |
| A refresh that sees a provider job finish still settles its submitted take once, and a rebuild lands a finished clip and settles its take; both test files are unchanged since `bf7ec34`. | MOCK-VERIFIED | `takes/settle.network.test.ts`: "fills in the take once: status, output, the reported charge, settledAt"; `takes/build-jobs.network.test.ts`: "lands the clip and settles its take once the job has finished" |
| A durable job writes no legacy record. | UNIT-VERIFIED | `grep -n "status-jobs" packages/cli/src/runtime/*.ts packages/cli/src/jobs/*.ts` matches nothing: the engine never imports the legacy record writers |

#### AC-13: an asynchronous operation runs end to end as a durable job

| Claim | Tag | Evidence |
| --- | --- | --- |
| `video.generate` runs `queued`, `submitting`, `waiting_external`, `collecting`, `completed` against the fake provider network with one submit, the artifact stored and delivered under the hash of the served bytes, a schema-valid receipt, and one take recorded as `submitted` at submit and settled once as `completed`. | MOCK-VERIFIED | `runtime/engine.network.test.ts`: "runs submit, wait, poll, verified collect, receipt, and settles its one take" |
| Without an `output`, the artifact stays in the store. | MOCK-VERIFIED | `runtime/engine.network.test.ts`: "keeps the artifact in the store when no output was asked for" |
| `vibe capability list --json` lists `video.generate` with `executionMode: "async"`. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "lists the five operations as JSON without keys, video.generate as async" |
| The descriptor lists the catalog's video providers and models, and the plan submits without waiting on the catalog model with the take context. | UNIT-VERIFIED | `execution/execute.test.ts`: "lists video.generate as async, paid, and remote, with the catalog's video providers and models", "prepares a plan that submits without waiting, on the catalog model, with the take context" |

#### AC-14: M1 keeps working without a runtime

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe operation execute` and `vibe capability list` run from the built CLI with no runtime and an empty config home, as in M1. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts` (every test; none starts a runtime) and the M1 rows above |
| `prepareOperation` refuses every M1 refusal exactly as `executeOperation` does. | UNIT-VERIFIED | `execution/execute.test.ts`: "refuses %s %j exactly as executeOperation does" (one case per refused request), "refuses an unsupported contract version and non-object params", "returns a sync run for a sync operation without running it" |
| `video.generate` is refused by `operation execute` with a hint to submit a job, and writes nothing. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "refuses video.generate, which runs only as a job, and writes nothing"; `execution/execute.test.ts`: "is refused by executeOperation with a hint to submit a job, and writes nothing" |
| Every capability descriptor, sync and async, validates against the schema. | UNIT-VERIFIED | `execution/schemas.test.ts`: "validate every capability descriptor, sync and async" |

#### AC-15: the ADR and this ledger

| Claim | Tag | Evidence |
| --- | --- | --- |
| ADR 0003 records the store decision and its alternatives, locking, migration, the transition table, recovery and reconciliation, the artifact store, the transport and its access restriction, the legacy bridge and the host-off boundary; this section maps each done-when item to tests; the documents use one sentence per line and no em dash. | UNVERIFIED | No test covers documents; the planner's docs check (`test -f docs/adr/0003-durable-jobs-and-local-runtime.md` and a grep for the em dash) is the tester's to run |

#### AC-16: the store holds metadata only and migrates on open

| Claim | Tag | Evidence |
| --- | --- | --- |
| The store refuses binary values; artifacts are recorded as hash, bytes, MIME type and path references. | UNIT-VERIFIED | `jobs/store.test.ts`: "refuses binary values" |
| A journal written at an older schema version is migrated to the current one on a writable open (a read-only open migrates in memory only), a missing or empty journal is initialised at the current version, and a newer one is refused. | UNIT-VERIFIED | `jobs/store.test.ts`: "migrates a journal written at an older schema version on open", "initialises a missing or empty journal at the current version", "refuses a journal newer than this build" |
| A torn or checksum-failing last line is dropped and truncated away, and a damaged earlier line is refused. | UNIT-VERIFIED | `jobs/store.test.ts`: "drops a truncated last line and truncates it away when writable", "drops a complete last line whose crc does not match", "refuses a damaged line that is not the last" |

#### AC-17: project-wide checks

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check` and `pnpm agent-sync:check` exit 0. | UNVERIFIED | No test covers them; they are the tester's gate checks, and this ledger records no result from them |

#### AC-18: reads without a runtime

| Claim | Tag | Evidence |
| --- | --- | --- |
| After a runtime ran a job and stopped, `job inspect` and `job list` return the stored job with `runtimeRunning: false`, while a submit is `RUNTIME_NOT_RUNNING` with the start command. | UNIT-VERIFIED | `runtime/transport.test.ts`: "reports RUNTIME_NOT_RUNNING with the start command when nothing is listening, and reads still answer" |
| From the built CLI with no runtime, `job list` answers on an absent or empty state directory and creates nothing, and `job inspect` and `job events` on an unknown id are `JOB_NOT_FOUND`. | LOCAL-INTEGRATION-VERIFIED | `commands/job.test.ts`: "lists no jobs on an absent state directory and creates nothing", "lists no jobs on an empty state directory", "answers inspect and events for an unknown job with JOB_NOT_FOUND" |
| A read of a job that is not terminal, with no runtime running, carries a note that nothing advances it and the command that starts the runtime. | UNVERIFIED | Built in `notRunningNote` in `runtime/executors.ts`; no test reads a non-terminal job with the runtime stopped |

### Other claims in ADR 0003

| Claim | Tag | Evidence |
| --- | --- | --- |
| The listener binds 127.0.0.1 only and publishes its port and a 64-hex-character token in the lock. | UNIT-VERIFIED | `runtime/transport.test.ts`: "listens on 127.0.0.1 only and publishes its port and token in the lock" |
| A wrong token, a malformed line, an unknown method and an oversized line are refused without touching the store. | UNIT-VERIFIED | `runtime/transport.test.ts`: "refuses a wrong token, a malformed line, and an oversized line without touching the store" |
| The lock file stays 0600 when the endpoint is published, and the state directory is created 0700. | UNIT-VERIFIED | `jobs/lock.test.ts`: "publishes the endpoint atomically, keeping the file owner-only"; `jobs/paths.test.ts`: "creates nothing on resolve, and an owner-only directory on ensure" |
| The state directory resolves from the flag, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`. | UNIT-VERIFIED | `jobs/paths.test.ts`: "prefers the flag over the env and the default", "prefers VIBEFRAME_RUNTIME_DIR over the default", "defaults to <config home>/runtime" |
| The runtime resolves provider keys in its own process: the submitting CLI process has no provider key, and the runtime, which has one in its launch environment, submits the job. | MOCK-VERIFIED | `runtime/process-recovery.network.test.ts`: "loses no job, never resubmits, and completes the waiting video job by polling after the restart" (the CLI runs with an environment holding no key; `testing/runtime-fixture.ts` sets the Runway key in the runtime's environment) |
| Staged files a crash left behind are removed on start, and stored entries are kept. | UNIT-VERIFIED | `jobs/artifact-store.test.ts`: "removes staged files a crash left behind and keeps stored entries" |
| A read-only view sees committed jobs while a writer holds the journal open. | UNIT-VERIFIED | `jobs/store.test.ts`: "sees committed jobs while a writer holds the journal open" |
| A refused request creates no job. | UNIT-VERIFIED | `runtime/engine.test.ts`: "creates no job for a refused request" |
| A failed job is re-queued by `job retry` with `attempts` plus one and its history kept. | UNIT-VERIFIED | `runtime/engine.test.ts`: "re-queues a failed job with attempts + 1 and keeps its history" |
| An unknown submit's `reconcile` edges are taken by a reconcile probe. | UNVERIFIED | No M2 code takes them; the table allows them and `jobs/states.test.ts` checks the gate only |

### Security fixes after the M2 gate

These were found by commit security review after the M2 judge passed, reproduced, and fixed with tests that fail on the code before the fix.

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every provider call for a job (submit, poll, download) uses the key of the job's workspace (its `.env`), not the one around the runtime's working directory, and the key is in no job record; a workspace with no key is refused before any request. | MOCK-VERIFIED | `runtime/engine.scope.network.test.ts`: "submits, polls and downloads with the key of the job's workspace", "refuses a job from a workspace with no key, before any request" |
| A real-provider image.generate uses the request workspace's key. | MOCK-VERIFIED | `execution/execute.write.network.test.ts`: "uses the key of the request's workspace, not the one around the process's working directory" |
| A real-provider image.generate converts formats in a private temporary directory and never follows a symlink planted at `<output>.source.jpg`; it never replaces a file that appears at the output meanwhile; for an agent, a directory swapped for an outside symlink meanwhile receives nothing. | MOCK-VERIFIED | `execution/execute.write.network.test.ts`: "converts in a private directory and never follows a planted <output>.source.jpg symlink", "does not replace a file that appears at the output while the provider works", "for an agent, writes nothing outside when the output's directory becomes a symlink while the provider works" |
| An agent's video output is checked again at delivery: a directory swapped for an outside symlink after submit receives nothing, the job fails with `OUTPUT_DELIVERY_FAILED`, and the verified artifact stays in the store. | MOCK-VERIFIED | `runtime/engine.scope.network.test.ts`: "checks an agent's output again at delivery: a directory swapped for an outside symlink receives nothing" |
| A take recorded at submit but not linked when the runtime stopped is linked on recovery and settled once when the job completes. | MOCK-VERIFIED | `runtime/engine.scope.network.test.ts`: "finds the submitted take by its provider job, links it, and settles it once when the job completes" |
| A confined write goes through the symlink-free real path that was checked, and a symlink swapped into that path during the write is caught afterwards with the written file removed. | UNIT-VERIFIED | `utils/path-confine.test.ts`: "returns the path through the real parent directory", "removes the bytes and throws when the directory became a symlink to outside during the write" |
| A directory swapped for a symlink and swapped back between the check and the write is not caught (Node has no `openat`); the bounds are a guard against agent mistakes, not a sandbox. | UNVERIFIED | Known limit, recorded in ADR 0003 |
| A stop before the take was written leaves a `take_missing` event and the cost on the job only. | UNVERIFIED | Built in `linkTakes` in `runtime/engine.ts`; no test stops the runtime inside `executeVideoGenerate` |
| A state directory that is a symlink, writable by other users, or owned by another user is refused before a lock or journal in it is read; the runtime tightens its own loose directory to 0700. | UNIT-VERIFIED | `jobs/paths.test.ts`: the "a state directory is trusted only when it is this user's own" block |
| A download stops at the first chunk past the declared size, or past the cap when none was declared, without reading the rest; stored entries are owner-only. | UNIT-VERIFIED | `jobs/artifact-store.test.ts`: the "bounded downloads" block |
| The MCP job tools ignore a `stateDir` argument, show, cancel and retry only jobs from the agent's workspace, and `job_retry` has the cost tier of `job_submit`. | UNIT-VERIFIED | `tools/manifest/job.test.ts`: the "job tools stay inside the agent's workspace" block |

### Keyless command sequence

This sequence needs no provider key and no network, and it can run in any scratch directory.
`<repo>` is the repository root and `<scratch>` an empty directory; the state directory is placed inside it, so nothing is written to `~/.vibeframe`.

```sh
mkdir -p <scratch>/work <scratch>/config
cd <scratch>/work
export VIBEFRAME_CONFIG_HOME=<scratch>/config VIBE_NO_DOTENV=1 VIBEFRAME_RUNTIME_DIR=<scratch>/state
VIBE="node <repo>/packages/cli/dist/index.js"

$VIBE runtime start --poll-interval 200 --json > runtime.out &
RUNTIME_PID=$!
until [ -s runtime.out ]; do sleep 0.2; done   # the ready line
$VIBE job submit image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"gen.png"}' --idempotency-key boat-1 --json > submit1.json
$VIBE job submit image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"gen.png"}' --idempotency-key boat-1 --json > submit2.json
$VIBE job list --json
$VIBE job inspect <job id from submit1.json> --json
shasum -a 256 gen.png
$VIBE job events <job id> --json
$VIBE job events <job id> --after <a seq from the previous output> --json
$VIBE runtime start --json            # a second runtime: refused, non-zero exit
$VIBE runtime status --json
kill -9 $RUNTIME_PID
$VIBE job inspect <job id> --json     # still answers with no runtime
$VIBE runtime start --json            # takes over the stale lock
```

Both submits print the same job id, the job reaches `completed`, its artifact hash equals the `shasum -a 256` of `gen.png`, and the second `runtime start` fails with `RUNTIME_ALREADY_RUNNING` while the first runs.

### Not built in M2

These are out of scope for M2 and are not claimed anywhere above:

- budgets, cost reservations, approval states or execution policies;
- workflows or multi-step jobs, and moving `vibe run` onto jobs;
- an HTTP API, event subscriptions, remote clients or an SDK;
- a remote or hosted runtime, or scheduling beyond a fixed concurrency limit;
- automatic retries, backoff or provider rate limiting for jobs;
- moving `vibe generate video`, `generate music`, `vibe build` or `vibe render` onto durable jobs;
- artifact retention, garbage collection or cleanup commands, and journal compaction;
- installing the runtime as a launchd or systemd service, and a `vibe runtime stop` command.

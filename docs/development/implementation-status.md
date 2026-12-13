---
type: Reference
title: "Implementation Status: Execution Contract (M1), Durable Jobs (M2), Policies And Budgets (M3), Workflows (M4), The Execution API (M5), Integration Readiness (M6), Routing (M7) And Outcome Contracts (M8)"
description: "What the M1 execution contract slice, the M2 durable jobs and local runtime, the M3 execution policies and budget accounting, the M4 declarative media workflows, the M5 HTTP execution API and SDK, the M6 caller context, runtime identity and remote operation, the M7 routing, placement and local resources, and the M8 outcome contracts and bounded improvement loop actually do, how each claim was verified, and where the specification milestones stand."
tags: [execution-contract, jobs, runtime, policy, budget, workflows, api, sdk, integration, remote, routing, placement, outcome, status, verification]
---

# Implementation Status: Execution Contract (M1), Durable Jobs (M2), Policies And Budgets (M3), Workflows (M4), The Execution API (M5), Integration Readiness (M6), Routing (M7) And Outcome Contracts (M8)

This ledger records what the M1 slice of the execution contract does and how each claim was verified, and, in [its M2 section](#m2-durable-jobs-and-the-local-runtime), the same for durable jobs and the local runtime, in [its M3 section](#m3-execution-policies-and-budget-accounting), the same for execution policies and budget accounting, in [its M4 section](#m4-declarative-media-workflows), the same for declarative media workflows, in [its M5 section](#m5-the-http-execution-api-and-sdk), the same for the HTTP execution API and the SDK, in [its M6 section](#m6-caller-context-runtime-identity-and-remote-operation), the same for caller context, runtime identity and remote operation, in [its M7 section](#m7-routing-placement-and-local-resources), the same for routing, placement and local resources, and in [its M8 section](#m8-outcome-contracts-and-bounded-improvement), the same for outcome contracts and the bounded improvement loop.
[The continuation section](#continuation-the-specification-milestones-and-where-to-start-next) gives the state of every specification milestone and where the next run should begin.
The M1 sections were written on 2026-12-12 against commit `f22563c` (`feat: capability list and operation execute commands and MCP tools`) on Node v22.23.3, pnpm 9.15.4 and FFmpeg 8.1 on macOS.
The design and its reasons are in [ADR 0002](../adr/0002-execution-contract.md); the plan it belongs to is [the migration plan](migration-plan.md).

## Verification tags

Every claim below carries exactly one tag:

- **UNIT-VERIFIED**: pure logic, covered by in-process tests with no external tool and no faked network.
- **MOCK-VERIFIED**: covered by tests that run the real code path against the fake provider network (`packages/cli/src/testing/fake-provider-network.ts`), which replaces `fetch` and answers like the provider; no real host is contacted.
- **LOCAL-INTEGRATION-VERIFIED**: covered by tests or runs that execute real local tools (FFmpeg, ffprobe) or the built CLI process on this machine.
- **REMOTE-HOST-VERIFIED**: checked by hand in a recorded run with the runtime on a second machine reached over a real network; the test suite does not repeat it.
- **LIVE-VERIFIED**: checked by hand in a recorded run against a live, paid provider; the test suite does not repeat it. See [the live acceptance run](#live-acceptance-run-2026-12-14).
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
| The listing describes `image.generate`, `media.resize`, `media.thumbnail` and `media.inspect` with media types, a parameter schema, execution mode, cost and location. | UNIT-VERIFIED | `execute.test.ts`: "describes the six operations with parameters, cost, mode, and location" |
| The `image.generate` providers, models, aliases and defaults equal what the catalog returns through `listModels()` and `defaultModel()`, plus the mock. | UNIT-VERIFIED | `execute.test.ts`: "lists exactly the catalog's image providers and models, plus the mock" |
| The new non-test source contains no catalog model id literal. | UNIT-VERIFIED | `grep -rnE 'gpt-image\|nano-banana\|grok-imagine'` over the new source files, excluding tests, matched nothing (exit 1) |
| `vibe capability list --json` runs with no keys, no `.env` and an empty config home. | LOCAL-INTEGRATION-VERIFIED | `operation.test.ts`: "lists the six operations as JSON without keys, video.generate as async"; the keyless run below |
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
The design and its reasons are in [ADR 0003](../adr/0003-durable-jobs-and-local-runtime.md); the M2 slice of [the migration plan](migration-plan.md) says what moved and what stayed.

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
| `vibe capability list --json` lists `video.generate` with `executionMode: "async"`. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "lists the six operations as JSON without keys, video.generate as async" |
| The descriptor lists the catalog's video providers and models, and the plan submits without waiting on the catalog model with the take context. | UNIT-VERIFIED | `execution/execute.test.ts`: "lists video.generate as async, paid, and remote, with the catalog's video providers and models, plus the mock", "prepares a plan that submits without waiting, on the catalog model, with the take context" |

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

## M3: Execution policies and budget accounting

This section maps every M3 done-when item (AC-1 to AC-13, and the project-level items after them) to the tests that cover it.
It was written on 2026-12-12 against commit `9f68cbc` (`feat: expose validate, estimate, approval, policy and budget on the CLI and MCP`).
The design and its reasons are in [ADR 0004](../adr/0004-policies-and-budget-accounting.md); the M3 slice of [the migration plan](migration-plan.md) says what moved and what stayed.

The tags are the ones defined above.
Test names are quoted exactly as they appear in the test files, so each one can be found with `grep` in the file named beside it; a name with `%s` is a parameterized test.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M3: every remote case runs against the fake provider network, the mock provider, or local FFmpeg.

### What the policy does not gate in M3

The execution policy and the shared budget apply to `vibe operation execute`, `vibe operation validate|estimate`, durable jobs (`vibe job submit`, `job retry`, `job approve`), their MCP tools, and direct calls to `executeOperation()` and the job engine.
`vibe generate *`, `vibe edit *`, `vibe build`, `vibe run`, `vibe take extend|edit` and `vibe remix` are not gated by the policy in M3 and reserve nothing against the shared budget.
They keep their own `--max-cost` ceiling and their behavior from before M3.

A budget stops the next job from being accepted; it does not stop an overrun already in flight, and there is no unconditional hard cap on spend.
ADR 0004 lists what can take settled spend past the limit.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| CLI command | `vibe operation validate <operation> --params '<json>'` | `validateOperation()` |
| CLI command | `vibe operation estimate <operation> --params '<json>'` | `estimateOperation()` |
| CLI command | `vibe job approve <id>` | `executeJobApprove()`, through the runtime |
| CLI command | `vibe job reject <id> [--reason <text>]` | `executeJobReject()`, through the runtime |
| CLI command | `vibe policy show` | `executePolicyShow()`, read-only |
| CLI command | `vibe policy set [--file <json>] [rule flags]` | `executePolicySet()`, CLI only |
| CLI command | `vibe budget show` | `executeBudgetShow()`, read-only |
| MCP tool | `operation_validate`, `operation_estimate` (cost tier `free`) | `validateOperation()`, `estimateOperation()` |
| MCP tool | `job_reject` (cost tier `free`); there is no MCP approve, only the user approves at the CLI | the same executor |
| MCP tool | `policy_show`, `budget_show` (cost tier `free`, read-only) | the same executors |

- `vibe policy set` has no MCP tool: no MCP tool can set or loosen the policy or the spend limit.
- The policy is set once per runtime state directory with `vibe policy set` (rule flags such as `--max-spend 10.00 --approval-threshold 1.00`, or `--file <json>`), and read back with `vibe policy show` and `vibe budget show`.
  The state directory resolves as in M2: `--state-dir`, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`.
- The policy code is in `packages/cli/src/policy/`, the estimate in `packages/cli/src/execution/estimate.ts`, the enforcement in `prepareOperation()` in `packages/cli/src/execution/execute.ts`, the ledger in `packages/cli/src/jobs/store.ts`, and reservation, approval and settlement in `packages/cli/src/runtime/engine.ts`.
- The commands are in `packages/cli/src/commands/operation.ts`, `commands/job.ts`, `commands/policy.ts` and `commands/budget.ts`, the executors in `packages/cli/src/runtime/executors.ts`, and the tools in `packages/cli/src/tools/manifest/operation.ts`, `manifest/job.ts` and `manifest/policy.ts`.
- M3 adds six MCP tools (83 in total) and seven command paths.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/`.

#### AC-1: concurrent jobs cannot overspend a shared budget

| Claim | Tag | Evidence |
| --- | --- | --- |
| Eight paid Grok jobs submitted at once with `Promise.all` under a limit that fits three and a half estimates: exactly three are accepted and dispatched (`sim.counts.grok.submits` equals three), the other five are refused with `BUDGET_EXCEEDED` and the estimate, remaining and limit as decimal strings, reserved plus settled never exceeds the limit at any observed point, and settled spend keeps refusing a later job. | MOCK-VERIFIED | `runtime/budget.network.test.ts`: "dispatches exactly the jobs whose reservations fit, refuses the rest with BUDGET_EXCEEDED, and never holds more than the limit" |
| A refused submit writes no job and no budget op. | MOCK-VERIFIED | `runtime/budget.network.test.ts`: "writes nothing for a refused submit" |
| The store checks the fit before it writes, and a journal cut at any line never holds a reservation without its job nor settled spend without its reservation. | UNIT-VERIFIED | `jobs/budget.test.ts`: "admits exactly ten reservations of 0.10 under a budget of 1.00 and refuses the eleventh", "never leaves a reservation without its job nor settled spend without a reservation, whatever line the journal ends on" |

Run alone with `pnpm -F @vibeframe/cli exec vitest run src/runtime/budget.network.test.ts`.

#### AC-2: disallowed provider, model and operation, the same refusal on every surface

| Claim | Tag | Evidence |
| --- | --- | --- |
| With no API key set, a disallowed provider, model and operation are each refused with `POLICY_DENIED` and the same `data.rule` (`allowed_providers`, `allowed_models`, `allowed_operations`) by `executeOperation`, the engine's `submit`, the `vibe job submit` executor `executeJobSubmit`, and the MCP tools `operation_execute`, `job_submit` and `operation_validate`; the fake network receives no request, no file is written and no job is created. | MOCK-VERIFIED | `commands/policy-parity.network.test.ts`: "refuses a disallowed provider with rule allowed_providers everywhere, with no key and no request", "refuses a disallowed model with rule allowed_models everywhere, with no key and no request", "refuses a disallowed operation with rule allowed_operations everywhere, with no key and no request" |
| The direct path and `validateOperation` give the identical code and rule, with no request and no file. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses a disallowed provider with POLICY_DENIED rule allowed_providers", "refuses a disallowed model with POLICY_DENIED rule allowed_models", "refuses a disallowed operation with POLICY_DENIED rule allowed_operations" |
| The built CLI's `operation validate` and `operation execute` exit 1 with the same `POLICY_DENIED` envelope and rule, and the MCP `operation_validate` and `operation_execute` return the same error text. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "returns the policy refusal execute returns, and estimate reports it without enforcing it"; `tools/manifest/operation.test.ts`: "validate returns the refusal operation_execute returns under the policy; estimate reports it" |
| The decision function refuses each allow list with its rule and carries the request in the denial data. | UNIT-VERIFIED | `policy/policy.test.ts`: "refuses an operation outside allowedOperations with rule allowed_operations", "refuses a provider outside allowedProviders with rule allowed_providers, including the mock", "refuses a model outside allowedModels with rule allowed_models", "carries the request in the denial data" |
| No command module or manifest tool evaluates or loads the policy. | UNIT-VERIFIED | `grep -rlE 'evaluatePolicy\|loadPolicy\(' packages/cli/src/commands/operation.ts packages/cli/src/commands/job.ts packages/cli/src/tools/manifest` matches nothing (the planner's `enforcement-not-in-surface-layers` check) |

#### AC-3: a local-only policy

| Claim | Tag | Evidence |
| --- | --- | --- |
| Remote `image.generate` and remote `video.generate` (on the job path and in validate) are refused with `POLICY_DENIED` rule `local_only` and no provider request. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses remote image.generate under a local-only policy with rule local_only", "refuses remote video.generate under a local-only policy with rule local_only, on the job path and in validate" |
| Under the same local-only policy, the mock provider, `media.resize`, `media.thumbnail` and `media.inspect` complete with real FFmpeg, and each receipt carries the decision, no reservation and an exact zero cost, and validates against the receipt schema; a remote provider in the same state directory is refused. | LOCAL-INTEGRATION-VERIFIED | `execution/execute.policy.ffmpeg.test.ts`: "runs the mock provider, media.resize, media.thumbnail and media.inspect to receipts with accounting", "refuses a remote provider in the same state directory" (skipped where FFmpeg is absent) |
| The decision function refuses remote work under `localOnly` and allows local work and the mock. | UNIT-VERIFIED | `policy/policy.test.ts`: "refuses remote work under localOnly with rule local_only and allows local work and the mock" |

#### AC-4: approval

| Claim | Tag | Evidence |
| --- | --- | --- |
| A job over the approval threshold waits in `waiting_approval` with its reservation shown in the budget and no provider request; after `approve` it is submitted once and completes, and its receipt records who approved it. | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "holds an over-threshold job in waiting_approval with its reservation and nothing sent, then approve dispatches it once and it completes" |
| `reject` ends the job `cancelled` with a structured `JOB_REJECTED` reason, sends nothing, releases the reservation and leaves settled spend unchanged; `cancel` withdraws a waiting job and releases its reservation. | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "reject ends the job cancelled with a structured reason, sends nothing, releases the reservation and leaves settled spend unchanged", "withdraws a waiting job on cancel and releases its reservation" |
| `approve` and `reject` of a job that is not waiting for approval are refused with `JOB_NOT_WAITING_APPROVAL`, and an MCP caller reaches only jobs from its workspace. | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "refuses approve and reject of a job that is not waiting for approval with JOB_NOT_WAITING_APPROVAL", "keeps an MCP caller to its own workspace" |
| `job_reject` through the MCP dispatcher rejects a waiting job from the agent's workspace and does not reach one from another workspace; a job an agent submits over the threshold waits for the user, with no MCP approve tool. | MOCK-VERIFIED | `tools/manifest/policy.network.test.ts`: "do not reach a waiting job submitted from another workspace", "leave a waiting job submitted over MCP to the user to approve: no approve tool, nothing sent", "reject a waiting job from this workspace: cancelled with the reason, nothing sent, reservation released", "has no approve tool, only job_reject, which is free" |
| The runtime transport answers `approve` and `reject`, checks their parameters, and refuses a missing job and one that does not wait. | UNIT-VERIFIED | `runtime/transport.test.ts`: "answers approve and reject: parameter checks, a missing job, and a job that does not wait for approval" |
| `waiting_approval` is in `JOB_STATES` and `TRANSITIONS`: it leaves for `queued` only with `approved`, or ends `cancelled` or `failed`, and a retry enters it only with the retry's gating reason. | UNIT-VERIFIED | `jobs/states.test.ts`: "leaves waiting_approval for queued only when approved, or ends it", "lets a retry wait for approval only with the retry's own gating reason", "accepts exactly the table's pairs, honouring the gating reason" |
| The store creates a job in `waiting_approval` with its reservation, and releases it on reject. | UNIT-VERIFIED | `jobs/store.test.ts`: "creates a job waiting for approval and moves it only by approval, rejection or failure"; `jobs/budget.test.ts`: "holds a waiting_approval job's reservation and releases it on reject" |
| `job approve` is CLI-only and `job reject` maps to `job_reject`. | UNIT-VERIFIED | `packages/mcp-server/src/tools/cli-sync.test.ts`: "every CLI subcommand has a CLI_TO_MANIFEST entry (mapped or null)", "every mapped manifest tool name in CLI_TO_MANIFEST exists in the manifest" |

#### AC-5: unknown cost

| Claim | Tag | Evidence |
| --- | --- | --- |
| A request the catalog cannot price is estimated as `unknown` with no amount, from `estimateFor` and from `estimateOperation`. | UNIT-VERIFIED | `execution/estimate.test.ts`: "is unknown, with no amount, when the catalog has no price", "reports an unpriced request as unknown with no amount" |
| A policy that forbids unknown cost refuses it with `POLICY_DENIED` rule `unknown_cost` and no provider request, while estimate reports it as unknown. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses an unpriced request with POLICY_DENIED rule unknown_cost, and estimate reports it as unknown"; `runtime/settlement.network.test.ts`: "is refused with POLICY_DENIED rule unknown_cost before any provider request when the policy forbids it" |
| An unpriced job that runs is `unknown` on the job and in its receipt, with no amount and no reservation. | MOCK-VERIFIED | `runtime/settlement.network.test.ts`: "is estimated as unknown on the job and in its receipt, with no amount and no reservation" |
| Unknown cost is denied by default under a spend limit, allowed by default without one, and an estimate without a readable amount counts as unknown. | UNIT-VERIFIED | `policy/policy.test.ts`: "denies unknown cost by default under a spend limit, with rule unknown_cost", "allows unknown cost by default without a spend limit", "follows an explicit unknownCost setting", "treats an estimate without an amount, or with an unreadable one, as unknown" |
| The estimate code has no tier fallback. | UNIT-VERIFIED | `grep -qE 'lookupCostEstimateUpperBound\|COST_ESTIMATES\|estimateImageCostUsd' packages/cli/src/execution/estimate.ts` matches nothing (the planner's `estimate-has-no-tier-fallback` check) |

#### AC-6: no floating-point drift

| Claim | Tag | Evidence |
| --- | --- | --- |
| `0.1 + 0.2` is exactly `0.3`, a thousand additions of `0.001` are exactly `1.000`, and subtracting what was added returns to exactly zero. | UNIT-VERIFIED | `policy/money.test.ts`: "0.1 + 0.2 equals exactly 0.3", "1000 additions of 0.001 equal exactly 1.000", "subtracting what was added returns to exactly zero" |
| The float boundary reads a number through its shortest decimal form and rounds half-up at the sixth decimal; malformed decimal strings and non-finite or negative numbers are refused. | UNIT-VERIFIED | `policy/money.test.ts`: "reads a number through its shortest decimal form", "rounds half-up at the sixth decimal", "refuses %s", "names the reason for a negative amount and for too many decimals" |
| A budget of `1.00` admits exactly ten reservations of `0.10` and refuses the eleventh; many small reservations sum exactly; release and settle return the ledger to exact values. | UNIT-VERIFIED | `jobs/budget.test.ts`: "admits exactly ten reservations of 0.10 under a budget of 1.00 and refuses the eleventh", "sums many small reservations exactly", "returns the ledger to exact values on release and settle" |
| The money module uses `bigint` and neither `parseFloat` nor `toFixed`. | UNIT-VERIFIED | The planner's `money-uses-no-float-math` check over `packages/cli/src/policy/money.ts` |

#### AC-7: validate and estimate

| Claim | Tag | Evidence |
| --- | --- | --- |
| Estimate is exactly zero for every local operation and the mock provider, and a catalog-derived decimal string for a priced image or video request. | UNIT-VERIFIED | `execution/estimate.test.ts`: "is exactly zero for every local operation", "is exactly zero for the mock provider", "is the catalog price, as a decimal string, for a priced image request", "is the catalog-priced usage, as a decimal string, for a priced video request" |
| Estimate prices a paid request with no key, makes no provider request and writes nothing; it does not need a local input to exist; it refuses what the contract refuses. | MOCK-VERIFIED | `execution/estimate.test.ts`: "prices a paid request with no key set, writes nothing and calls no provider", "is exactly zero for a local operation whose input does not exist yet", "refuses what the contract refuses: an unknown operation and a bad parameter" |
| Validate returns the decision and a zero estimate for an allowed mock request and writes nothing; it stops at a missing key before any request, as execute does. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "validates an allowed mock request with its decision and a zero estimate, and writes nothing", "passes the policy and stops at the missing key, still before any request" |
| The built CLI's `operation validate` and `operation estimate` print structured results, leave no file behind and refuse what execute refuses. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "estimates a local operation at exactly zero without touching its input or output", "estimates a priced paid request from the catalog as a decimal string, with no key", "validates a mock image request without drawing it", "refuses a parameter the operation does not define, as execute does" |
| `operation_validate` and `operation_estimate` call the same contract functions, are free and read-only, and make no request. | UNIT-VERIFIED | `tools/manifest/operation.test.ts`: "validates a mock image request without drawing it, and estimates it at exactly zero", "estimates a priced paid request from the catalog with no key and no request", "declares both tools free and read-only" |
| Validate and estimate create no job and reserve nothing: after `operation validate`, `operation execute` and `operation estimate` from the built CLI under a policy, the state directory still holds only `policy.json`, with no journal. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "returns the policy refusal execute returns, and estimate reports it without enforcing it"; neither `validateOperation` nor `estimateOperation` in `execution/execute.ts` opens the job store |

#### AC-8: reservations follow the job lifecycle and survive restart

| Claim | Tag | Evidence |
| --- | --- | --- |
| Completed settles as `confirmed` at a reported charge and as `committed` at the estimate otherwise; a failure the provider confirms with no charge, a cancel before the start, a cancel the provider confirms, and a request refused at dispatch release; `unknown_external_state` keeps the hold. | MOCK-VERIFIED | `runtime/settlement.network.test.ts`: "completed with a reported charge settles as confirmed at that charge", "completed with no reported charge settles as committed at the estimate", "a failure the provider confirms with no charge releases the reservation", "a cancel before the job started releases the reservation", "a cancel the provider confirms releases the reservation; until then it stays held", "a request the policy refuses at dispatch fails, releases its reservation and sends nothing", "unknown_external_state keeps the reservation held" |
| A retry takes a new reservation, an acknowledged retry commits the hold the unknown submit kept, and a retry whose reservation does not fit is refused with `BUDGET_EXCEEDED` and writes nothing. | MOCK-VERIFIED | `runtime/settlement.network.test.ts`: "an acknowledged retry commits the hold the unknown submit kept and takes a new reservation", "a retry of a failed job takes a new reservation", "refuses a retry whose new reservation does not fit with BUDGET_EXCEEDED and writes nothing" |
| With a real runtime process, the limit, reserved, settled and remaining figures read the same after a graceful stop and start, and after a SIGKILL and start, on the same state directory. | MOCK-VERIFIED | `runtime/budget-restart.network.test.ts`: "reads the same reserved, settled and remaining figures after a stop and a start on the same state directory" |
| The store rebuilds the same figures after close and reopen, writable and read-only, and keeps an unknown submit's hold until a retry commits it. | UNIT-VERIFIED | `jobs/budget.test.ts`: "rebuilds the same figures after close and reopen, writable and read-only", "keeps an unknown external state's reservation held and settles it as committed when a retry reserves again", "takes a new reservation on a retry and refuses one that does not fit before writing" |
| A hand-written schema version 1 journal opens writable and read-only and is rewritten at version 2; a malformed budget op is refused as corrupt. | UNIT-VERIFIED | `jobs/store.test.ts`: "opens a hand-written schema version 1 journal writable and read-only and rewrites it at version 2"; `jobs/budget.test.ts`: "refuses a budget operation with a malformed amount as corrupt, even under a valid crc" |
| `STORE_SCHEMA_VERSION` is 2 and `MIGRATIONS` has a `from: 1` entry. | UNIT-VERIFIED | The planner's `state-and-schema-version` check over `packages/cli/src/jobs/store.ts` |

#### AC-9: receipts record the policy decision, the reservation and the cost basis

| Claim | Tag | Evidence |
| --- | --- | --- |
| A job's receipt carries the decision, the reservation as a decimal string with its final state, and the cost status beside the unchanged `cost.usd`, `cost.basis` and `cost.verified`, and validates against `receipt.schema.json`. | MOCK-VERIFIED | `runtime/settlement.network.test.ts`: "completed with a reported charge settles as confirmed at that charge", "completed with no reported charge settles as committed at the estimate" |
| An approved job's receipt records `approvedBy`. | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "holds an over-threshold job in waiting_approval with its reservation and nothing sent, then approve dispatches it once and it completes" |
| A paid image receipt from `executeOperation` records the catalog estimate as `committed`; each cost basis maps to its status, and a tier upper bound is `unknown` with no amount. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "records a paid image priced at the catalog estimate as committed, beside the unchanged float cost", "maps each cost basis to its status, with no amount for a tier upper bound" |
| The receipt schema describes `accounting`, and rejects float amounts, an amount on an unknown cost, a missing amount otherwise, and unknown states. | UNIT-VERIFIED | `execution/schemas.test.ts`: "validate the accounting of a receipt and reject float or invented amounts" |

#### AC-10: maximum attempts and maximum duration

| Claim | Tag | Evidence |
| --- | --- | --- |
| A retry past the maximum attempts is refused with `POLICY_DENIED` rule `max_attempts`, writes nothing and sends nothing; retries up to the maximum are allowed. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "refuses a retry past the maximum with POLICY_DENIED rule max_attempts, writing nothing and sending nothing", "allows retries up to the maximum and refuses the next one" |
| A job past the maximum duration on the engine's injected clock is ended with an error naming `max_duration`: one the provider cannot cancel fails with its reservation committed, not released; one the provider cancels keeps its reservation until a poll confirms the cancel; a job waiting for approval is not timed. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "fails a job the provider cannot cancel with max_duration and commits its reservation instead of releasing it", "cancels a job the provider can cancel and releases its reservation only once the cancel is confirmed", "does not time a job that waits for approval" |
| The contract and the decision function refuse an attempt beyond the maximum. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses an attempt beyond the maximum with rule max_attempts"; `policy/policy.test.ts`: "refuses an attempt beyond maxAttempts with rule max_attempts" |

#### AC-11: set the policy and budget once and read them back

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe policy set` writes the policy owner-only from rule flags or a `--file` document, `vibe policy show` reads it back, the state directory comes from `--state-dir` or `VIBEFRAME_RUNTIME_DIR`, and a fresh state directory shows no policy and creates nothing. | LOCAL-INTEGRATION-VERIFIED | `commands/policy.test.ts`: "shows no policy on a fresh state directory and creates nothing", "round-trips a policy set from rule flags, written owner-only", "reads the state directory from VIBEFRAME_RUNTIME_DIR when no --state-dir is given", "replaces the policy with a --file document, with rule flags laid over it" |
| An invalid policy is refused with `POLICY_INVALID`, exit 2, and the previous policy stands. | LOCAL-INTEGRATION-VERIFIED | `commands/policy.test.ts`: "a non-numeric --max-attempts", "a negative or over-precise amount", "an unknown --unknown-cost mode and an unknown operation", "a --file that is not JSON, and one with a rule the schema does not know" |
| The effective policy and the budget figures (limit, reserved, settled, remaining as decimal strings) change as jobs reserve and settle; an invalid policy writes nothing. | MOCK-VERIFIED | `runtime/budget.network.test.ts`: "shows the effective policy and budget figures that change as jobs reserve and settle", "refuses an invalid policy with POLICY_INVALID and writes nothing" |
| `policy_show` and `budget_show` read what the CLI wrote, ignore a `stateDir` argument, and report figures that move as a job reserves and settles. | MOCK-VERIFIED | `tools/manifest/policy.network.test.ts`: "reports no policy, then the policy the CLI wrote, with its effective unknown-cost handling", "ignores a stateDir argument and reads the configured state directory", "shows limit, reserved, settled, and remaining as decimal strings that move as a job reserves and settles", "reports no limit when the policy sets none" |
| No MCP tool writes the policy or the budget. | UNIT-VERIFIED | `tools/manifest/policy.network.test.ts`: "has no tool that writes the policy or the budget"; `tools/manifest.test.ts`: "has no tool that writes the execution policy or the budget" |
| The policy file is written at 0600 in a 0700 directory, and a symlink, a directory, a file others can write, or a state directory others can write fails closed. | UNIT-VERIFIED | `policy/policy.test.ts`: "writes the policy at mode 0600 in a 0700 directory it creates, and reads back the same document", "fails closed when the policy path is a symlink", "fails closed when the policy path is a directory", "fails closed when others can write the policy file", "refuses a state directory others can write, without repairing it" |

#### AC-12: paid sync work cannot bypass the shared budget

| Claim | Tag | Evidence |
| --- | --- | --- |
| Under a spend limit, paid `image.generate` through `executeOperation` and `validateOperation` is refused with `POLICY_DENIED` rule `budget_requires_job`, pointing at `vibe job submit`, with no request and no file. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses paid sync work under a shared spend limit with rule budget_requires_job, pointing at job submit" |
| A sync request over the approval threshold is refused with `APPROVAL_REQUIRED`, pointing at `vibe job submit`. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses a sync request over the approval threshold with APPROVAL_REQUIRED, pointing at job submit" |
| A malformed policy refuses paid work with `POLICY_INVALID` and still runs the mock provider. | MOCK-VERIFIED | `execution/execute.policy.network.test.ts`: "refuses paid work with POLICY_INVALID when the policy file is malformed, and still runs the mock provider" |
| With no policy, a mock request runs on the direct path, and the M1 contract tests pass with their files unchanged. | UNIT-VERIFIED | `commands/policy-parity.network.test.ts`: "with no policy, the same kind of mock request runs on the direct path"; `execution/execute.test.ts`: "writes the same bytes for the same request, with a full receipt and no cost" |
| With no policy and no runtime, `vibe operation execute` from the built CLI still runs the mock provider to a completed receipt. | LOCAL-INTEGRATION-VERIFIED | `commands/operation.test.ts`: "runs the mock image provider and prints a completed receipt" |
| `vibe operation execute` and `operation_execute` return the `budget_requires_job` refusal unchanged. | UNVERIFIED | Both call `executeOperation` and pass its refusal through, as the AC-2 tests show for other rules; no test sends a `budget_requires_job` request through the built CLI or the MCP dispatcher |

#### AC-13: existing behavior is preserved

| Claim | Tag | Evidence |
| --- | --- | --- |
| The `--max-cost` tests pass with their files unchanged since `c4e1dff`. | MOCK-VERIFIED | `commands/_shared/build-budget.test.ts`: "refuses a call whose estimate would cross the cap, and names it", "reserves before awaiting, so concurrent calls cannot both pass the check"; `takes/build-budget.network.test.ts`: "refuses before any spend when the estimate is over build.maxCostUsd", "does not submit the clip that billed overruns would push past the cap"; `takes/build-tiers.network.test.ts`: "drafts every clip at the draft tier, priced at its rate"; `takes/build-cost.network.test.ts`: "Runway, which gives no estimate, keeps the tier bound"; `commands/error-envelopes.test.ts`: "plan reports the same code and exit status with and without --json" |
| The take ledger tests pass with their files unchanged since `c4e1dff`. | MOCK-VERIFIED | `takes/settle.network.test.ts`: "fills in the take once: status, output, the reported charge, settledAt"; `takes/build-jobs.network.test.ts`: "lands the clip and settles its take once the job has finished"; `commands/take-format.test.ts`: "shows a stored UTC time in the reader's time zone" |
| No protected test file was edited. | UNIT-VERIFIED | `git diff --quiet c4e1dff HEAD -- 'packages/cli/src/takes/*.test.ts' packages/cli/src/commands/_shared/build-budget.test.ts packages/cli/src/commands/error-envelopes.test.ts packages/cli/src/commands/take-format.test.ts` and the five M1 `execution/execute*.test.ts` files (the planner's `protected-tests-unedited` check) |
| The M1 and M2 tests keep passing. | UNVERIFIED | Covered by the M1 and M2 rows above; whether they pass is the tester's `pnpm test` gate, and this ledger records no result |

#### AC-14 to AC-16: project checks, documents and guards

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check` and `pnpm agent-sync:check` exit 0. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |
| ADR 0004, the M3 slice of the migration plan and this section match the implementation, claim no unconditional hard spending guarantee, use one sentence per line and no em dash, and leave `CHANGELOG.md` and package versions untouched. | UNVERIFIED | No test covers documents; the planner's `docs-present`, `no-added-em-dash` and `no-version-or-changelog-change` checks are the tester's to run |
| `job approve`, the one new non-free command, is classified for cost reporting; the MCP server exposes 82 tools in sync with the CLI (no approve tool). | UNIT-VERIFIED | `commands/cost-reporting.test.ts`: "classifies every non-free command"; `packages/mcp-server/src/index.test.ts`: "should have 82 tools total"; `packages/mcp-server/src/tools/cli-sync.test.ts`: "every manifest entry shows up in mcp-server's tools array" |

### Fixes after the M3 gate

The commit security review and the judge's notes found five gaps after M3 passed its gate, and the review of their fix found a sixth (a late run's charge).
Each has a test that fails on the gated code and passes now.

| Claim | Tag | Evidence |
| --- | --- | --- |
| Only the user approves: the engine refuses an approval that is not from the CLI with `APPROVAL_NOT_ALLOWED`, whose suggestion is `vibe job approve <id>`; the job keeps waiting, nothing is sent, and an agent can still reject. | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "refuses an approval from an agent (via mcp) with APPROVAL_NOT_ALLOWED, leaving the job waiting with nothing sent" |
| A queued job the policy now holds for approval, and that nobody approved, fails with `APPROVAL_REQUIRED` at dispatch with no provider request. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "does not dispatch a queued job the policy now holds for approval, and sends nothing" |
| A sync job that `max_duration` ended in `running` stays failed when its run finishes later, and the outputs the run still wrote are recorded as its artifacts and in a `late_result` event. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "keeps a sync job that max_duration ended failed, and records the result its run still produced" |
| A charge the provider reported for unpriced work that reserved nothing is settled spend and lowers `remaining`, once, across reopen. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "counts the reported charge of a job that reserved nothing toward settled spend"; `jobs/budget.test.ts`: "counts a confirmed charge of a job with no reservation as settled spend, once, across reopen" |
| A disallowed provider is refused with `POLICY_DENIED` even when its estimator would refuse the request first. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "refuses a disallowed provider with POLICY_DENIED even when its estimator would refuse the request" |
| A late sync run's reported or metered charge above what the job's end settled is added to settled spend, once, across reopen; an estimate adds nothing. | UNIT-VERIFIED | `runtime/engine.test.ts`: "adds a reported charge above the estimate the job's end committed, and nothing at or below it", "adds the whole charge when nothing was settled, and nothing for an estimate"; `jobs/budget.test.ts`: "adds a charge reported after a job ended to settled spend, once, across reopen, and refuses a non-positive one" |
| A late paid sync run that reports only an estimate leaves the estimate committed at the job's end as its settled spend. | MOCK-VERIFIED | `runtime/limits.network.test.ts`: "keeps the estimate committed when a paid sync run that max_duration ended finishes with only an estimate" |
| The engine path that records a late reported charge runs end to end. | UNVERIFIED | No sync provider reports usage today (image providers report none), so the fake network cannot drive it; the helper and the store write are tested separately |
| An agent host that lets an agent run `vibe job approve` without asking still clears the threshold; the CLI does not authenticate a person. | UNVERIFIED | Known limit, recorded in ADR 0004 |

### Keyless command sequence

This sequence needs no provider key and no network, and it can run in any scratch directory.
`<repo>` is the repository root and `<scratch>` an empty directory; the state directory is placed inside it, so nothing is written to `~/.vibeframe`.

```sh
mkdir -p <scratch>/work <scratch>/config
cd <scratch>/work
export VIBEFRAME_CONFIG_HOME=<scratch>/config VIBE_NO_DOTENV=1 VIBEFRAME_RUNTIME_DIR=<scratch>/state
VIBE="node <repo>/packages/cli/dist/index.js"

$VIBE operation estimate media.resize --params '{"input":"gen.png","width":320,"height":180,"output":"small.png"}' --json
$VIBE operation estimate image.generate --params '{"provider":"openai","prompt":"a paper boat","output":"gen.png"}' --json
$VIBE operation validate image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"gen.png"}' --json
ls -A                                  # nothing was written
$VIBE policy set --max-spend 1.00 --approval-threshold 0.05 --json
$VIBE policy show --json
$VIBE budget show --json
$VIBE operation execute image.generate --params '{"provider":"openai","prompt":"a paper boat","output":"gen.png"}' --json   # refused before any request
$VIBE policy set --max-spend -1 --json  # POLICY_INVALID; the previous policy stands
```

The local estimate is `"0.00"`, the OpenAI estimate is a catalog-priced decimal string, and validate and estimate leave the directory empty.
Over the threshold, the `operation execute` step is refused with `APPROVAL_REQUIRED`, which points at `vibe job submit`; under the threshold it would be refused with `POLICY_DENIED` rule `budget_requires_job`.
A paid job that waits for approval needs a provider key, so the approval flow is exercised only by the tests above, on the fake provider network.

### Not built in M3

These are out of scope for M3 and are not claimed anywhere above:

- gating the legacy paid commands (`vibe generate *`, `vibe edit *`, `vibe build`, `vibe run`, `vibe take extend|edit`, `vibe remix`) by the policy or the shared budget;
- rewriting `BuildBudget`, the take ledger or the existing estimators onto decimal money;
- per-project, per-team, per-workspace or time-windowed budgets, and currencies other than USD;
- network-destination or data-retention rules;
- workflows, workflow budgets, or approval steps inside workflows;
- an HTTP API, an SDK, authentication or permission scopes;
- provider routing, fallback or cost-aware provider selection;
- automatic retries or outcome contracts;
- an MCP tool that sets or loosens the policy.

## M4: Declarative media workflows

This section maps every M4 done-when item (AC-1 to AC-18) to the tests that cover it, one tagged claim per item.
It was written on 2026-12-13 against commit `e5c0944` (`feat: vibe workflow commands, workflow files in vibe run, and workflow MCP tools`).
The design and its reasons are in [ADR 0005](../adr/0005-declarative-workflows.md); the M4 slice of [the migration plan](migration-plan.md) says what moved, what stayed, and how legacy `action:` pipelines map to `operation:` workflows; the user guide is [the workflow page](../workflows.md).

The tags are the ones defined above.
Test names are quoted exactly as they appear in the test files, so each one can be found with `grep` in the file named beside it.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M4: every remote case runs against the fake provider network, and the keyless example runs on the mock providers and local FFmpeg.
Nothing here is verified against a live provider.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| CLI command | `vibe workflow validate <file> [--input name=value]` | `executeWorkflowValidate()`, no runtime |
| CLI command | `vibe workflow plan <file>` | `executeWorkflowPlan()`, no runtime |
| CLI command | `vibe workflow estimate <file>` | `executeWorkflowEstimate()`, no runtime |
| CLI command | `vibe run <file> [--dry-run] [--resume [--run-id <id>]] [--input name=value]` on a workflow file | `executeWorkflowEstimate()` for `--dry-run`, else `executeWorkflowRun()` through the runtime |
| CLI command | `vibe workflow inspect <runId>`, `vibe workflow list [--status <s>]` | `executeWorkflowInspect()`, `executeWorkflowList()`, read-only, no runtime needed |
| CLI command | `vibe workflow approve <runId> [--step <id>] [--wait]` | `executeWorkflowApprove()`, through the runtime, CLI only |
| CLI command | `vibe workflow reject <runId> [--step <id>] [--reason <text>]` | `executeWorkflowReject()`, through the runtime |
| MCP tool | `workflow_validate`, `workflow_estimate`, `workflow_inspect` (cost tier `free`) and `workflow_run` (cost tier `very-high`) | the same executors, scoped to the agent's workspace |
| Contract | `media.transcode`; `video.generate` with `image` and the `mock` provider | `prepareOperation()` and the job engine, as for every operation |

- `vibe workflow plan`, `list`, `approve` and `reject` have no MCP tool, and no MCP tool approves or rejects a workflow.
- The workflow code is in `packages/cli/src/workflow/`, the run records and group reservations in `packages/cli/src/jobs/store.ts` and `jobs/workflow-runs.ts`, the commands in `packages/cli/src/commands/workflow.ts` and `commands/run.ts`, and the tools in `packages/cli/src/tools/manifest/workflow.ts`.
- The schemas are `packages/cli/schemas/workflow/workflow.schema.json` and `receipt.schema.json`, and the keyless example is `docs/examples/workflows/mock-image-to-video.yaml`.
- M4 adds four MCP tools (86 in total) and seven command paths.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/` or `docs/`.

| Item | Claim | Tag | Evidence |
| --- | --- | --- | --- |
| AC-1 | The committed example (mock image generate, mock image-to-video, local FFmpeg transcode) completes with no key in the environment and an empty config home; its receipt lists three completed steps, each with its job id, execution id and execution receipt, one artifact whose sha256 matches the file, and a cost of `0.00`; the final file is H.264 that ffprobe reads; and the receipt validates against `receipt.schema.json`. | LOCAL-INTEGRATION-VERIFIED | `commands/workflow-example.ffmpeg.test.ts`: "runs with no keys and returns a receipt with three completed steps, their artifacts and costs" (skipped where FFmpeg is absent) |
| AC-2 | A cycle, a reference to a missing step, an artifact media-type mismatch, an unsupported version, an unknown operation, an unknown parameter, a duplicate step id and a missing or wrongly typed input are each refused with their own stable `WORKFLOW_*` code naming the step (and parameter, reference or input), by the validate executor and the run executor, before any request, job, journal write or file; from the built CLI, `vibe workflow validate --json` and `vibe run --json` exit non-zero with the same codes. | LOCAL-INTEGRATION-VERIFIED | `commands/workflow-cli.test.ts`: "are refused by validate and run with their code and step, before any request, job, journal write or file", "refuses a cycle, an unknown reference and an artifact type mismatch in validate and run, exiting non-zero"; `workflow/validate.test.ts`: "a dependency cycle with WORKFLOW_CYCLE naming the steps on it", "a reference to a missing step or input, in params, needs or when, with WORKFLOW_UNKNOWN_REFERENCE", "an output of the wrong media kind, or of a step that writes no file, with WORKFLOW_ARTIFACT_TYPE_MISMATCH", "an unsupported version with WORKFLOW_VERSION_UNSUPPORTED", "an unknown operation, a shell or exec step included, with WORKFLOW_UNKNOWN_OPERATION", "an unknown parameter with WORKFLOW_UNKNOWN_PARAMETER naming it", "a duplicate step id with WORKFLOW_DUPLICATE_STEP", "a missing input with WORKFLOW_INPUT_MISSING", "a wrongly typed, undeclared or unreadable input with WORKFLOW_INPUT_INVALID" |
| AC-3 | Estimate and `vibe run --dry-run` price a paid video step at exactly what `estimateOperation` returns for the same request, sum the total as a decimal string, report an unpriced step as `unknown` (the total then a lower bound), and make no provider request, start no job and write no file, in JSON and text. | MOCK-VERIFIED | `workflow/estimate.network.test.ts`: "prices a paid video step at what estimateOperation gives the same request, with no key and no request", "reports an unpriced step as unknown, not zero, and the total as a lower bound", "sums several paid steps exactly and flags a total over the budget"; `commands/workflow-cli.test.ts`: "dry-runs and estimates a paid workflow at estimateOperation's figures, in JSON and text, with no job and no file" |
| AC-4 | The plan of a fan-out and fan-in workflow lists each step's dependencies and the groups the steps run in, consistent with the references, in JSON and text from the built CLI. | LOCAL-INTEGRATION-VERIFIED | `commands/workflow-cli.test.ts`: "plans a fan-out and fan-in with each step's dependencies and the run groups"; `workflow/plan.test.ts`: "lists each step's dependencies and groups the steps into levels that can run in parallel", "puts every step after all of its dependencies" |
| AC-5 | A run whose second paid step fails once ends failed; inspection names the failed step with its error and the completed and not-run steps; resume reruns only the failed step and what follows, the completed paid step gets no further submit, its receipt and cost are unchanged in the final receipt, and the run completes; resuming the completed run sends nothing. | MOCK-VERIFIED | `workflow/resume.network.test.ts`: "reruns only the failed step and what follows, and keeps the completed paid step", "refuses to resume when a completed step's output changed, and sends nothing", "runs a step whose request changed as a new job, with what follows it" |
| AC-6 | A step left in `unknown_external_state` (the ambiguous submit of `simulateAsyncVideoProvider`) is reported as unknown and never submitted again by its retry policy, a resume, or a resume after a runtime restart; completed steps are reused after a restart from a fresh executor call, and after a real runtime process is killed with SIGKILL the run continues from the journal with one submit per step. | MOCK-VERIFIED | `workflow/unknown-state.network.test.ts`: "is reported as unknown and never submitted again, by its retry policy, a resume, or a resume after a restart"; `workflow/resume.network.test.ts`: "reuses the completed steps after a runtime restart, from a fresh executor call", "continues the run from the journal after a restart, with one submit per step" |
| AC-7 | Catalog-priced paid steps under a workflow budget: sequentially, the steps that fit complete, the step that would cross the budget and everything after it get no provider request, the run ends `budget_stopped` with `WORKFLOW_BUDGET_EXCEEDED` naming the step and the budget, the receipt records the stop with decimal-string amounts, and no reservation stays open; two parallel steps that fit alone but not together cannot both start; the check is a group reservation in the job store ledger in M3 money, read through the budget snapshot. | MOCK-VERIFIED | `workflow/budget.network.test.ts`: "stops before the step that would cross it, sends nothing for it or after it, and closes every reservation", "lets only one of two parallel steps start when each fits alone but not both"; `runtime/workflow-budget.network.test.ts`: "refuses the step that would cross it, before any request, while the shared limit alone would allow it", "lets concurrent steps take only what fits: two steps that fit alone cannot both take the last of the budget", "closes the run's holds when its jobs settle or release, amounts as decimal strings"; `jobs/workflow-store.test.ts`: "two submits cannot both take the last of a group budget" |
| AC-8 | An approval step pauses the run with the run and the step `waiting_approval`, no downstream job and no downstream request; after the CLI approval the downstream steps run and the run completes; a rejection ends it `rejected` without running them; a step job the policy holds pauses the run the same way; and no MCP tool approves a workflow. | MOCK-VERIFIED | `workflow/approval.network.test.ts`: "pauses the run with nothing sent downstream until the user approves from the CLI, then completes", "ends the run rejected when rejected, without running the steps after it", "pauses the run the same way, and is sent once the user approves the workflow"; `tools/manifest/workflow.test.ts`: "are validate, estimate, inspect and run, and none of them (nor any tool) approves a workflow" |
| AC-9 | Traversal, absolute paths and symlinks out of the allowed roots in a file input and in an output parameter are refused before any file is read or written; shell metacharacters in a prompt are literal data and in a file name reach FFmpeg as one literal argument, with no marker file created; `shell`, `exec` and command-field steps are refused at validation; `${ENV}` text stays literal and no secret from the environment reaches a plan, estimate, receipt or error; and the workflow module imports no process API. | LOCAL-INTEGRATION-VERIFIED | `commands/workflow-malicious.test.ts`: "are refused in a file input: traversal, absolute and through a symlink", "are refused in an output parameter: traversal, absolute and through a symlink", "in a prompt are literal data in the job request, and nothing runs", "are refused at validation: shell and exec operations, and a step with a command field", "never come from the workflow module: it imports no process API", "are never read into a workflow, and a secret in the environment reaches no plan, estimate, receipt or error"; `execution/transcode.ffmpeg.test.ts`: "passes a file name with shell metacharacters to FFmpeg as one literal argument" (skipped where FFmpeg is absent) |
| AC-10 | With three independent steps and a fan-in, at most one step runs at once with parallelism 1 and exactly two overlap with parallelism 2; the fan-in job is created only after the three it reads completed; and every step's job id resolves through the `vibe job inspect` executor with its workflow tag. | MOCK-VERIFIED | `workflow/parallel.network.test.ts`: "runs one step at a time with parallelism 1, and the fan-in step after the three it needs", "overlaps independent steps with parallelism 2, never more than two" |
| AC-11 | A step whose condition is false (and a step that reads it) is skipped with no job and no cost, inputs and outputs are substituted into the submitted job requests, a retryable failure is retried up to the declared attempts and never past the policy's maximum attempts, and a non-retryable failure is not retried. | MOCK-VERIFIED | `workflow/steps.network.test.ts`: "skips a step whose condition is false (and what reads it) with no job, and substitutes inputs into requests", "retries a failed generation up to the declared attempts, then fails", "retries a rate-limited submit up to the declared attempts", "completes when a retry succeeds", "does not retry a non-retryable refusal", "never goes past the policy's maximum attempts"; `workflow/resolve.test.ts`: "substitutes typed whole values and interpolated text", "compares an input, a step status or a step result with equals, notEquals or in" |
| AC-12 | The pipeline examples in `docs/recipes.md` and the vibe-pipeline skill load as legacy pipelines and dry-run; from the built CLI a legacy pipeline carrying `version: 1` runs down the legacy path with the same output as without it, keeps its errors and option rules, and a mixed file is `WORKFLOW_MIXED_FORMAT`; the legacy run and pipeline tests have no removed lines since `bf7ec34`. | LOCAL-INTEGRATION-VERIFIED | `commands/run-legacy-compat.test.ts`: "are legacy pipelines that load and dry-run", "keeps legacy pipelines, their errors and option rules, and refuses mixed files"; `tools/manifest/workflow.test.ts`: "points a workflow file at workflow_run with a structured error and runs nothing"; the planner's `legacy run and pipeline tests have no removed lines` check |
| AC-13 | `media.transcode` is listed as local, free and sync and writes an H.264 `.mov` or `.mp4` with a schema-valid receipt; `video.generate` lists an `image` parameter and a local, free, sync mock that turns a mock image into a clip as a job with a schema-valid receipt and no cost; the capability and receipt schemas describe the additions. | LOCAL-INTEGRATION-VERIFIED | `execution/execute.test.ts`: "lists media.transcode as local, free, and sync, from video to video", "lists an image input on video.generate that every catalog provider takes, and a local, free, sync mock"; `execution/transcode.ffmpeg.test.ts`: "re-encodes to H.264 in an .mov container with even dimensions and AAC audio, with a schema-valid receipt"; `execution/mock-video.ffmpeg.test.ts`: "turns a mock image into a mock clip as a sync job with a schema-valid receipt and no cost"; `execution/schemas.test.ts`: "describe file parameters and a provider's own execution mode, and reject other values" (the FFmpeg files skip where FFmpeg is absent) |
| AC-14 | The workflow definition and the workflow receipt each have a committed, versioned JSON Schema; the example file and the fixtures validate, a receipt from a real run through the runtime validates, and invalid definitions and receipts are rejected. | MOCK-VERIFIED | `workflow/schemas.test.ts`: "is versioned and matches the code's operations, input types and limits", "accepts the fixture definitions, which the validator accepts too", "rejects an unknown field, a shell step, an unsupported version, a numeric budget and a bad condition"; `workflow/receipt.test.ts`: "accepts a receipt a real run produced, and it is the one stored on the run", "rejects receipts that break it"; `commands/workflow-example.ffmpeg.test.ts`: "validates against the committed workflow schema" |
| AC-15 | ADR 0005, the M4 slice of the migration plan, this section, the workflow page, recipe 8 and the vibe-pipeline skill match the implementation, name only commands and paths that exist, use one sentence per line and no em dash, and claim no live-provider verification. | UNVERIFIED | No test covers documents; the planner's `no em dash in lines added in M4` and `agent host files are in sync` checks are the tester's to run |
| AC-16 | `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm gen:reference:check`, `pnpm agent-sync:check` and `bash scripts/sync-counts.sh --check` exit 0, and no lint suppression was added. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |
| AC-17 | Every `workflow.*` command path is listed by `vibe schema --list` with a cost tier, its parameters are pinned by its `--describe` snapshot, and `vibe schema run` still returns the existing options beside the new workflow ones. | LOCAL-INTEGRATION-VERIFIED | `commands/envelope-snapshots.test.ts`: the cases its "CLI --describe schemas (drift detection)" block generates for each `vibe workflow` leaf command, whose snapshots (`vibe workflow validate --describe 1` to `vibe workflow reject --describe 1` in `commands/__snapshots__/envelope-snapshots.test.ts.snap`) were added and none changed; `commands/cli-compat.test.ts`: "still lists every baseline command path"; the planner's `workflow commands are in vibe schema --list` check |
| AC-18 | `workflow_validate`, `workflow_estimate`, `workflow_inspect` and `workflow_run` are manifest tools that share the CLI's executors, work with no runtime where the CLI does, refuse a file outside the workspace, fail with `RUNTIME_NOT_RUNNING` without a runtime, run a mock workflow to the end on a running one, and include no approve tool; the MCP server exposes 86 tools in sync with the CLI. | MOCK-VERIFIED | `tools/manifest/workflow.test.ts`: "validate a workspace file and price it at zero, writing nothing", "validate a definition given as an object, and refuse a cycle with its code and step", "refuse a workflow file outside the workspace", "fail with RUNTIME_NOT_RUNNING when no runtime runs, starting nothing", "run a mock workflow to the end on a running runtime, then inspect it"; `packages/mcp-server/src/index.test.ts`: "should have 86 tools total"; `packages/mcp-server/src/tools/cli-sync.test.ts`: "every CLI subcommand has a CLI_TO_MANIFEST entry (mapped or null)" |

Run one file alone with `pnpm -F @vibeframe/cli exec vitest run <path>`, for example `pnpm -F @vibeframe/cli exec vitest run src/workflow/budget.network.test.ts src/runtime/workflow-budget.network.test.ts` for AC-7.

### Other claims in ADR 0005

| Claim | Tag | Evidence |
| --- | --- | --- |
| `video.generate` with an `image` on a catalog provider submits image-to-video with the image as the first frame and records it on the take, submits text-to-video without one, and refuses an image outside an agent's workspace or one that is not an image, with no request and no job. | MOCK-VERIFIED | `execution/video-image.network.test.ts`: "submits image-to-video with the image inlined as the first frame, and the take records it", "submits text-to-video when the request has no image", "refuses an image outside an agent's workspace, or one that is not an image, with no request and no job" |
| A real image-to-video provider accepts, bills and returns what the fake network answers. | UNVERIFIED | Only the fake provider network and the mock provider were exercised; the mock proves the workflow plumbing, not any real provider |
| Store schema 3 is reached from 2 by an identity migration, and a hand-written version 2 journal opens with its ledger intact and is rewritten at version 3. | UNIT-VERIFIED | `jobs/workflow-store.test.ts`: "is the current version, reached from 2 by an identity migration", "opens a hand-written schema version 2 journal read-only and writable, its ledger intact, and rewrites it at version 3" |
| A run's budget reserves even without a policy spend limit, a shared-limit refusal is reported with scope `shared`, and a client cannot send a workflow tag or a run budget over the wire submit. | MOCK-VERIFIED | `runtime/workflow-budget.network.test.ts`: "reserves under the run's budget when the policy sets no spend limit, and refuses with no policy at all", "reports a refusal by the shared limit of a run's step with scope shared", "does not take a workflow tag or a run budget from a client" |
| Resume refuses with `WORKFLOW_OUTPUT_CHANGED` when a completed step's output is gone or changed, and sends nothing. | MOCK-VERIFIED | `workflow/resume.network.test.ts`: "refuses to resume when a completed step's output changed, and sends nothing" |
| Resume runs a completed step again as a new job, with what follows it, when an input file it read was overwritten in place, and reuses it when the file is unchanged. | MOCK-VERIFIED | `workflow/resume.network.test.ts` (FFmpeg-gated): "runs the step that read the file again as a new job, with what follows it, instead of reusing its stale output", "reuses the completed step when the input file is unchanged" |
| A file input inside the runtime's artifact store is accepted, and other paths outside the working directory are refused. | UNIT-VERIFIED | `workflow/validate.test.ts`: "a file input or a literal file parameter outside the allowed roots with WORKFLOW_PATH_OUTSIDE_ROOT", "but accepts a file input inside the runtime's artifact store" |
| `vibe workflow validate` and a run start refuse a valid definition whose first step its own operation would refuse (a missing input file, a video provider with no key, an output that already exists) with the job's own code and the step named, before any request, job, run record, journal write or file; a first step whose `when` is false is left out of that check. | MOCK-VERIFIED | `commands/workflow-cli.test.ts`: "are refused by validate and at run start with that step named, before any request, job, run, journal write or file"; `workflow/validate.test.ts`: "runs the contract's checks on the steps that depend on no other step, naming the step it refuses", "leaves out a step whose condition is false, and refuses it with its own code once the condition holds" |
| A literal file path with a control character (a newline or a tab included) is refused at validation with `WORKFLOW_INVALID_PARAMETER` naming the step and parameter, and `vibe run` refuses it with the same code. | UNIT-VERIFIED | `workflow/validate.test.ts`: "a wrongly typed, missing or unbuildable parameter with WORKFLOW_INVALID_PARAMETER"; `commands/workflow-malicious.test.ts`: "in file names that reach FFmpeg are literal paths, and nothing runs" |
| A resume that continued a run returns the steps it reused (none when every step changed, absent when nothing was resumed), and inspection lists the jobs a resume replaced for a step. | MOCK-VERIFIED | `workflow/resume.network.test.ts`: "reruns only the failed step and what follows, and keeps the completed paid step", "reuses the completed steps after a runtime restart, from a fresh executor call", "runs a step whose request changed as a new job, with what follows it" |
| The `(reused)` label in `vibe run --resume` text output and the `replaced by a resume` line in `vibe workflow inspect` text output. | UNVERIFIED | No test reads the text output; both print the fields the claim above covers |
| The receipt's totals cover each step's last job only; the cost of a job a resume replaced is in the budget's `settled`, not the totals. | UNVERIFIED | Recorded in ADR 0005, the workflow page and `workflow/receipt.ts`; no test asserts a replaced job's cost against the totals |
| An agent host that lets an agent run `vibe workflow approve` without asking still clears the gate; the CLI does not authenticate a person. | UNVERIFIED | Known limit, recorded in ADR 0005 |

### Fixes after the M4 gate

The commit security review found two gaps while M4 was built.
Each has a test that fails on the gated code and passes now.

| Claim | Tag | Evidence |
| --- | --- | --- |
| A file input built from a step's result, or with text around a step reference (such as `${{ steps.clip.output }}/../../x`), is refused at validation with `WORKFLOW_INVALID_PARAMETER`; only a step's output, whole, may feed a file input. | UNIT-VERIFIED | `workflow/validate.test.ts`: "a file parameter built from a step's result or with text around a step reference, which no check could bound before the run" |
| A run started at the CLI and resumed via MCP continues as `mcp`, runs its new steps as `mcp`, still reuses its completed paid step, and a later CLI resume keeps it `mcp`. | MOCK-VERIFIED | `workflow/resume.network.test.ts`: "runs what an agent resumes under the agent's limits: a run started at the CLI and resumed via mcp continues as mcp, and still reuses its completed step", "still reuses the completed paid step when a run that changed caller fails again and is resumed once more" |
| The run-time check of resolved file paths before a step's job is submitted refuses a path outside the allowed roots. | UNVERIFIED | `workflow/orchestrator.ts` checks every resolved file parameter before `engine.submit`; validation now refuses every template that could resolve outside the roots, so no test can reach it |

### Keyless command sequence

This sequence needs no provider key and no network, only FFmpeg, and it can run in any scratch directory.
`<repo>` is the repository root and `<scratch>` an empty directory; the state directory is placed inside it, so nothing is written to `~/.vibeframe`.

```sh
mkdir -p <scratch>/work <scratch>/config
cd <scratch>/work
export VIBEFRAME_CONFIG_HOME=<scratch>/config VIBE_NO_DOTENV=1 VIBEFRAME_RUNTIME_DIR=<scratch>/state
EXAMPLE=<repo>/docs/examples/workflows/mock-image-to-video.yaml

node <repo>/packages/cli/dist/index.js workflow validate "$EXAMPLE" --json
node <repo>/packages/cli/dist/index.js workflow plan "$EXAMPLE" --json
node <repo>/packages/cli/dist/index.js workflow estimate "$EXAMPLE" --json
node <repo>/packages/cli/dist/index.js run "$EXAMPLE" --dry-run --json
ls -A                                   # nothing was written
node <repo>/packages/cli/dist/index.js runtime start &    # or in a second terminal
node <repo>/packages/cli/dist/index.js run "$EXAMPLE" --json
node <repo>/packages/cli/dist/index.js workflow list --json
node <repo>/packages/cli/dist/index.js workflow inspect <runId> --json
ffprobe workflow-output/final.mp4
```

Validate, plan, estimate and the dry run need no runtime, price every step at `"0.00"`, and leave the directory empty.
The run prints a receipt with three completed steps (`still`, `clip`, `final`), each with its job, its output and sha256, and a cost of `0.00`, and the run's budget of `0.10` untouched.
Running it a second time in the same directory is refused before a run starts, with `USAGE_ERROR` naming the first step `still`, because a step never overwrites an existing output; `vibe workflow validate "$EXAMPLE"` reports the same refusal.

### Not built in M4

These are out of scope for M4 and are not claimed anywhere above:

- moving the 31 legacy pipeline actions that have no contract operation, or routing legacy `action:` pipelines through jobs, the policy or the shared budget;
- deprecating or removing the legacy pipeline format, its flags or the MCP `run` tool;
- loops, functions, expressions beyond the `when` form, sub-workflows, scheduling or event triggers;
- any shell, script or plugin step type;
- choosing one of several candidate outputs at an approval step;
- an MCP tool that approves or rejects a workflow;
- an HTTP API, an SDK or event subscriptions for workflows;
- provider routing, outcome contracts or quality evaluation steps;
- live paid provider runs.

## M5: The HTTP execution API and SDK

This section maps every M5 done-when item (AC-1 to AC-19) to the tests that cover it.
It was written on 2026-12-13 against commit `bd5b091` (`feat: target a runtime by URL from the vibe job commands`) and the describe snapshot commit after it.
The design and its reasons are in [ADR 0006](../adr/0006-execution-api-and-sdk.md); the M5 slice of [the migration plan](migration-plan.md) says what moved and what stayed; the user guide is [the execution API page](../execution-api.md), and the SDK's own page is `packages/sdk/README.md`.

The tags are the ones defined above.
A test that serves the API on a loopback socket, in process or from a spawned runtime, and runs jobs on the mock provider or the fake provider network is tagged MOCK-VERIFIED, because no real provider and no remote host takes part; a test of pure logic with no socket is UNIT-VERIFIED.
Test names are quoted exactly as they appear in the test files, so each one can be found with `grep -F` in the file named beside it; a name with `%s` or `${...}` is a parameterized test, and its cases are named beside it.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M5.
Nothing here was verified against a live provider or against a runtime on a real remote host.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| Route | `GET /v1/health` | `store.countsByState()` |
| Route | `GET /v1/capabilities`, `GET /v1/providers`, `GET /v1/models` | `listCapabilities()` |
| Route | `POST /v1/operations/validate`, `POST /v1/operations/estimate` | `validateOperation()`, `estimateOperation()` |
| Route | `POST /v1/jobs` (`Idempotency-Key`, `correlationId`) | `engine.submit()` with `via: "http"` |
| Route | `GET /v1/jobs` (`limit`, `cursor`, `state`), `GET /v1/jobs/{id}` | `store.listJobs()`, `store.getJob()` |
| Route | `POST /v1/jobs/{id}/cancel`, `/retry`, `/approve` | `engine.cancel()`, `engine.retry()`, `engine.approve()` |
| Route | `GET /v1/jobs/{id}/events` (SSE, `Last-Event-ID`, `lastEventId`, or JSON) | `store.subscribe()`, `store.events()` |
| Route | `GET /v1/jobs/{id}/receipt`, `GET /v1/receipts/{executionId}` | `store.getJob()`, `store.listJobs()` |
| Route | `POST /v1/workflows/validate`, `/estimate`, `/execute`; `GET /v1/workflows/runs/{runId}` | `validateWorkflow()`, `validateSteps()`, `estimateWorkflow()`, `orchestrator.start()`, `store.getWorkflowRun()` |
| Route | `POST /v1/artifacts`, `POST /v1/artifacts/import`, `GET /v1/artifacts/{sha256}` | `putArtifact()`, `fetchRemote()`, the artifact store |
| Runtime start options | `vibe runtime start [--api-host <host>] [--api-port <port>] [--api-token-file <file>] [--api-allow-root <dir>]... [--api-no-auth] [--show-api-token]` | `startRuntime({ api })`, `checkApiOptions()`, `resolveApiConfig()`, `startApiServer()` |
| Job URL options | `vibe job submit\|inspect\|list\|events\|cancel\|retry --runtime-url <url> [--runtime-token <token>]`, or `VIBEFRAME_RUNTIME_URL` and `VIBEFRAME_RUNTIME_TOKEN` | the same executors in `runtime/executors.ts`, through `callApi()` in `api/client.ts` |
| SDK call | `createClient()`, `health()`, `capabilities.list()`, `providers.list()`, `models.list()`, `operations.validate()`, `operations.estimate()` | the discovery and check routes |
| SDK call | `jobs.submit()`, `jobs.get()`, `jobs.list()`, `jobs.wait()`, `jobs.subscribe()`, `jobs.cancel()`, `jobs.retry()`, `jobs.approve()` | the job routes |
| SDK call | `artifacts.upload()`, `artifacts.download()`, `receipts.get()`, `receipts.forJob()` | the artifact and receipt routes |

- The API is in `packages/cli/src/api/`: the route table `routes.ts`, the server `server.ts`, and `config.ts`, `errors.ts`, `pagination.ts`, `sse.ts`, `ssrf.ts`, `openapi.ts` and `client.ts`.
- The OpenAPI document is `packages/cli/schemas/api/openapi.json`, written by `pnpm gen:openapi` from the route table.
- The redactor is `packages/cli/src/utils/redact.ts`, and the source redaction is in `packages/ai-providers/src/shared/http.ts`.
- The SDK is `packages/sdk` (`@vibeframe/sdk`, private), with the example `packages/sdk/examples/generate-image.mjs`.
- M5 adds no MCP tool and no command path; the job and runtime commands gain options.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/` or `docs/`.

#### AC-1: every route family is served under `/v1`

| Claim | Tag | Evidence |
| --- | --- | --- |
| Health, capabilities, providers and models answer with the schema version, and providers and models are derived from the capability descriptors. | MOCK-VERIFIED | `api/contract.test.ts`: "GET /v1/health answers status, version, pid, state directory and counts with the schema version", "GET /v1/capabilities lists every operation's descriptor", "GET /v1/providers and GET /v1/models are derived from the capability descriptors" |
| Operations validate and estimate answer without creating a job, and bad params are a structured 400. | MOCK-VERIFIED | `api/contract.test.ts`: "validates a request without creating a job, and refuses bad params with a structured 400", "estimates a request: the mock costs exactly zero" |
| Jobs submit (201, in a runtime workspace, `via: "http"`), get, cancel, retry and approve answer with their status codes and shapes; a malformed submission is 400 and an unknown job 404. | MOCK-VERIFIED | `api/contract.test.ts`: "submits a job (201) that runs in a runtime workspace, and gets it back completed", "refuses a malformed submission with a structured 400 and an unknown job with a structured 404", "cancels a queued job (and refuses to retry it with 409), and retries a failed one", "approves a job only with the approval token, recorded as approved via http; a job that does not wait is a 409" |
| Walking `GET /v1/jobs` with a limit smaller than the job count returns every job exactly once. | MOCK-VERIFIED | `api/contract.test.ts`: "walks the job list in pages smaller than the job count and returns every job exactly once"; `packages/sdk/src/client.test.ts`: "walks every job with jobs.list pages smaller than the job count, each job once" |
| Job events are served as SSE and, with `Accept: application/json`, as one list after a seq. | MOCK-VERIFIED | `api/sse.test.ts`: "drops the stream mid-job, reconnects with Last-Event-ID, and the two connections equal the store's events with the job completed and nothing cancelled"; `api/contract.test.ts`: "returns the job's events once with Accept: application/json, and after a seq with lastEventId" |
| Receipts by job and by execution id, and artifact download, answer after the submitting connection closed; unknown ids are structured 404s. | MOCK-VERIFIED | `api/contract.test.ts`: "reads a completed job's receipt by job and by execution id, and downloads its output by hash", "answers an unknown receipt, a job without a receipt, and an unknown artifact with structured 404s" |
| Workflows validate and estimate without running, and execute runs in the runtime's orchestrator and reads back completed with its receipt. | MOCK-VERIFIED | `api/contract.test.ts`: "validates and estimates a definition without running it, and refuses an invalid one with a structured 400", "executes a workflow in the runtime's orchestrator (201) and reads the run back completed with its receipt" |
| Artifact upload, import and download are served. | MOCK-VERIFIED | `api/artifacts.test.ts`: "stores a streamed upload under the sha256 of its bytes and downloads the same bytes"; `api/import.test.ts`: "stores a file inside a root, by absolute or root-relative path, as an upload would", "fetches a public URL through the injected seams and stores it under its sha256" |
| An unknown path is a structured 404 and a known path with another method a 405. | MOCK-VERIFIED | `api/contract.test.ts`: "answers an unknown path with a structured 404 and a known path with another method with a 405" |

Run the route tests with `pnpm -F @vibeframe/cli exec vitest run src/api`.

#### AC-2: the SDK example end to end as separate processes

| Claim | Tag | Evidence |
| --- | --- | --- |
| With a runtime spawned from the built CLI on a scratch state directory, `examples/generate-image.mjs` run as its own process exits 0 and prints a receipt with `operation: "image.generate"`, `status: "completed"` and the mock provider, and the downloaded file's sha256 equals the receipt's output hash. | MOCK-VERIFIED | `packages/sdk/src/example.test.ts`: "generates an image on the mock provider, downloads it and prints the completed receipt" |
| With a wrong token the example exits 1 with `RUNTIME_UNAUTHORIZED` on stderr and writes no file. | MOCK-VERIFIED | `packages/sdk/src/example.test.ts`: "exits non-zero with the error code when the token is wrong" |
| The guide's commands (start the runtime, run the example) give the same output. | UNVERIFIED | The tester follows [the execution API page](../execution-api.md#run-the-example); this ledger records no run |

#### AC-3: SSE reconnection

| Claim | Tag | Evidence |
| --- | --- | --- |
| A stream dropped while the job is held in `waiting_external` by the simulated async provider, then reopened with `Last-Event-ID`, gives events whose concatenation equals the store's list for the job (same seqs, strictly increasing, no gap, no duplicate); the job ends `completed`, no cancel event is recorded and the provider got no cancel; the store keeps no listener after the stream ends. | MOCK-VERIFIED | `api/sse.test.ts`: "drops the stream mid-job, reconnects with Last-Event-ID, and the two connections equal the store's events with the job completed and nothing cancelled" |
| `?lastEventId=` resumes the same way, a stream opened on a finished job sends what is left and ends, and stopping the runtime ends an open stream without cancelling the job. | MOCK-VERIFIED | `api/sse.test.ts`: "resumes with the lastEventId query parameter, and a stream opened on a finished job sends what is left and ends", "ends an open stream when the runtime stops, without cancelling the job" |
| The SDK's `jobs.subscribe`, with the stream cut mid-job by an error or a clean close while the fixture's gate holds the job, yields every event exactly once through the terminal one, equal to the stored list, and resumes after `lastEventId`. | MOCK-VERIFIED | `packages/sdk/src/subscribe.test.ts`: "after the stream is cut (%s) mid-job, yields every event exactly once through the terminal event" (cases `error` and `close`), "starts after lastEventId, and on a terminal job reads what is left and ends" |
| The store hands every committed event to its subscribers in seq order, after the commit, and a failing listener does not fail the commit. | UNIT-VERIFIED | `jobs/store.test.ts`: "hears exactly the committed events, in seq order, until unsubscribed", "commits even when a listener throws, and other listeners still hear the event", "hands each listener its own copy of the event" |

#### AC-4: authentication and bind safety

| Claim | Tag | Evidence |
| --- | --- | --- |
| No token and a wrong token each get a structured 401 on every method and path in the OpenAPI document, and the journal stays byte-identical; the valid token succeeds. | MOCK-VERIFIED | `api/auth.test.ts`: "answers no token and a wrong token with a structured 401 on every route and leaves the journal byte-identical" |
| The default bind is a loopback address; a non-loopback host without authentication is refused before the lock is taken or anything binds; a loopback host may run without it. | MOCK-VERIFIED | `api/auth.test.ts`: "binds a loopback address by default", "refuses a non-loopback host without authentication before taking the lock or binding anything", "serves a loopback host without authentication when asked" |
| `localhost`, `127.0.0.0/8`, `::1` and the IPv4-mapped loopback are loopback hosts, and others are not. | UNIT-VERIFIED | `api/auth.test.ts`: "tells loopback hosts from others" |
| From the built CLI, `vibe runtime start --api-host <non-loopback> --api-no-auth` exits non-zero with `API_BIND_UNSAFE`, nothing listening and no lock; the ready line carries `apiUrl` and no token, the token file is owner-only, `vibe runtime status` reports the URL, and `--show-api-token` prints the token. | MOCK-VERIFIED | `api/process.test.ts`: "refuses a non-loopback --api-host with --api-no-auth: exit non-zero, API_BIND_UNSAFE, nothing listening and no lock", "prints the API URL and no token in the ready line, serves the token from its owner-only file, and reports the URL in status", "prints the token with --show-api-token" |
| The token file is generated owner-only and reused after a restart, `VIBEFRAME_API_TOKEN` wins over it, and a token file others can read is refused with the lock released. | MOCK-VERIFIED | `api/auth.test.ts`: "generates an owner-only token file in the state directory and reuses it after a restart", "takes the token from VIBEFRAME_API_TOKEN over the token file", "refuses a token file other users can read, releasing the lock" |
| The SDK throws a typed 401 with its code for a wrong or missing token. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "throws a VibeFrameApiError with status 401 and a code for a wrong or missing token" |

#### AC-5: error parity with the CLI and MCP

| Claim | Tag | Evidence |
| --- | --- | --- |
| Under one policy in the state directory, a disallowed provider, model and operation submitted over HTTP, through `executeJobSubmit` and through the MCP `job_submit` tool are each refused with `POLICY_DENIED` and the same `data.rule`; a submission over the shared budget is `BUDGET_EXCEEDED` on all three; no job is created and the fake network receives nothing. | MOCK-VERIFIED | `api/parity.network.test.ts`: "refuses a disallowed provider with rule allowed_providers on all three", "refuses a disallowed model with rule allowed_models on all three", "refuses a disallowed operation with rule allowed_operations on all three", "refuses a submission over the shared budget on all three, sending nothing" |
| The SDK throws `POLICY_DENIED` with status 403 and `data.rule`, and no job is created. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "throws POLICY_DENIED with status 403 and data.rule for a policy refusal, and creates no job" |

#### AC-6: path containment

| Claim | Tag | Evidence |
| --- | --- | --- |
| Over the API, an output and an input outside the allowed roots (an absolute path, a `..` traversal out of a root, and a symlink inside a root that resolves outside it) are refused with 403 `PATH_NOT_ALLOWED`; no job is created, nothing is written and the input file is unchanged; an output inside an allowed root and a `cwd` inside one are accepted, and a `cwd` outside is refused. | MOCK-VERIFIED | `api/paths.test.ts`: "refuses an output outside the roots (absolute, .. traversal, symlink escape) with 403 PATH_NOT_ALLOWED, creating no job and writing nothing", "refuses an input outside the roots in the same three ways and leaves the file as it was", "accepts an output inside an allowed root and a cwd inside one, and refuses a cwd outside" |
| An artifact import by local path is refused in the same three ways with 403 and stores nothing, is accepted inside a root, and with no root every path is refused. | MOCK-VERIFIED | `api/import.test.ts`: "refuses a path outside the roots (absolute, .. traversal, symlink escape) with 403 and stores nothing", "stores a file inside a root, by absolute or root-relative path, as an upload would", "refuses every path when the runtime has no allowed root" |
| The engine refuses the three escapes for `http` jobs at submit, creating no job, also when no root is allowed, and runs a job whose output is in an allowed root or the workspace. | MOCK-VERIFIED | `runtime/engine.http.test.ts`: "refuses an absolute path outside the roots, a .. traversal out of a root, and a symlink in a root that resolves outside, creating no job", "refuses an absolute path outside the workspace when the runtime allows no root", "runs a job whose output is inside an allowed root, and one whose relative output lands in the workspace" |
| The contract's `resolveFileParam` for `http` accepts the workspace, an allowed root and (inputs only) the artifact store, refuses the three escapes, refuses a missing input outside the roots as `PATH_NOT_ALLOWED` before probing it, and writes nothing for a refused output. | MOCK-VERIFIED | `execution/execute.http.test.ts`: "accepts a path in the job workspace and in an allowed root, and an input in the artifact store", "refuses an absolute path outside every root with PATH_NOT_ALLOWED naming the parameter and the path", "refuses an absolute path outside the workspace when no root is allowed", "refuses a .. traversal out of the workspace and out of an allowed root", "refuses a symlink inside an allowed root or the workspace that resolves outside them", "refuses an output in the artifact store: only inputs may name it", "refuses an input outside the roots before probing it: a missing file is PATH_NOT_ALLOWED, not NOT_FOUND", "writes a mock image into an allowed root, and writes nothing for a refused output" |

#### AC-7: SSRF protection

| Claim | Tag | Evidence |
| --- | --- | --- |
| `127.0.0.1` and its short, decimal, hex and octal forms, `localhost`, a `.localhost` name, `[::1]`, `169.254.169.254`, `10.0.0.0/8`, both ends of `172.16.0.0/12`, `192.168.0.0/16`, carrier-grade NAT, `0.0.0.0`, IPv6 unique-local and link-local, IPv4-mapped loopback and link-local, NAT64 of a private address, and names the stubbed resolver maps to private, link-local, mixed public and private, or mapped loopback addresses are each refused with `URL_NOT_ALLOWED`, and the injected request function records no attempt. | MOCK-VERIFIED | `api/ssrf.test.ts`: "refuses ${label} (${url}) with URL_NOT_ALLOWED and sends nothing" (one case per entry of its `refused` list), "names the refused address" |
| `file:`, `ftp:`, `gopher:`, `data:` and `javascript:` URLs are refused with reason `scheme`, and nothing is sent. | MOCK-VERIFIED | `api/ssrf.test.ts`: "refuses the scheme of ${url} and sends nothing" (one case per scheme) |
| A permitted URL that redirects to a private address is refused after the one request to the public host; a relative redirect to a name that resolves privately and a redirect to another scheme are refused; more than five redirects fail. | MOCK-VERIFIED | `api/ssrf.test.ts`: "refuses a public URL that redirects to a private address after one request, to the public host only", "refuses a relative redirect to a name that resolves privately, and a redirect to another scheme", "stops after five redirects" |
| A URL resolving to a public address is fetched from the checked address (against the fake request function, no network), through a redirect to another public host, and stored under its sha256; an IP literal skips the resolver; a refusal never shows URL userinfo; a name that does not resolve and a non-2xx answer are `REMOTE_FETCH_FAILED`. | MOCK-VERIFIED | `api/ssrf.test.ts`: "connects to the checked address, follows a redirect to another public host, and the bytes store under their sha256", "checks an IP literal without asking the resolver", "does not show a URL's userinfo in a refusal", "reports a name that does not resolve and a non-2xx answer as REMOTE_FETCH_FAILED" |
| The default request function connects to the pinned address rather than a lookup of the name, keeps the URL's `Host` header and forwards none of the caller's headers (against a loopback server). | MOCK-VERIFIED | `api/ssrf.test.ts`: "connects to the pinned address, not to a lookup of the name, keeps the Host header and forwards nothing of the caller's" |
| The address check allows public addresses and blocks every listed range. | UNIT-VERIFIED | `api/ssrf.test.ts`: "allows public addresses and blocks every listed range" |
| Over the API, import by URL refuses private targets with 403 `URL_NOT_ALLOWED` and sends no request, fetches a public URL through the injected seams, and answers a remote failure with 502. | MOCK-VERIFIED | `api/import.test.ts`: "refuses private targets with 403 URL_NOT_ALLOWED and sends no request to them", "fetches a public URL through the injected seams and stores it under its sha256", "answers a remote failure with 502 REMOTE_FETCH_FAILED" |

#### AC-8: schema versioning

| Claim | Tag | Evidence |
| --- | --- | --- |
| An unsupported version in the `VibeFrame-Schema-Version` header or in the body's `schemaVersion` gets 400 `SCHEMA_VERSION_UNSUPPORTED` naming the requested and supported versions, and nothing is stored; the supported version and no version are both served, each response stating the version. | MOCK-VERIFIED | `api/version.test.ts`: "refuses an unsupported version in the header and in the body with SCHEMA_VERSION_UNSUPPORTED, storing nothing", "serves a request stating the supported version and one stating none, each response stating the version" |
| `curl` with the unsupported version, as the guide documents it, shows the error. | UNVERIFIED | The tester runs the command in [the guide's security section](../execution-api.md#security); this ledger records no run |

#### AC-9: OpenAPI

| Claim | Tag | Evidence |
| --- | --- | --- |
| The committed `packages/cli/schemas/api/openapi.json` is exactly what the generator renders from the route table the server dispatches from, every route in that table is documented and nothing else, and every documented method and path is served (never a route 404 or a 405 with a valid token). | MOCK-VERIFIED | `api/openapi.test.ts`: "is what pnpm gen:openapi renders from the route table (run it after changing a route)", "documents every route in the table and nothing else", "documents only method and path pairs the server serves: none is a route 404 or a 405 with a valid token" |

#### AC-10: secret redaction

| Claim | Tag | Evidence |
| --- | --- | --- |
| With a fake OpenAI key in the runtime's environment and its log captured, a successful job, a failing job whose fake upstream echoes the key, requests without and with a wrong token, and a refused request leave the key and the API token in no response body or header (JSON, SSE and download), no log line, no job event and no receipt; the failing job's error holds `[REDACTED]`; a key a client puts in its request is redacted from what the API sends back. | MOCK-VERIFIED | `api/redaction.network.test.ts`: "keeps the provider key and the API token out of responses, log lines, job events and receipts", "redacts a key a client put into a request from what the API sends back" |
| `providerRequest` strips the request's own bearer key, key-named header values and query parameters, and their URL-encoded forms, from its errors, including a network failure, and leaves ordinary text alone. | MOCK-VERIFIED | `packages/ai-providers/src/shared/http.redact.test.ts`: "removes a bearer key the provider echoes in its error body and code", "removes key-named header values, key-named query parameters and their URL-encoded forms", "removes the key from a network failure's message", "leaves ordinary text, short header values and non-credential parameters alone", "collects the authorization value with and without its scheme, key-named headers and query parameters" |
| The redactor replaces a secret in its raw, JSON-escaped, URL-encoded and base64 forms, leaves short values alone, picks up secrets added later, and covers every provider key variable the registry declares plus the tokens. | UNIT-VERIFIED | `utils/redact.test.ts`: "replaces a secret in its raw, JSON-escaped, URL-encoded and base64 forms", "leaves values shorter than 8 characters and ordinary text alone", "asks for the secrets on every call, so one added later is covered", "gathers every provider key variable the registry declares, and the tokens passed in" |
| A key in a config file or a workspace `.env` file, a key in a form the redactor does not know, and a provider that does not use `providerRequest` are covered. | UNVERIFIED | Known limits, recorded in ADR 0006; no test covers them |

#### AC-11: idempotency and correlation over HTTP

| Claim | Tag | Evidence |
| --- | --- | --- |
| The same idempotency key and request (in the header or the body) return the same job with 200 and `replay: true` and one job in the store; the same key with another request is 409 `IDEMPOTENCY_CONFLICT`; a correlation id sent at submission comes back from job get and job list. | MOCK-VERIFIED | `api/contract.test.ts`: "replays the same idempotency key and request (200, one job), refuses the key with another request (409), and keeps the correlation id" |
| The engine keeps the correlation id on the job through `getJob` and `listJobs`, and a replay returns the job untouched; the store keeps it through close and reopen, outside the request hash. | MOCK-VERIFIED | `runtime/engine.http.test.ts`: "keeps the correlation id on the job from getJob and listJobs, and a replay returns the job untouched"; `jobs/store.test.ts`: "keeps a correlation id on the job through close and reopen, outside the request hash" |

#### AC-12: artifact transfer

| Claim | Tag | Evidence |
| --- | --- | --- |
| A streamed upload returns a reference whose sha256 matches the bytes, downloading it returns the same bytes, an uploaded image is detected and readable by a job, and an empty upload is a structured 400. | MOCK-VERIFIED | `api/artifacts.test.ts`: "stores a streamed upload under the sha256 of its bytes and downloads the same bytes", "detects the type of an uploaded image and lets a job read it as an input", "refuses an empty upload with a structured 400" |
| An upload over the limit is refused with 413 whether it declares its size or not, and nothing is stored; the upload handler passes the request stream to `putArtifact` and the download handler pipes the stored file to the response, neither buffering the body whole. | MOCK-VERIFIED | `api/artifacts.test.ts`: "refuses an upload over the limit with 413 when it declares its size, and when it does not, storing nothing"; `uploadArtifact` and `downloadArtifact` in `api/routes.ts` |
| A completed job's receipt and output are retrievable by id after the submitting connection closed, and unknown ids are structured 404s. | MOCK-VERIFIED | `api/contract.test.ts`: "reads a completed job's receipt by job and by execution id, and downloads its output by hash", "answers an unknown receipt, a job without a receipt, and an unknown artifact with structured 404s" |
| The server keeps serving after a client drops mid-body, mid-upload and mid-download. | MOCK-VERIFIED | `api/robustness.test.ts`: "keeps serving after a client drops mid-request body and mid-upload", "keeps serving after a client drops mid-download" |

#### AC-13: the SDK package

| Claim | Tag | Evidence |
| --- | --- | --- |
| Against a runtime spawned from the built CLI, the SDK submits a mock image job, waits for it, downloads its artifact and reads its receipt both ways, uploads and downloads bytes, and walks the job list. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "submits an image job on the mock provider, waits for it, downloads its artifact and reads its receipt both ways", "uploads bytes as a stream and downloads the same bytes by their hash", "walks every job with jobs.list pages smaller than the job count, each job once" |
| Against the CLI's runtime fixture on the fake provider network, `jobs.cancel` cancels a running job and `jobs.wait` sees it end cancelled, and `jobs.wait` rejects with `TIMEOUT` while the job keeps running. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "cancels a running job with jobs.cancel and waits for it to end cancelled", "rejects jobs.wait with TIMEOUT when the job does not end in time, and the job keeps running" |
| `jobs.subscribe` resumes after a dropped stream (see AC-3). | MOCK-VERIFIED | `packages/sdk/src/subscribe.test.ts`: "after the stream is cut (%s) mid-job, yields every event exactly once through the terminal event" |
| Typed errors carry `code` and the HTTP status for a 401, a policy refusal, and an error body that is not JSON. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "throws a VibeFrameApiError with status 401 and a code for a wrong or missing token", "throws POLICY_DENIED with status 403 and data.rule for a policy refusal, and creates no job", "throws a typed error with the status for an error body that is not JSON" |
| The package has no dependencies, and no source file outside the tests imports the CLI or the providers; its built output imports neither. | UNIT-VERIFIED | `packages/sdk/src/client.test.ts`: "has no dependencies, and no source file outside the tests imports the CLI or the providers"; the planner's `sdk has no runtime dependency on the cli or providers` check over `packages/sdk/dist` |

#### AC-14: the CLI targets a runtime by URL

| Claim | Tag | Evidence |
| --- | --- | --- |
| From the built CLI, with a runtime on state directory A and the calling processes' default state directory an empty B, `job submit --wait`, `inspect`, `list`, `events`, `cancel` and `retry` with the URL and token (flags, and once the environment variables) answer with the local path's JSON keys plus `runtimeUrl`, the jobs land in A, and B stays empty. | MOCK-VERIFIED | `api/cli-remote.test.ts`: "runs submit --wait, inspect, list, events, cancel and retry over HTTP with the local path's JSON keys; the jobs are in A and B stays empty" |
| A wrong token exits non-zero with `RUNTIME_UNAUTHORIZED` and submits nothing; `--runtime-url` with `--state-dir` is a usage error; a URL where nothing listens is `RUNTIME_NOT_RUNNING` naming it; `vibe schema job.submit` shows the options. | MOCK-VERIFIED | `api/cli-remote.test.ts`: "exits non-zero with RUNTIME_UNAUTHORIZED on stderr for a wrong token, and submits nothing", "refuses --runtime-url with --state-dir as a usage error, and answers RUNTIME_NOT_RUNNING naming a URL where nothing listens", "shows the runtime URL and token options in vibe schema job.submit" |
| The client rebuilds the runtime's structured errors, and the executors give the same result keys over the URL as through the state directory, with no `runtimeUrl` without a URL. | MOCK-VERIFIED | `api/client.test.ts`: "returns the body of a served route, and rebuilds the structured error of a refusal", "answers RUNTIME_NOT_RUNNING naming the URL when nothing listens, and USAGE_ERROR for a URL that is not http", "answers RUNTIME_PROTOCOL_ERROR when the answer is not JSON or an error carries no structured error", "give the same result keys over the URL as through the state directory, plus runtimeUrl; without a URL there is none" |

#### AC-15: no execution logic in handlers

| Claim | Tag | Evidence |
| --- | --- | --- |
| The API modules import no provider adapter and never call `evaluatePolicy`, a state transition or a reservation; handlers call the contract, engine, store, orchestrator and artifact store. | UNIT-VERIFIED | `grep -rEn 'evaluatePolicy\|\.transition\(\|@vibeframe/ai-providers' packages/cli/src/api --include='*.ts' --exclude='*.test.ts'` matches nothing (the planner's `api modules contain no execution logic imports` check); the imports of `api/routes.ts` and `api/server.ts` |
| Workflow execute over HTTP goes through the M4 orchestrator, and its step jobs are `http` jobs. | MOCK-VERIFIED | `api/contract.test.ts`: "executes a workflow in the runtime's orchestrator (201) and reads the run back completed with its receipt" |

#### AC-16: nothing built in M1 to M4 regresses

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every command path listed before M5 is still listed. | LOCAL-INTEGRATION-VERIFIED | `commands/cli-compat.test.ts`: "still lists every baseline command path" |
| The `--describe` schemas of `vibe job submit`, `inspect`, `list`, `cancel`, `retry`, `events` and `vibe runtime start` gain the new options and lose nothing. | LOCAL-INTEGRATION-VERIFIED | `commands/envelope-snapshots.test.ts`: the cases its "CLI --describe schemas (drift detection)" block generates for those commands; their snapshots in `commands/__snapshots__/envelope-snapshots.test.ts.snap` gained lines and none was removed (commit `c1e5c8d`) |
| An approval over MCP is still refused with `APPROVAL_NOT_ALLOWED`, leaving the job waiting with nothing sent, while the CLI and HTTP may approve (HTTP recorded as `approvedBy.via: "http"`). | MOCK-VERIFIED | `runtime/approval.network.test.ts`: "refuses an approval from an agent (via mcp) with APPROVAL_NOT_ALLOWED, leaving the job waiting with nothing sent"; `runtime/engine.http.test.ts`: "still refuses an approval from an agent over mcp with APPROVAL_NOT_ALLOWED, leaving the job waiting", "approves over http, recording approvedBy.via http, and delivers the result into the allowed root" |
| A version 3 journal migrates to version 4 by the identity, its jobs unchanged. | UNIT-VERIFIED | `jobs/store.test.ts`: "is reached from 3 by an identity migration that names the http origin and the correlation id", "migrates a hand-written schema version 3 journal to the current version on open, its jobs unchanged" (its name said version 4 until M6 moved the store to schema 5, and version 5 until M7 moved it to schema 6) |
| No M1 to M4 assertion was removed or loosened. | UNVERIFIED | The only M1 to M4 test lines M5 changed are the two `STORE_SCHEMA_VERSION` expectations in `jobs/workflow-store.test.ts` (3 to 4); the tester reads `git diff bf7ec34..HEAD -- '*.test.ts'` and runs the suite |

#### AC-17 to AC-19: project checks, documents and a fresh clone

| Item | Claim | Tag | Evidence |
| --- | --- | --- | --- |
| AC-17 | `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check`, `pnpm agent-sync:check` and `bash scripts/sync-counts.sh --check` exit 0. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |
| AC-18 | ADR 0006, this section, the M5 slice of the migration plan and the execution API page match the implementation, use one sentence per line and no em dash, and claim no live-provider or remote-host verification; the guide is linked from `docs/docs.json`. | UNVERIFIED | No test covers documents; every test name above can be checked with `grep -F` in its file |
| AC-19 | After `pnpm install --frozen-lockfile` in a fresh clone, the build and the tests pass with the SDK package and the committed lockfile. | UNVERIFIED | The tester's fresh-clone run |

### Other claims in ADR 0006

| Claim | Tag | Evidence |
| --- | --- | --- |
| An oversized JSON body, declared or streamed, is a structured 413; malformed JSON, a non-object body and a missing body are structured 400s; a handler that throws is a structured 500; the server keeps serving after each. | MOCK-VERIFIED | `api/robustness.test.ts`: "answers an oversized JSON body with a structured 413 whether it declared its length or streamed it, and keeps serving", "answers malformed JSON, a non-object body and a missing body with a structured 400, and keeps serving", "answers a handler that throws with a structured 500 and keeps serving" |
| An `http` write is confined to the root that allowed it, and its take records the API (`POST /v1/jobs`). | UNIT-VERIFIED | `execution/execute.http.test.ts`: "confines an http write to the root that allowed it and labels its takes as the API" |
| Import by path answers a missing file and a directory inside a root with 400, and needs exactly one of `path` and `url`. | MOCK-VERIFIED | `api/import.test.ts`: "answers a missing file inside a root with 400, and a directory with 400", "needs exactly one of path and url" |
| An agent running as the operator's user can read the approval token file, as it can run `vibe job approve`. | UNVERIFIED | Known limit, recorded in ADR 0006 and the guide; the token file is the boundary, not the process |
| On a non-loopback bind the API is plain HTTP, and the token crosses the network in clear text without TLS in front. | UNVERIFIED | Known limit, recorded in ADR 0006 and the guide; no remote host was used |
| The API, the SDK and `--runtime-url` work against a runtime on another machine. | UNVERIFIED | Every test binds loopback on one machine |

### Fixes after the M5 gate

The commit security review found three gaps while M5 was built, and the user decided after the gate that approving over HTTP takes a credential of its own; a fourth review then found that an allowed root around the state directory exposed that credential.
Each row has a test that fails on the gated code and passes now.

| Claim | Tag | Evidence |
| --- | --- | --- |
| A request carrying an `Origin` header is refused with 403 `ORIGIN_NOT_ALLOWED` on every route, with or without the token, and nothing runs. | MOCK-VERIFIED | `api/auth.test.ts`: "refuses any request that carries an Origin header, with or without the token, and runs nothing" |
| With authentication off, a `Host` that is not a loopback name (DNS rebinding) is refused with 403 `HOST_NOT_ALLOWED`, and loopback Hosts are served. | MOCK-VERIFIED | `api/auth.test.ts`: "with authentication off, refuses a Host that is not a loopback name (DNS rebinding) and serves loopback Hosts" |
| A JSON body sent as `text/plain`, as a form or with no media type is refused with 415 `UNSUPPORTED_MEDIA_TYPE`, and nothing runs. | MOCK-VERIFIED | `api/auth.test.ts`: "refuses a JSON body sent as text/plain, as a form or with no media type, the shape of a cross-site post, and runs nothing" |
| `$VIBEFRAME_RUNTIME_TOKEN` is sent only to `$VIBEFRAME_RUNTIME_URL`; a URL from `--runtime-url` receives no token unless `--runtime-token` gives one, and the refusal names that flag. | LOCAL-INTEGRATION-VERIFIED | `api/cli-remote.test.ts`: "sends $VIBEFRAME_RUNTIME_TOKEN only to $VIBEFRAME_RUNTIME_URL: a URL from --runtime-url gets no token unless --runtime-token gives one" |
| The SSRF guard refuses `192.0.0.0/24`, the three documentation ranges, `198.18.0.0/15`, `2001:db8::/32`, `100::/64`, and refuses 6to4, Teredo and local-use NAT64 addresses whole. | UNIT-VERIFIED | `api/ssrf.test.ts`: "blocks the special-purpose IPv4 ranges and the IPv6 tunnels and translations that can carry a private address" |
| The approve route takes only the approval token: the API token is 403 `APPROVAL_NOT_ALLOWED` with the job left waiting and nothing sent, and the approval token is 401 on every other route. | MOCK-VERIFIED | `api/contract.test.ts`: "approves a job only with the approval token, recorded as approved via http; a job that does not wait is a 409" |
| With authentication off, nothing approves over HTTP. | MOCK-VERIFIED | `api/contract.test.ts`: "refuses every approval over HTTP when authentication is off, leaving the job waiting with nothing sent" |
| The approval token is a second owner-only file, reused across restarts, taken from `VIBEFRAME_API_APPROVAL_TOKEN` first, never equal to the API token, and absent with authentication off. | LOCAL-INTEGRATION-VERIFIED | `api/auth.test.ts`: "generates a second owner-only token file, never equal to the API token, and reuses it after a restart", "takes the approval token from VIBEFRAME_API_APPROVAL_TOKEN over the file", "refuses an approval token equal to the API token, releasing the lock", "has no approval token with authentication off" |
| An allowed root that holds the state directory or a token file, or lies inside the state directory, is refused at start with the lock released, so no caller can import a token file through it. | LOCAL-INTEGRATION-VERIFIED | `api/auth.test.ts`: "refuses an allowed root that holds the state directory or a token file, or lies inside the state directory, releasing the lock" |
| The SDK sends the approval token from `jobs.approve` only, and a client without it is refused. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "sends the approval token with jobs.approve only, and the API token with everything else", "is refused with APPROVAL_NOT_ALLOWED when jobs.approve sends the API token" |

### Keyless command sequence

[The execution API page](../execution-api.md) is the keyless sequence for M5: it starts a runtime on a scratch state directory, calls every route family with `curl`, shows the three refusals, runs the SDK example and drives the job commands by URL, all on the mock provider with no key and no network beyond loopback.

### Not built in M5

These are out of scope for M5 and are not claimed anywhere above:

- TLS termination, multiple users, scopes beyond the API token and the approval token, rate limiting, CORS and browser clients;
- webhooks or callbacks, a WebSocket transport, and event streams for workflow runs or for all jobs;
- HTTP routes for workflow resume, approve or reject, for job reject, and for the policy and budget;
- new MCP tools, or routing the MCP server and commands other than the six `vibe job` commands through HTTP;
- removing the newline-delimited loopback transport;
- SDKs in other languages, a client generated from the OpenAPI document, and publishing the SDK;
- the caller context block for integrations beyond a correlation id;
- artifact retention and cleanup;
- live paid provider runs and verification against a real remote host.

## M6: Caller context, runtime identity and remote operation

This section maps every M6 done-when item (AC-1 to AC-22) to the tests that cover it.
It was written on 2026-12-13 against commit `e2be790` (`feat: add the Eikonexus integration example client with process tests and receipt fixtures`).
The design and its reasons are in [ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md); the M6 slice of [the migration plan](migration-plan.md) says what moved and what stayed; the integration guide is [the Eikonexus integration page](../integrations/eikonexus.md), and the API guide [the execution API page](../execution-api.md).

The tags are the ones defined above, used as M5 used them:

- A test that serves the API on a loopback socket in the test process and runs jobs on the mock provider or the fake provider network is MOCK-VERIFIED.
- A test of pure logic, or of committed files against a schema, with no socket is UNIT-VERIFIED.
- A test that runs the runtime as its own OS process (the built CLI, or the runtime fixture on the fake provider network) and its clients as other OS processes is LOCAL-INTEGRATION-VERIFIED.
  This is the local verification of remote operation: a runtime in a separate process with separate state and working directories on one machine, reached over loopback (over `127.0.0.1` when it binds `0.0.0.0`).
  It is not verification against a runtime on a real remote host, which is UNVERIFIED wherever it is claimed below.

No claim here uses a remote-runtime or live-provider verification tag; this ledger defines none.
Test names are quoted exactly as they appear in the test files, so each one can be found with `grep -F` in the file named beside it.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M6, and the real Eikonexus application has not been integrated.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| Route body member | `POST /v1/jobs` `caller: {application?, correlationId?, externalProjectRef?}` | `callerContext()` in `api/routes.ts`, then `engine.submit({ caller })` |
| Route query parameter | `GET /v1/jobs?correlationId=<id>` | `parseJobsQuery()`, `store.listJobs({ correlationId })` |
| Route members | `caller` on `Job` and on every `JobEvent` (SSE, resume, JSON list); `runtimeId` on `GET /v1/health` | `jobEvents()`, `eventFrame()`, the health handler |
| Receipt members | `caller` and `runtime: {id}` on job receipts, optional in `receipt.schema.json` (still `"1"`) | `buildReceipt(..., { jobId, caller, runtimeId })` through `receiptOptions()` in `runtime/engine.ts` |
| State file | `<state-dir>/runtime-id` | `ensureRuntimeId()`, `readRuntimeId()` in `jobs/paths.ts` |
| Store | schema 5 (`from: 4` identity migration), optional `Job.caller` | `jobs/store.ts` |
| Runtime output | `runtimeId` in the ready line of `vibe runtime start` and in `vibe runtime status --json` | `startRuntime()`, `executeRuntimeStatus()` |
| Job options | `vibe job submit\|inspect\|list\|events\|cancel\|retry --runtime-profile <name>`, or `VIBEFRAME_RUNTIME_PROFILE` | `runtimeTarget()` in `commands/job.ts`, `resolveRuntimeProfile()` in `config/runtime-profiles.ts` |
| Job options | `vibe job submit --caller-application <name> --caller-correlation-id <id> --caller-project-ref <ref>`; `vibe job list --correlation-id <id>` | `executeJobSubmit({ caller })`, `executeJobList({ correlationId })` |
| User config | `runtimes.<name>: {url, tokenEnv \| tokenFile}` in `config.yaml` | `VibeConfig.runtimes`, `RuntimeProfile` in `config/schema.ts` |
| SDK | `jobs.submit({ caller })`, `jobs.list({ correlationId })`, `health().runtimeId`, `caller` on `Job`, `JobEvent` and `Receipt`, `runtime` on `Receipt` | `packages/sdk/src/client.ts`, `packages/sdk/src/types.ts` |
| Example | `examples/eikonexus-integration/` (`client.mjs run\|leave\|collect\|check-receipt`, `api.mjs`, `receipt.mjs`) | the HTTP API only |
| Fixtures | `packages/cli/src/execution/fixtures/receipts/` (`completed.json`, `failed.json`, `pre-m6.json`, `newer-major.json`) | `execution/receipt-compat.test.ts` |

- M6 adds no route, no command path and no MCP tool.
- The OpenAPI document `packages/cli/schemas/api/openapi.json` is regenerated with `pnpm gen:openapi`, and `docs/cli-reference.md` with `pnpm gen:reference`.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/`, `examples/` or `docs/`.

#### AC-1: caller context on submission

| Claim | Tag | Evidence |
| --- | --- | --- |
| A `caller` with spaces, non-ASCII, path-like and URL-like values is stored and returned byte for byte by the submit answer, `GET /v1/jobs/{id}` and `GET /v1/jobs`. | MOCK-VERIFIED | `api/caller.test.ts`: "stores the caller object and returns it byte-for-byte from the submit answer, the job and the listing" |
| A `caller` that is not an object, a non-string, empty or over-long member, and an unknown member are each a structured 400, and the job count is unchanged. | MOCK-VERIFIED | `api/caller.test.ts`: "refuses an invalid caller with a structured 400 and creates no job" |
| A submission without `caller`, and one with only the top-level `correlationId`, still succeed. | MOCK-VERIFIED | `api/caller.test.ts`: "still accepts the M5 forms: no caller, and a top-level correlationId alone" |
| The top-level `correlationId` is an alias: the same value in both is accepted, different values are a 400. | MOCK-VERIFIED | `api/caller.test.ts`: "treats the top-level correlationId as an alias: the same value in both is accepted, different values are a 400" |
| The guide's `curl` sequence shows the same caller object in the job and in the listing. | UNVERIFIED | The tester runs [the integration page](../integrations/eikonexus.md#submit-a-job-with-caller-context); its examples were captured from one local run, which this ledger does not record as a result |

#### AC-2: listing by correlation id

| Claim | Tag | Evidence |
| --- | --- | --- |
| `GET /v1/jobs?correlationId=` returns exactly the matching jobs (several when they share it, none for an unknown value), composes with `state`, `limit` and `cursor`, and matches both submission forms. | MOCK-VERIFIED | `api/caller.test.ts`: "returns exactly the matching jobs, none for an unknown id, and composes with state, limit and cursor" |
| The store keeps the caller context through close and reopen, outside the request hash, and lists by correlation id. | UNIT-VERIFIED | `jobs/store.test.ts`: "keeps a job's caller context verbatim through close and reopen, outside the request hash, and lists by correlation id" |
| The parameter, `caller` and `runtimeId` are declared in the committed OpenAPI document, which equals what the generator renders from the served routes. | MOCK-VERIFIED | `api/openapi.test.ts`: "is what pnpm gen:openapi renders from the route table (run it after changing a route)", "documents every route in the table and nothing else"; the planner's `openapi declares caller, the correlation filter and the health identity` check |

#### AC-3: caller context on events

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every SSE frame of a job submitted with caller context carries it, live and replayed, and so do the JSON event list and the frames after a resume with `Last-Event-ID`; a job without caller context has none on its events. | MOCK-VERIFIED | `api/caller.test.ts`: "attaches the caller to every SSE frame (live and replayed), to the JSON list, and to the frames after a resume", "sends no caller on the events of a job submitted without one" |
| `curl -N` on the events of a job submitted with caller context shows it on every frame. | UNVERIFIED | The tester runs [the integration page](../integrations/eikonexus.md#events-and-resume) |

#### AC-4: caller context and runtime identity on receipts

| Claim | Tag | Evidence |
| --- | --- | --- |
| A completed and a failed job each have a receipt, from both receipt routes, whose `caller` deep-equals and byte-equals what was submitted and whose `runtime.id` equals `runtimeId` from `GET /v1/health`, and each validates with Ajv against the committed schema; a job without caller context has `runtime` and no `caller`. | MOCK-VERIFIED | `api/caller.test.ts`: "carries the caller verbatim and the runtime id from health, for a completed and a failed job, valid against the schema" |

#### AC-5: caller context is opaque

| Claim | Tag | Evidence |
| --- | --- | --- |
| Two otherwise identical mock jobs, one with path-like caller values, get the same decision, estimate and output sha256, and no file or directory under the state directory is named after a caller value. | MOCK-VERIFIED | `api/caller.test.ts`: "gives the same decision, estimate and output with and without path-like caller values, and names no file after them" |
| No runtime code branches on, parses, or builds a path, URL or provider parameter from a caller value. | UNVERIFIED | Code reading of `git grep -n caller -- packages/cli/src`: the values are validated by `callerContextProblem()` in `execution/contract.ts` (called from `api/routes.ts`, `runtime/runtime.ts` and `runtime/executors.ts`), stored (`submit` in `jobs/store.ts`), compared by equality (`listJobs` in `jobs/store.ts`, `passes()` in `runtime/executors.ts`) and copied (`jobEvents()`, `eventFrame()`, `buildReceipt()`, `printJob()`); no test asserts the absence of other uses |

#### AC-6: a stable runtime identity

| Claim | Tag | Evidence |
| --- | --- | --- |
| From the built CLI as separate processes, `GET /v1/health`, `vibe runtime status --json` and the ready line report the same id; it is unchanged after a stop and a start on the same state directory, status reports it while no runtime runs, a second state directory reports another id, and the id opens no route. | LOCAL-INTEGRATION-VERIFIED | `runtime/identity.process.test.ts`: "is the same in health, runtime status and the ready line, survives a restart, and differs for another state directory" |

#### AC-7: schemas and compatibility

| Claim | Tag | Evidence |
| --- | --- | --- |
| The receipt schema declares `caller` and `runtime` as optional members and refuses malformed ones; a synchronous receipt carries neither. | UNIT-VERIFIED | `execution/schemas.test.ts`: "validate a job receipt carrying caller context and the runtime identity, and reject malformed ones"; the planner's `receipt schema declares caller and runtime as optional` check |
| A receipt without them (the shape of M1 to M5) still validates. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "the current fixtures validate against the committed receipt schema (Ajv 2020, strict)" (`pre-m6.json` is one of them) |
| A version 4 journal opens with its jobs unchanged and is migrated to version 5 by an identity migration that names the caller context; a version 3 journal reaches version 5. | UNIT-VERIFIED | `jobs/store.test.ts`: "is reached from 4 by an identity migration that names the caller context", "opens a hand-written schema version 4 journal with its jobs unchanged, and migrates it to the current version", "migrates a hand-written schema version 3 journal to the current version on open, its jobs unchanged" (both names said version 5 until M7 moved the store to schema 6) |
| The OpenAPI document matches the routes. | MOCK-VERIFIED | `api/openapi.test.ts`: "is what pnpm gen:openapi renders from the route table (run it after changing a route)", "documents only method and path pairs the server serves: none is a route 404 or a 405 with a valid token" |
| Against a runtime spawned from the built CLI, the SDK submits with `caller`, reads it back from the job, its events and its receipt, lists by correlation id, and reads `runtimeId` from health. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "submits with caller context, reads it back from the job, its events and its receipt, lists by correlation id, and reads the runtime id from health" |
| `pnpm gen:openapi:check` and `pnpm typecheck` exit 0. | UNVERIFIED | The tester's gate checks; this ledger records no result |

#### AC-8: receipt fixtures and an unknown major

| Claim | Tag | Evidence |
| --- | --- | --- |
| A completed and a failed receipt with caller context and runtime identity, one without them, and a newer major are committed. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "are all committed: a completed and a failed receipt with caller and runtime, one without them, and a newer major" |
| The current fixtures validate with Ajv 2020 strict, and the newer-major fixture fails on `schemaVersion` alone. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "the current fixtures validate against the committed receipt schema (Ajv 2020, strict)", "the newer-major fixture fails validation on schemaVersion alone" |
| The fixtures are real output: a receipt produced now by a runtime has the members of the committed fixture of its kind. | MOCK-VERIFIED | `execution/receipt-compat.test.ts`: "a receipt produced now has the members of the committed fixture of its kind" |
| The example client's `check-receipt`, run as its own process, refuses the newer major with a non-zero exit and a message naming both versions, and accepts the current fixtures. | LOCAL-INTEGRATION-VERIFIED | `execution/receipt-compat.test.ts`: "the example client's check-receipt refuses the newer major naming both versions, and accepts the current ones" |

#### AC-9: the example client's whole flow

| Claim | Tag | Evidence |
| --- | --- | --- |
| With the runtime fixture as its own process and the client as another, run from a fresh empty directory, `run` exits 0 and reports discover, estimate, upload, submit with caller context, follow, approve, resume, cancel, receipt, download and correlate; the approved job has `approvedBy.via: "http"`, the second job is `cancelled`, and the downloaded file's sha256 equals the receipt's output. | LOCAL-INTEGRATION-VERIFIED | `api/example-client.process.test.ts`: "runs the whole flow against a separate runtime: discover, estimate, upload, submit, follow, approve, cancel, download, receipt, correlate" |
| With a wrong token the client exits non-zero, prints `RUNTIME_UNAUTHORIZED` and writes nothing. | LOCAL-INTEGRATION-VERIFIED | `api/example-client.process.test.ts`: "runs the whole flow against a separate runtime: discover, estimate, upload, submit, follow, approve, cancel, download, receipt, correlate" |
| The README's run commands give the same output. | UNVERIFIED | The tester follows `examples/eikonexus-integration/README.md` |

#### AC-10: the example client is independent of VibeFrame internals

| Claim | Tag | Evidence |
| --- | --- | --- |
| Its files import only `node:` built-ins and each other, there is no dependency to install, and no file names a path under `packages/`. | UNIT-VERIFIED | `api/example-client.process.test.ts`: "imports only Node built-ins and its own files, and has no dependency to install"; the planner's `example client imports only node built-ins and its own files` check |
| The flow runs from a copy of the directory placed in a temp root outside the repository. | LOCAL-INTEGRATION-VERIFIED | `api/example-client.process.test.ts`: "runs from a copy outside the repository, in roots of its own" |

#### AC-11: a client that leaves, and a fresh one that collects

| Claim | Tag | Evidence |
| --- | --- | --- |
| A `leave` process submits, approves and exits 0 while its job is held in `waiting_external` (asserted before the gate opens); after the gate opens, a fresh `collect` process given only the URL, the API token and the correlation id finds the job by listing, waits for it, downloads the artifact with the job's hash and prints a receipt whose correlation id matches. | LOCAL-INTEGRATION-VERIFIED | `api/example-client.process.test.ts`: "keeps a job running after its client leaves, and a fresh client collects it by correlation id alone" |

#### AC-12: no shared filesystem

| Claim | Tag | Evidence |
| --- | --- | --- |
| The runtime and the client have separate temp roots, the runtime its own state and working directories and no `--api-allow-root`, and the client only the URL and tokens; no submitted param and no `cwd` names a client directory, the input is in the runtime's artifact store, the client's directory holds only the download, and the runtime's root holds no client file. | LOCAL-INTEGRATION-VERIFIED | `api/example-client.process.test.ts`: "runs from a copy outside the repository, in roots of its own", "runs the whole flow against a separate runtime: discover, estimate, upload, submit, follow, approve, cancel, download, receipt, correlate", "keeps a job running after its client leaves, and a fresh client collects it by correlation id alone" |

#### AC-13: remote profile selection

| Claim | Tag | Evidence |
| --- | --- | --- |
| From the built CLI, with two runtimes as separate processes and two profiles, `submit`, `inspect`, `list`, `events`, `cancel` and `retry` reach the selected runtime by `--runtime-profile` and by `$VIBEFRAME_RUNTIME_PROFILE`, the job lands only in that runtime's store, and the caller's own state directory stays empty. | LOCAL-INTEGRATION-VERIFIED | `api/cli-profiles.test.ts`: "reaches the selected runtime with submit, inspect, list, events, cancel and retry, by flag and by $VIBEFRAME_RUNTIME_PROFILE" |
| A profile's token reaches only its URL: a recording server receives its own profile's token and never `--runtime-token`, `$VIBEFRAME_RUNTIME_TOKEN` or another profile's token. | LOCAL-INTEGRATION-VERIFIED | `api/cli-profiles.test.ts`: "sends a profile's token only to its URL, and --runtime-token, $VIBEFRAME_RUNTIME_TOKEN and other profiles' tokens never to it" |
| An unknown profile, a profile with `--runtime-url` or `--state-dir`, and two environment selectors are structured usage errors that send no request. | LOCAL-INTEGRATION-VERIFIED | `api/cli-profiles.test.ts`: "refuses an unknown profile, a profile with --runtime-url or --state-dir, and two environment selectors, as usage errors that send nothing" |
| No token text appears in any command's stdout or stderr. | LOCAL-INTEGRATION-VERIFIED | `api/cli-profiles.test.ts`: "prints no token in any command's stdout or stderr" |
| A profile's token comes from `tokenEnv` at call time or an owner-only `tokenFile`; both sources, an inline token or other unknown field, a bad URL, an unset variable, and a missing, empty, directory or group- or world-readable file are refused. | UNIT-VERIFIED | `config/runtime-profiles.test.ts`: "reads the token from tokenEnv at call time", "reads the token from an owner-only tokenFile, absolute or relative to the config directory", "gives a profile without a token source no token", "refuses an unknown profile and names the defined ones", "refuses both token sources, an unknown field such as an inline token, and a missing or bad url", "refuses a tokenEnv that is not set, and does not fall back to anything else", "refuses a token file that is group or world readable, without reading it", "refuses a missing token file, a directory, and an empty one" |
| `job list --help` shows the option, and `pnpm gen:reference:check` exits 0. | UNVERIFIED | The planner's `job commands offer the profile, caller and correlation options` check and the tester's gate; this ledger records no result |

#### AC-14: a runtime bound to a non-loopback address

| Claim | Tag | Evidence |
| --- | --- | --- |
| The built CLI started with `--api-host 0.0.0.0` and both tokens from the environment, called over `127.0.0.1`, answers 200 with the API token, 401 without it, with a wrong one and with the approval token off the approve route, and 403 `APPROVAL_NOT_ALLOWED` for an approval with the API token, the job left waiting; the approval token approves. | LOCAL-INTEGRATION-VERIFIED | `api/remote-bind.process.test.ts`: "serves the API token over 127.0.0.1, refuses requests without it with 401, and refuses approval with the API token with 403" |
| With `--api-no-auth` on `0.0.0.0` it still refuses to start with `API_BIND_UNSAFE`, also with both tokens in the environment. | LOCAL-INTEGRATION-VERIFIED | `api/remote-bind.process.test.ts`: "still refuses to start with --api-no-auth on 0.0.0.0 (API_BIND_UNSAFE), with both tokens in the environment"; the M5 test `api/process.test.ts`: "refuses a non-loopback --api-host with --api-no-auth: exit non-zero, API_BIND_UNSAFE, nothing listening and no lock" already covered the refusal without tokens in the environment |
| The same holds for a runtime on a real remote host, reached over a real network. | REMOTE-HOST-VERIFIED | Run on 2026-12-13, with the built CLI installed from its npm tarball on a second Mac and started there bound to its Tailscale address, and the clients on this machine reaching it over Tailscale, keyless and on the mock provider only: no token 401, an `Origin` header 403, the API token refused on approve with `APPROVAL_NOT_ALLOWED`, both token files mode 0600 and neither token in the ready line |

#### AC-15 and AC-16: the integration guide and remote operation

| Claim | Tag | Evidence |
| --- | --- | --- |
| `docs/integrations/eikonexus.md` covers the ownership boundary, authentication, discovery, estimate, submission with caller context, correlation and replay, events, artifact transfer, receipts, errors and compatibility, states that the real application has not been integrated and that no remote host was used, is listed in `docs/docs.json`, and links both ways with `docs/execution-api.md`. | UNVERIFIED | No test covers documents; the planner's `integration guide exists, is listed and states the limits` check |
| Its examples are real answers: they were captured from the page's command sequence against a runtime and the fixture started as the page describes, on one machine. | UNVERIFIED | The tester reruns the sequence; this ledger records no run result |
| Remote operation is documented: tokens on the runtime host and the client, runtime profiles, artifact transfer, a private network or VPN over a public bind, TLS in front of plain HTTP off loopback, and the host asleep or powered off. | UNVERIFIED | [Remote operation](../integrations/eikonexus.md#remote-operation) and [the execution API page's security section](../execution-api.md#security); no test covers documents |
| On a restart on the same state directory, recovery leaves the job states the guide lists: a waiting provider job is polled and completed without a second submit, a local job cut off in `running` fails with `RUNTIME_INTERRUPTED`, and a paid call cut off is `unknown_external_state`. | MOCK-VERIFIED | M2's `runtime/process-recovery.network.test.ts`: "loses no job, never resubmits, and completes the waiting video job by polling after the restart"; `runtime/engine.test.ts`: "fails a job interrupted in running with RUNTIME_INTERRUPTED after a crash"; `runtime/recovery.network.test.ts`: "leaves a submit the provider accepted before its handle was stored in unknown_external_state" |
| A job in `waiting_approval` keeps waiting across a restart, and a runtime on a host that wakes from sleep carries on polling without a recovery pass. | UNVERIFIED | Code reading of `recover()` in `runtime/engine.ts` (it touches no `waiting_approval` job); no test stops a runtime with a job waiting for approval, and no test suspends a host |
| Remote operation works against a runtime on a real remote host, over a real private network, VPN or TLS proxy. | REMOTE-HOST-VERIFIED | Run on 2026-12-13, with the built CLI installed from its npm tarball on a second Mac and started there bound to its Tailscale address, and the clients on this machine reaching it over Tailscale, keyless and on the mock provider only: `vibe job submit --runtime-url --wait` completed; a job submitted with caller context by one process and found by correlation id from another directory carried the caller and the runtime id in its receipt; its download matched the receipt's sha256; events resumed from `Last-Event-ID` without gaps or duplicates; outputs stayed in the runtime's own workspaces. A VPN other than Tailscale and a TLS proxy were not tried. |

#### AC-17: this section

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every claim above has exactly one tag and the test names behind it, each found with `grep -F` in its file; remote-operation claims are tagged as local separate-process verification, real remote-host verification is UNVERIFIED, and no test count or suite result is recorded. | UNVERIFIED | No test covers documents; the judge reads this section |

#### AC-18: the application name stays out of the product

| Claim | Tag | Evidence |
| --- | --- | --- |
| The name appears only under `docs/`, `examples/`, Markdown files, tests and test fixtures: no non-test file under `packages/*/src`, `packages/cli/schemas`, `scripts` or `apps`, and not in the generated OpenAPI document or CLI reference; nothing depends on or points into the Eikonexus or Eidorythm repositories. | UNVERIFIED | The planner's `application name only in docs, examples and tests` check and `git grep -il eikonexus`; this ledger records no result |

#### AC-19: project checks

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check`, `pnpm gen:openapi:check`, `pnpm agent-sync:check` and `bash scripts/sync-counts.sh --check` exit 0. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |

#### AC-20: nothing built in M1 to M5 regresses

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every command path listed before M6 is still listed. | LOCAL-INTEGRATION-VERIFIED | `commands/cli-compat.test.ts`: "still lists every baseline command path" |
| The M5 SDK example still runs end to end. | MOCK-VERIFIED | `packages/sdk/src/example.test.ts`: "generates an image on the mock provider, downloads it and prints the completed receipt" |
| The `--describe` schemas of the six `vibe job` commands gain the new options and lose none. | LOCAL-INTEGRATION-VERIFIED | `commands/envelope-snapshots.test.ts`: the cases its "CLI --describe schemas (drift detection)" block generates; their snapshots in `commands/__snapshots__/envelope-snapshots.test.ts.snap` gained the new options, and the only lines removed are the descriptions of `--runtime-url`, `--runtime-token` and `job list` that now name the profile (commit `34d5e3e`) |
| No M1 to M5 assertion was removed or loosened. | UNVERIFIED | The only earlier test lines M6 changed are the `STORE_SCHEMA_VERSION` and journal header expectations in `jobs/workflow-store.test.ts` and in the schema 4 block of `jobs/store.test.ts` (4 to 5), and that block's test name; the tester reads `git diff ca59923..HEAD -- '*.test.ts' '*.snap'` and runs the suite |

#### AC-21: the ADR and the migration slice

| Claim | Tag | Evidence |
| --- | --- | --- |
| ADR 0007 records the caller context shape, bounds and alias rule, the runtime identity, the receipt schema evolution and version policy, and the profiles and token references, and the migration plan has an M6 slice. | UNVERIFIED | [ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md) and [the migration plan](migration-plan.md); no test covers documents |

#### AC-22: CLI convenience for remote use

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe job submit` attaches caller context with `--caller-application`, `--caller-correlation-id` and `--caller-project-ref`, and `vibe job list --correlation-id` filters by it, over a profile and on the local path. | LOCAL-INTEGRATION-VERIFIED | `api/cli-profiles.test.ts`: "reaches the selected runtime with submit, inspect, list, events, cancel and retry, by flag and by $VIBEFRAME_RUNTIME_PROFILE", "attaches caller context and lists by correlation id on the local path too" |
| The CLI uploads an input to and downloads an output from a runtime selected by URL or profile. | UNVERIFIED | Not built: no CLI upload or download command exists (see below) |

### Keyless command sequence

[The integration page](../integrations/eikonexus.md) is the keyless sequence for M6: it starts a runtime with `vibe runtime start` on a scratch state directory and the runtime fixture (a test-only entry point on the fake provider network), and with `curl`, the example client and the `vibe job` commands over two profiles it walks discovery, upload, estimate, submission with caller context, correlation, replay, events and resume, approval, cancel, leaving and collecting, download and receipts, with no key, no paid call and no network beyond loopback.
[The execution API page](../execution-api.md) shows the same additions in the M5 sequence, and `examples/eikonexus-integration/README.md` runs the example client.

### Not built in M6

These are out of scope for M6 and are not claimed anywhere above:

- the real Eikonexus integration: nothing in Eikonexus or Eidorythm was changed, read as a dependency or run against;
- CLI commands to upload an artifact to or download one from a runtime;
- creative project state in VibeFrame: project or asset registries, routes, quotas, budgets or views per application or project;
- caller context on workflow runs and on synchronous `vibe operation execute` receipts;
- an event stream across jobs or filtered by correlation id, webhooks and callbacks, and new HTTP routes for workflow approve, resume or reject;
- TLS termination, relays or tunnels, multiple users, scopes beyond the API and approval tokens, rate limiting, CORS and browser clients;
- capability-aware routing, outcome contracts, improvement loops, resource-aware concurrency and local execution adapters;
- clients in other languages, a client generated from the OpenAPI document, and publishing the SDK or the example;
- new MCP tools, signed receipts, provenance standards, and artifact retention and cleanup;
- verification against a real remote host or a live paid provider.

## M7: Routing, placement and local resources

This section maps every M7 done-when item (AC-1 to AC-15) to the tests that cover it.
It was written on 2026-12-13 against commit `7090475` (`feat: run image.generate on a configured local endpoint behind the image contract`).
The design and its reasons are in [ADR 0008](../adr/0008-routing-and-placement.md); the M7 slice of [the migration plan](migration-plan.md) says what moved and what stayed; the API guide is [the execution API page](../execution-api.md#route-by-constraints).

The tags are the ones defined above, used as M5 and M6 used them:

- A test of pure logic (the routing rules, the parser, the store, the state table, the concurrency formula), or of committed files against a schema, with no socket and no external tool is UNIT-VERIFIED.
- A test that runs the contract, the job engine or the API on a loopback socket in the test process against the fake provider network, the mock provider or a simulated local endpoint (a loopback server in the test process) is MOCK-VERIFIED.
- A test that runs real FFmpeg, ffprobe or the built CLI as its own process is LOCAL-INTEGRATION-VERIFIED.

Test names are quoted exactly as they appear in the test files, so each one can be found with `grep -F` in the file named beside it; for a parameterized test the quoted text is its template or the fixed part of it.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M7, and no real local model server was used.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| Request member | `routing: {policy?, prefer?, execution?, maxCostUsd?}` on every execution request (`request.schema.json` `$defs/routing`, contract version still `"1"`) | `parseRouting()`, `unlistedPreference()` in `execution/routing.ts`, from `checkRequest()` in `execution/execute.ts` |
| Decision | `routing` on validate and estimate results, `Job.routing`, `Receipt.routing` (`receipt.schema.json` `$defs/routingDecision`), `data.routing` of routing refusals | `decideRouting()` in `execution/routing.ts`, called once from `assess()` in `execution/execute.ts` |
| Error codes | `NO_ELIGIBLE_PROVIDER` and `PROVIDER_NOT_ELIGIBLE` (HTTP 422), `ROUTING_CHANGED` (job error) | `routingError()` in `commands/output.ts`, `routingRefusal()` in `execution/execute.ts`, `rerouted()` in `runtime/engine.ts`, `api/errors.ts` |
| CLI options | `vibe operation validate\|estimate\|execute` and `vibe job submit` `--routing <json> --routing-policy <policy> --prefer <providers> --execution <placement> --max-cost-usd <amount>` | `addRoutingOptions()`, `routingFromFlags()`, `routingLines()`, `exitWithRefusal()` in `commands/_shared/routing-options.ts` |
| MCP tool argument | `routing` on `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` | `routingSchema` in `tools/manifest/operation.ts`, the same executors |
| Route body member | `routing` on `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs`; `ValidatedOperation` and `OperationEstimate` components | `operationRequest()` in `api/routes.ts` |
| Route | `GET /v1/runtime/capabilities` (bearer) | `ctx.capabilities()` from `startRuntime()` |
| Job engine | routed jobs, the `routing_decided` and `routing_fallback` events, the gated `fallback` edge, `localConcurrency` | `recordRouting()`, `fallsBack()`, `fallBack()`, `dispatchCheck()`, `schedule()`, `runsLocally()` in `runtime/engine.ts`; `TRANSITIONS` and `GATED_REASONS` in `jobs/states.ts` |
| Store | schema 6 (`from: 5` identity migration), `JobRequest.routing`, `Job.routing`, `JobError.data`, the `releaseAndReserve` budget step | `jobs/store.ts` |
| Runtime options and output | `vibe runtime start --local-concurrency <n>`; `localConcurrency` in the ready line; `capabilities` in `vibe runtime status --json` and the `runtime_status` MCP tool | `resolveLocalConcurrency()`, `deriveLocalConcurrency()`, `detectLocalResources()` in `runtime/local-resources.ts`; `executeRuntimeStatus()` |
| Local endpoint | `VIBEFRAME_LOCAL_IMAGE_ENDPOINT`, `localEndpoints.image` in the user config; provider `local` of image.generate while configured | `execution/local-endpoints.ts`, `LOCAL_IMAGE_PROVIDER` in `execution/capabilities.ts`, `prepareLocalImage()` in `execution/execute.ts` |
| Provider adapter | `createLocalImageGenerator()` | `packages/ai-providers/src/local-image/local-image-generator.ts` |
| SDK | `routing` on `jobs.submit`, `operations.validate` and `operations.estimate`; `routing` on `Job` and `Receipt`; `runtimeCapabilities()` | `packages/sdk/src/client.ts`, `packages/sdk/src/types.ts` |
| Fixtures | `m7-routing.json` (a routed receipt with a fallback step), `pre-m7.json` (frozen, no `routing`) | `execution/receipt-compat.test.ts` |

- M7 adds one route and no command path and no MCP tool.
- The OpenAPI document `packages/cli/schemas/api/openapi.json` is regenerated with `pnpm gen:openapi`, and `docs/cli-reference.md` with `pnpm gen:reference`.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/` or `docs/`.

#### AC-1: cheapest selection with a full candidate list

| Claim | Tag | Evidence |
| --- | --- | --- |
| A constraint-only image.generate request under `cheapest`, with the three catalog image adapters keyed on the fake provider network at three different catalog prices, runs on the cheapest; its receipt lists every candidate with eligibility, reason code, location and catalog estimate, names the winner and the rule, and the only provider host that got a request is the winner's. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "runs a constraint-only request on the cheapest eligible provider and records every candidate on the receipt" |
| A candidate without a key is skipped with `missing_key` and the next cheapest runs. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "skips a provider with no key and runs the next cheapest" |
| The rule itself: the lowest estimate wins, a tie goes to the descriptor's order, an unpriced candidate ranks after every priced one, and every candidate keeps its reason. | UNIT-VERIFIED | `execution/routing.test.ts`: "cheapest picks the lowest estimate and lists every candidate with its reason", "cheapest breaks a tie by descriptor order", "cheapest ranks an unpriced candidate after every priced one, and runs it when it is the only one" |
| A routed receipt with its candidates and a fallback step is committed and validates. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "are all committed: a completed and a failed receipt with caller and runtime, one without them, a routed one, one from before routing, and a newer major" |

#### AC-2: an explicit choice is honored or refused, never replaced

| Claim | Tag | Evidence |
| --- | --- | --- |
| A named provider runs under `cheapest` even when a cheaper provider is eligible. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "runs the named provider under cheapest even when a cheaper one is eligible" |
| A named provider that cannot serve the request is refused by execute, validate and prepare alike, with its own error and reason, no provider request and no file: a missing key, an unsupported parameter, an unknown model, a retired model, a placement conflict (`PROVIDER_NOT_ELIGIBLE`), a price above `maxCostUsd` (`PROVIDER_NOT_ELIGIBLE`) and a policy refusal (`POLICY_DENIED` with its rule). | MOCK-VERIFIED | `execution/routing.network.test.ts`: "refuses a named provider with no key (missing_key)", "refuses a parameter the named provider does not take (unsupported_parameter)", "refuses an unknown model (unknown_model)", "refuses a retired model (retired_model)", "refuses a named cloud provider under local_only placement (PROVIDER_NOT_ELIGIBLE, placement)", "refuses a named provider priced above maxCostUsd (PROVIDER_NOT_ELIGIBLE, over_max_cost)", "refuses a named provider the policy does not allow (POLICY_DENIED, policy)" (the retired-model case runs while the catalog has a retired image model, which it does at this commit) |
| A named local endpoint that is down is refused naming it, and no cloud provider replaces it. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "refuses a request that names local when its endpoint is down, and never replaces it with a cloud provider" |
| In the routing rules, a named provider is the only candidate considered, and one excluded by routing leaves no winner. | UNIT-VERIFIED | `execution/routing.test.ts`: "a named provider is the only candidate considered, even when a cheaper one is eligible", "a named provider excluded by routing has no winner; it is not replaced" |
| A job whose request named its provider fails on a retryable error without moving to another provider; the other provider gets no request. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "never moves a job whose request named its provider to another provider after a retryable failure" |

#### AC-3: a request no provider can satisfy

| Claim | Tag | Evidence |
| --- | --- | --- |
| A request no image provider takes (an exact size and a size class together) is refused by execute, validate, prepare and estimate with `NO_ELIGIBLE_PROVIDER`, one `unsupported_parameter` reason per cloud candidate and `named_only` for the mock, no winner, and zero provider requests. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "is refused with NO_ELIGIBLE_PROVIDER and one reason per candidate, before any provider request" |
| Over CLI, MCP and HTTP the refusal has the same code and the same candidates and reasons, HTTP answers 422, a job submit is refused with 422 and creates no job, and nothing reaches the network. | MOCK-VERIFIED | `api/routing-parity.network.test.ts`: "refuses a request no candidate can serve with NO_ELIGIBLE_PROVIDER and the same candidates on every surface" |
| The refusal is observable live with `pnpm vibe operation validate image.generate ... --json`. | UNVERIFIED | The tester runs the planner's `local_only refuses a cloud-only request with per-candidate reasons` check; this ledger records no result |

#### AC-4: local-only is never bypassed

| Claim | Tag | Evidence |
| --- | --- | --- |
| With every cloud key set, a request placement `local_only` refuses image.generate with `placement` for each cloud candidate and no provider request. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "refuses a cloud-only operation under request placement local_only with every cloud key set" |
| Under a policy with `localOnly: true`, no request placement (none, `any`, `cloud_only`, `prefer_cloud`, `prefer_local`) loosens it: the effective placement is `local_only` (`none` for `cloud_only`), and a named cloud provider is `PROVIDER_NOT_ELIGIBLE`. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "refuses it under a localOnly policy, and no request placement loosens that" |
| The stricter-of rule in the routing rules. | UNIT-VERIFIED | `execution/routing.test.ts`: "a local-only policy wins over a looser request placement; a request cannot loosen it" |
| With a local image endpoint configured but down (a loopback port nothing listens on), a `local_only` request fails with a message naming the unavailable endpoint and zero provider requests. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "fails a local_only request naming the unavailable backend, with zero provider requests" |
| A durable `local_only` job is refused at submit while the endpoint is down, and a job whose endpoint went down before it ran fails naming it, with zero provider requests. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "refuses a durable local_only job at submit, and fails one whose endpoint went down before it ran, with zero provider requests" |
| With the endpoint up and cloud keys set, `local_only` and a `localOnly` policy run on `local` and no cloud host gets a request. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "runs on local under local_only with cloud keys set, and no cloud host gets a request", "runs a routed request on local under a localOnly policy" |

#### AC-5: budget-gated fallback

| Claim | Tag | Evidence |
| --- | --- | --- |
| A routed job whose first provider answers `rate-limit` moves to the next eligible candidate and completes; both steps are on the job and its receipt, each provider got the requests asserted, and the budget ledger settles once. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "moves a rate-limited routed job to the next eligible candidate and completes, with both steps on the job and its receipt and the ledger settled once" |
| When the remaining budget does not cover the next candidate's estimate, the job fails with `BUDGET_EXCEEDED` naming the candidate, its estimate and the remaining amount, and the candidate gets no request. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "fails with BUDGET_EXCEEDED naming the candidate, its estimate and the remaining amount when the budget does not cover the next candidate, and sends it nothing" |
| When the request's maximum cost leaves no other candidate, the job fails with the provider's error and a `no_candidate` step. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "fails with the provider's error and a no_candidate step when the request's maximum cost leaves no other candidate" |
| A non-retryable kind never falls back; an ambiguous kind (the provider may have billed it) does not either, keeps its hold committed and records why. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "does not fall back on a non-retryable kind", "does not fall back on an ambiguous kind, keeps its hold committed and records why" |
| A fallback candidate over the approval threshold waits in `waiting_approval` and gets no request until approved. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "holds a fallback candidate over the approval threshold in waiting_approval and sends it nothing until approved" |
| A rate-limited video submit falls back to the next preferred provider and its result is collected. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "falls back from a rate-limited video submit to the next preferred provider and collects its result" |
| In the store, one commit releases the failed attempt's hold and reserves the candidate's, counting the released hold as gone, and a reservation that does not fit leaves the job and its hold untouched. | UNIT-VERIFIED | `jobs/budget.test.ts`: "releases a failed attempt's hold and reserves the fallback candidate's in one commit, counting the released hold as gone", "leaves the job and its open hold untouched when the fallback candidate's reservation does not fit" |
| The `fallback` edge moves a running or submitting job only back to `queued` or `waiting_approval`, as a new attempt. | UNIT-VERIFIED | `jobs/states.test.ts`: "moves a running or submitting job back to queued or waiting_approval only as a routing fallback, a new attempt" |

#### AC-6: determinism and parity

| Claim | Tag | Evidence |
| --- | --- | --- |
| The same inputs give a deep-equal, JSON-identical decision. | UNIT-VERIFIED | `execution/routing.test.ts`: "is deterministic: the same inputs give a deep-equal, JSON-identical decision" |
| Validate twice, estimate and the receipt of the same request give the same decision. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "returns the same decision from validate, estimate and the receipt, on repeated runs" |
| `vibe operation validate\|estimate --json` (in process through the command), the MCP tools and HTTP, each asked twice, give a deep-equal decision, and a job submitted over HTTP and its receipt store the same one. | MOCK-VERIFIED | `api/routing-parity.network.test.ts`: "gives a deep-equal decision from validate and estimate on every surface, on repeated runs, and the same on a job and its receipt" |
| A malformed routing member is the same usage error on every surface and creates no job. | MOCK-VERIFIED | `api/routing-parity.network.test.ts`: "refuses a malformed routing member with the same usage error on every surface" |
| A routed job stores the decision validate returns and copies it to the receipt; the loopback submit carries the member and refuses a malformed one; a malformed member at submit creates no job. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "stores on a routed job the decision validate returns for the same request, and copies it to the receipt", "carries the routing member over the runtime's loopback submit, and refuses a malformed one there", "refuses a malformed routing member at submit and creates no job" |
| The MCP `job_submit` tool passes the member through unchanged, and the job and its receipt record the decision `operation_validate` returns. | MOCK-VERIFIED | `tools/manifest/job.test.ts`: "passes through job_submit unchanged: the job keeps it and records the decision operation_validate returns, as does its receipt" |
| The SDK sends the member with validate, estimate and submit and reads the same decision from each, the job and its receipt. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "sends a routing member with validate, estimate and submit, and reads the same decision back from each, the job and its receipt" |

#### AC-7: bounded local concurrency with backpressure

| Claim | Tag | Evidence |
| --- | --- | --- |
| One engine with a concurrency of four and a local limit of two takes six media.transcode jobs and then a cloud image job; observed at every start and release, never more than two local jobs are active, the others wait queued, the cloud job is not held back, and every job completes. | LOCAL-INTEGRATION-VERIFIED | `runtime/local-concurrency.ffmpeg.test.ts`: "never runs more local jobs than the local limit, queues the rest, does not hold back a cloud job, and completes them all" (skipped where FFmpeg is absent, by the existing convention) |
| The default limit follows the documented formula, an option is taken within the concurrency, and one that is not a positive integer or is above it is refused. | UNIT-VERIFIED | `runtime/local-resources.test.ts`: "%d CPUs, %d GiB, concurrency %d: %d", "takes an option as given within concurrency, and refuses one that is not a positive integer or is above it" |
| The runtime (`startRuntime`, behind `vibe runtime start`) refuses such a value before anything starts. | MOCK-VERIFIED | `api/runtime-capabilities.test.ts`: "refuses a local concurrency that is not a positive integer or is above the concurrency, before anything starts" |

#### AC-8: placement policies

| Claim | Tag | Evidence |
| --- | --- | --- |
| `local_only` excludes remote candidates and `cloud_only` local ones; `prefer_local` uses the local side when it has an eligible candidate and the cloud only when it has none, and `prefer_cloud` the reverse, each saying which happened; `any` applies the policy across both. | UNIT-VERIFIED | `execution/routing.test.ts`: "local_only excludes remote candidates", "cloud_only excludes local candidates", "prefer_local uses the local side when it has an eligible candidate, and says so", "prefer_local falls back to the cloud only when no local candidate is eligible", "prefer_cloud uses the cloud side first and falls back to local only when it has none", "any applies the selection policy across both sides" |
| A preference order picks the first listed eligible provider; the mock runs only when named or listed; a routing member without a policy uses the resolver's order. | UNIT-VERIFIED | `execution/routing.test.ts`: "preference picks the first eligible provider in the stated order and marks the rest not_requested", "the mock provider runs only when named: by the request, or in a preference order", "a routing member without a policy uses the resolver's order among eligible candidates" |
| With a real local candidate, `prefer_local` picks the local endpoint while it is up and the cloud only when it is down, saying so, and `cheapest` picks the free local endpoint. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "prefer_local picks the local endpoint while it is up and the cloud only when it is down, saying so", "picks the local endpoint as the cheapest eligible candidate" |

#### AC-9: routing metadata in the documented contract

| Claim | Tag | Evidence |
| --- | --- | --- |
| The request schema accepts the routing member and refuses unknown members and values; the receipt schema describes the decision of a routed receipt and of a refusal and refuses malformed ones. | UNIT-VERIFIED | `execution/schemas.test.ts`: "validate the routing member of a request and reject unknown members and values", "validate the routing decision of a routed receipt and of a refusal, and reject malformed ones"; the planner's `request and receipt schemas describe routing` check |
| The committed fixtures, including the routed `m7-routing.json` and the frozen pre-routing `pre-m7.json`, validate with Ajv 2020 strict, and a receipt produced now has the members of its fixture. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "the current fixtures validate against the committed receipt schema (Ajv 2020, strict)", "are all committed: a completed and a failed receipt with caller and runtime, one without them, a routed one, one from before routing, and a newer major" |
| The fixtures are real output, the routed one with its fallback step. | MOCK-VERIFIED | `execution/receipt-compat.test.ts`: "a receipt produced now has the members of the committed fixture of its kind" |
| The OpenAPI document describes `routing` on validate, estimate, jobs and receipts and the capabilities route, and equals what the generator renders from the served routes. | MOCK-VERIFIED | `api/openapi.test.ts`: "is what pnpm gen:openapi renders from the route table (run it after changing a route)", "documents only method and path pairs the server serves: none is a route 404 or a 405 with a valid token"; the planner's `openapi describes routing and the runtime capabilities route` check |
| The MCP tools take `routing` as an optional object with the request schema's members, and refuse a member the schema or the contract rejects. | MOCK-VERIFIED | `tools/manifest/job.test.ts`: "is an optional object with the request schema's members on each tool", "refuses a routing member the schema rejects before anything runs, and one only the contract rejects with its USAGE_ERROR on every tool" |
| The SDK types expose the member, the decision and the capabilities, and the SDK forwards the member on submit. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "forwards the routing member of a submit in the request body"; the types in `packages/sdk/src/types.ts` |
| `pnpm gen:openapi:check` and `pnpm typecheck` exit 0. | UNVERIFIED | The tester's gate checks; this ledger records no result |

#### AC-10: the runtime reports its local resources

| Claim | Tag | Evidence |
| --- | --- | --- |
| `GET /v1/runtime/capabilities`, `vibe runtime status --json` (its executor) and the `runtime_status` MCP tool report the same FFmpeg and ffprobe, CPU count, memory, free disk, configured endpoints with reachability and local concurrency limit, the HTTP answer matches the route's schema, and no token, key or endpoint credential appears in any of them. | MOCK-VERIFIED | `api/runtime-capabilities.test.ts`: "are served over HTTP, by runtime status and by the runtime_status tool, the same and with no secret" |
| With no runtime running, status detects them itself with the derived limit. | MOCK-VERIFIED | `api/runtime-capabilities.test.ts`: "are detected by runtime status itself, with the derived limit, when no runtime is running" |
| Detection runs the real `ffmpeg -version` and `ffprobe -version` and reads CPU, memory and free disk. | LOCAL-INTEGRATION-VERIFIED | `runtime/local-resources.test.ts`: "reports the FFmpeg tools, CPU count, memory, free disk, endpoints and local concurrency" |
| An endpoint that does not answer is reported unreachable within the probe timeout, one that answers (a loopback server in the test) as reachable by its origin only, with no credentials, path or query anywhere, and a non-loopback endpoint as invalid without a probe. | MOCK-VERIFIED | `runtime/local-resources.test.ts`: "reports an unreachable endpoint as unreachable within the probe timeout", "reports an endpoint that answers as reachable, by origin only, with no credentials, path or query anywhere", "rejects a non-loopback endpoint as invalid and never probes it" |
| The SDK reads the capabilities with the limit the runtime was started with, the same as runtime status, and no token. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "reads the runtime's capabilities with the local concurrency it was started with, the same as runtime status reports, and no token" |
| Started with `pnpm vibe runtime start --state-dir <scratch> --json`, the route and the CLI give these fields live. | UNVERIFIED | The tester runs the keyless command sequence below; this ledger records no result |

#### AC-11: the local generation adapter

The adapter is built: one `ImageGenerator` for an OpenAI-compatible images endpoint on a loopback URL, provider `local` of image.generate; [ADR 0008](../adr/0008-routing-and-placement.md#the-local-image-adapter) records the decision.

| Claim | Tag | Evidence |
| --- | --- | --- |
| It passes the shared image contract suite: its `describe.each` over `[...IMAGE_GENERATOR_PROVIDERS, "local"]` generates image bytes on its default model, refuses more input images than its edit limit before sending, classifies a bad key and a request that never got a response. | MOCK-VERIFIED | `packages/ai-providers/src/image/image-contract.test.ts`: "%s meets the image contract", "generates image bytes on its default model", "refuses more input images than its edit limit before sending", "classifies a bad key", "classifies a request that never got a response as network" |
| Its own request shape: base64 at `/v1/images/generations` with the configured model and an explicit size, a path kept in the endpoint, and a reply with no image or a server failure classified as `provider`. | MOCK-VERIFIED | `packages/ai-providers/src/image/image-contract.test.ts`: "the local generator asks for base64 at /v1/images/generations and sends the configured model and an explicit size", "the local generator keeps a path in its endpoint", "the local generator reports a reply with no image, or a server failure, as provider" |
| Against a simulated endpoint that is up, a run writes the image with provider `local`, cost zero and the routing decision, the estimate is exactly zero, a failed call is a failed receipt with its kind, an unsupported parameter is refused before any request, and a request without a routing member keeps the resolver's provider. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "writes the image, and the receipt says provider local, cost zero, with the routing decision", "estimates a run on the local endpoint at exactly zero", "gives a failed receipt with the error kind when the endpoint fails the call", "refuses a parameter the local provider does not take, before any request", "keeps the resolver's provider for a request with no routing member and no provider" |
| As a durable job it runs to a zero-cost receipt carrying the decision validate returns. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "runs a local_only job on local to a zero-cost receipt that carries the decision validate returns" |
| Against the endpoint down, see AC-4. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "fails a local_only request naming the unavailable backend, with zero provider requests" |
| The capability listing shows `local` only while a valid endpoint is configured, and only the endpoint's origin reaches the listing, the decision and the receipt. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "lists the local provider only while a valid local image endpoint is configured", "reports only the endpoint's origin in the listing, the decision and the receipt" |
| Only loopback http(s) URLs are accepted, the environment wins over the config, and a probe of a malformed URL never throws. | UNIT-VERIFIED | `runtime/local-resources.test.ts`: "accepts only http(s) URLs on loopback hosts, and the environment wins over the config", "never throws from a probe of a malformed URL" |
| `pnpm vibe capability list --json` shows no local generation provider when none is configured. | UNVERIFIED | The tester runs it; the listing test above covers the same rule in process |

#### AC-12: reuse, not duplication

| Claim | Tag | Evidence |
| --- | --- | --- |
| Availability and default order go through `defaultProviderOrder()` (the order `resolveProvider()` itself now uses, in `utils/provider-resolver.ts`) and `hasWorkspaceApiKey()` (the lookup `resolveWorkspaceApiKey()` itself now uses, in `utils/api-key.ts`); prices through `estimateFor()` and the catalog; policy through `evaluatePolicy()`; money through `policy/money.ts`. `execution/routing.ts` holds no provider list, model id or price, and no rule or message claims quality. | UNVERIFIED | Code review of `git diff bf7ec34..HEAD -- packages/cli/src/execution/routing.ts packages/cli/src/execution/execute.ts packages/cli/src/runtime/engine.ts packages/cli/src/utils`; no test asserts the absence of other sources |
| The local adapter adds no catalog model, no `*Provider.ts` file and no entry in `IMAGE_GENERATOR_PROVIDERS`. | UNVERIFIED | Code review of `packages/ai-providers/src/local-image/` and `packages/ai-providers/src/index.ts` |
| `pnpm gen:models:check` and `pnpm providers:check` exit 0. | UNVERIFIED | The tester's gate checks; this ledger records no result |

#### AC-13: earlier milestones keep working

| Claim | Tag | Evidence |
| --- | --- | --- |
| A request without a routing member runs on the resolver's provider as before, with the decision added; a named provider runs as before and keeps the missing-key refusal it always had. | MOCK-VERIFIED | `execution/routing.network.test.ts`: "runs on the resolver's provider as before, with the decision added", "runs a named provider as before, and keeps the missing-key refusal it always had" |
| In the routing rules, a request with no routing member keeps the named or resolver's provider whatever its eligibility. | UNIT-VERIFIED | `execution/routing.test.ts`: "with no routing member the named or resolver's provider stays the winner, whatever its eligibility" |
| A job without a routing member does not fall back and fails on its provider as before. | MOCK-VERIFIED | `runtime/routing-fallback.network.test.ts`: "does not fall back for a job without a routing member: it fails on its provider as before" |
| A version 5 journal opens with its jobs unchanged and no routing and migrates to version 6 by an identity migration; a request hashes its routing member only when it has one, so earlier idempotency keys keep matching. | UNIT-VERIFIED | `jobs/store.test.ts`: "is reached from 5 by an identity migration that names routing and the release-and-reserve step", "opens a hand-written schema version 5 journal with its jobs unchanged and no routing, and migrates it to version 6", "hashes a routing member only when the request has one, and keeps a job's routing decision through reopen" |
| Every command path listed before M7 is still listed. | LOCAL-INTEGRATION-VERIFIED | `commands/cli-compat.test.ts`: "still lists every baseline command path"; the planner's `existing commands are still listed` check |
| The `--describe` schemas of `vibe operation validate`, `estimate`, `execute`, `vibe job submit`, `vibe runtime start` and `vibe runtime status` gain the new options and lose none. | LOCAL-INTEGRATION-VERIFIED | `commands/envelope-snapshots.test.ts`: the cases its "CLI --describe schemas (drift detection)" block generates; their snapshots in `commands/__snapshots__/envelope-snapshots.test.ts.snap` gained the routing and `localConcurrency` options, and the only lines removed are the note of `runtime start` and the description and note of `runtime status`, which now name the local limit and the local capabilities |
| No M1 to M6 assertion was removed or loosened. | UNVERIFIED | The earlier test lines M7 changed are: the `STORE_SCHEMA_VERSION` and journal header expectations in `jobs/workflow-store.test.ts` and `jobs/store.test.ts` (5 to 6, or the constant), and the two `jobs/store.test.ts` names that said "version 5" (now "the current version"); the image contract suite in `packages/ai-providers/src/image/image-contract.test.ts`, whose "edits with input images, up to its limit, refusing more before sending" became "refuses more input images than its edit limit before sending" for every generator and "edits with input images, up to its limit" for the catalog providers, and whose "rejects an unknown model before sending" moved to the catalog block; the receipt fixture test's name and fixture list in `execution/receipt-compat.test.ts`; an added `routing` expectation in `execution/execute.policy.network.test.ts`; and `localConcurrency: 4` on the workflow engine of `workflow/parallel.network.test.ts`, so its mock steps are bounded by the workflow's parallelism as before. The tester reads `git diff 2990c62..HEAD -- '*.test.ts' '*.snap'` and runs the suite |
| `pnpm -F @vibeframe/cli test:integration` passes. | UNVERIFIED | The tester runs it; this ledger records no result |

#### AC-14: the documents

| Claim | Tag | Evidence |
| --- | --- | --- |
| ADR 0008 records the routing member, the decision and its reason codes, the selection rules and tie-breaks, placement and the stricter-of rule, explicit choices, the fallback kinds and why possibly billed kinds do not fall back, the budget and approval gates, the local concurrency rule, the local adapter and its loopback-only rule, and what is not ranked; the migration plan has an M7 slice; this section maps each done-when item to test names; [the execution API page](../execution-api.md) covers the routing fields, `NO_ELIGIBLE_PROVIDER`, the capabilities route, `vibe runtime status --json`, `--local-concurrency` and the local endpoint configuration. | UNVERIFIED | [ADR 0008](../adr/0008-routing-and-placement.md), [the migration plan](migration-plan.md), [the execution API page](../execution-api.md#route-by-constraints); no test covers documents; the planner's `ADR 0008 exists`, `M7 sections exist in the ledger and the migration plan` and `no em dash in ADR 0008` checks |
| Every test name quoted in this section is found with `grep -F` in the file named beside it. | UNVERIFIED | The judge checks it; no test covers documents |

#### AC-15: project checks

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check`, `pnpm gen:openapi:check`, `pnpm agent-sync:check` and `bash scripts/sync-counts.sh --check` exit 0. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |

### Keyless command sequence

From the repository root after `pnpm install` and `pnpm build`, with no provider key set, `vibe` as the built CLI (`node packages/cli/dist/index.js`) and `$SCRATCH` an empty directory:

```sh
# Routing without a runtime: every candidate's reason, nothing runs.
vibe operation estimate image.generate --params '{"prompt":"a red cube","output":"cube.png"}' --routing-policy cheapest --json
vibe operation validate image.generate --params '{"prompt":"x","output":"x.png"}' --execution local_only --json
vibe operation validate image.generate --params '{"prompt":"a boat","width":640,"height":360,"output":"boat.png"}' --prefer openai,mock --json

# A runtime with a local limit, its capabilities over HTTP and the CLI.
vibe runtime start --state-dir "$SCRATCH/state" --api-port 8787 --local-concurrency 2 --json &
curl -s -H "Authorization: Bearer $(cat "$SCRATCH/state/api-token")" http://127.0.0.1:8787/v1/runtime/capabilities
vibe runtime status --state-dir "$SCRATCH/state" --json

# A local endpoint that is configured but down: listed, and refused by name under local_only.
VIBEFRAME_LOCAL_IMAGE_ENDPOINT=http://127.0.0.1:9 vibe capability list --operation image.generate --json
VIBEFRAME_LOCAL_IMAGE_ENDPOINT=http://127.0.0.1:9 vibe operation validate image.generate --params '{"prompt":"x","output":"x.png"}' --execution local_only --json
```

The first two print `NO_ELIGIBLE_PROVIDER` with `data.routing` (`missing_key` with each catalog estimate, then `placement`); the third prints a decision whose winner is `mock` by preference.
[The execution API page](../execution-api.md#route-by-constraints) walks the same over HTTP, including a routed job and its receipt.

### Not built in M7

These are out of scope for M7 and are not claimed anywhere above:

- quality-, latency- or history-based routing, and any use of past executions to choose a provider;
- provider health scoring, rate-limit tracking and circuit breakers;
- GPU or acceleration-backend detection, GPU scheduling, and a new inference engine;
- more than one local generation adapter, and local adapters for operations other than image.generate;
- routing in the legacy `vibe generate` and `vibe build` paths, which keep their provider flags;
- fallback for synchronous `vibe operation execute`;
- fallback on provider error kinds that may have been billed (`timeout`, `network`, `provider`) on a remote provider (an attempt that ran on this machine falls back, see the fixes below);
- outcome contracts, evaluation loops and quality-driven retries, and secure remote runtime work;
- verification against a live paid provider or a real local model server.

### Fixes after the M7 gate

The M7 review left seven non-blocking findings; six needed a change, and one (the written local image not matching its extension) proved already handled by the image writer and now has a test.
Each changed row has a test that fails on the gated code and passes now.

| Claim | Tag | Evidence |
| --- | --- | --- |
| `vibe schema` types the decimal-string money options (`--max-cost-usd` of `vibe operation validate\|estimate\|execute` and `vibe job submit`, `--max-spend` and `--approval-threshold` of `vibe policy set`) as strings, the type their parsers accept, so a `--stdin` payload built from the schema is not refused. | UNIT-VERIFIED | `commands/schema-money.test.ts` |
| A request with no routing member does not probe the local image endpoint, which the resolver never picks; the local candidate is reported `not_requested` with that reason. A routed request still probes it, and candidates are checked concurrently. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "does not probe the local endpoint for a request with no routing member, which the resolver never sends there" |
| The user config that names local endpoints is read and parsed once per change of the file (path, size, mtime), not on every capability lookup. | UNIT-VERIFIED | `execution/local-endpoints-cache.test.ts` |
| The local, OpenAI and Grok image adapters label each image with the type its bytes are (PNG, JPEG, WebP, GIF), not a fixed one. | MOCK-VERIFIED | `image/image-contract.test.ts` (ai-providers): "labels each image with the type its bytes are, not a fixed one" |
| An image the local endpoint returns in another format is written in the format the output path names, and the receipt's MIME type matches the file. | LOCAL-INTEGRATION-VERIFIED | `execution/local-image.network.test.ts`: "writes the format the output names when the endpoint returns another, so the file matches its declared type" (FFmpeg converts) |
| A `prefer_local` job whose local endpoint drops mid-call (`network`) falls back to a cloud candidate within budget and approval, because a run on this machine cannot have billed; a remote provider's ambiguous failure still does not fall back. | MOCK-VERIFIED | `execution/local-image.network.test.ts`: "moves a prefer_local job to the cloud when the local endpoint drops mid-call, since a local run cannot have billed" |
| The `operation_estimate` tool and `estimateOperation` say what routing checks (which providers have a key, whether a local endpoint answers) instead of "checks no key"; the API guide says a `routing_decided` event is recorded only for a job submitted with a routing member. | UNVERIFIED | Wording only: `tools/manifest/operation.ts`, `execution/execute.ts`, `docs/execution-api.md` |

## M8: Outcome contracts and bounded improvement

This section maps every M8 done-when item (AC-1 to AC-22) to the tests that cover it, and says what of the two optional items (AC-23 and AC-24) is not built.
It was written on 2026-12-13 against commit `4851ff7` (`docs: separate available, experimental and planned in the public documents, add vision, architecture and a migration guide`).
The design and its reasons are in [ADR 0009](../adr/0009-outcome-contracts-and-bounded-improvement.md); the M8 slice of [the migration plan](migration-plan.md) says what moved and what stayed; the guides are [the execution API page](../execution-api.md#outcome-contracts) and [the workflow page](../workflows.md#outcome-contracts).

The tags are the ones defined above, used as M7 used them:

- A test of pure logic (the contract parser, the semantic records, the state table, the README extraction), or of committed files against a schema, with no socket and no external tool is UNIT-VERIFIED.
- A test that runs the contract, the job engine, the MCP tools or the API on a loopback socket in the test process against the mock providers or the fake provider network, and measures no file with FFmpeg, is MOCK-VERIFIED.
- A test that runs real FFmpeg or ffprobe (including on the clips the fake provider network serves, which FFmpeg encoded), or the built CLI as its own process, is LOCAL-INTEGRATION-VERIFIED.
  Every test that judges an artifact against an outcome contract is in this group, because the verdicts are measured with ffprobe.

Test names are quoted exactly as they appear in the test files, so each one can be found with `grep -F` in the file named beside it; for a parameterized test the quoted text is its template or the fixed part of it.
FFmpeg-backed tests skip where FFmpeg is absent, by the existing convention.
This section records no test counts and no run results: the full suite and the project-wide checks are the tester's gate, and the tester's report is the record.
No paid provider call was made for M8, no model-backed evaluator was run, and no live provider was used.

### Surfaces

| Surface | Name | Calls |
| --- | --- | --- |
| Request member | `outcome: {requirements?, attempts?, maxSpendUsd?, semantic?}` on every execution request (`request.schema.json` `$defs/outcome`, contract version still `"1"`) | `parseOutcome()`, `outcomeSpendRefusal()`, `outcomeOfRequest()` in `execution/outcome.ts`, from `checkRequest()` in `execution/execute.ts` |
| Verdicts | `execution`, `integrity`, `technical`, `compliance`, each with checks of `expected` and `actual` | `validateOutcome()`, `outcomeStatus()` in `execution/outcome-validate.ts`; `ffprobe()` and `decodeError()` in `commands/_shared/media-detect.ts`; `detectFileMime()` and `validateOutput()` in `execution/artifacts.ts` |
| Semantic evaluation | the `SemanticEvaluator` interface and the `mock` evaluator | `evaluateSemantic()`, `registerSemanticEvaluator()` in `execution/semantic.ts` |
| Receipt | `status` `partial`; the optional `outcome` section (`receipt.schema.json` `$defs/outcome`, `verdicts`, `verdict`, `semanticRecord`, `attemptEvidence`) | `buildReceipt()` and `judgeOutcome()` in `execution/execute.ts` |
| Synchronous execute | one attempt, judged; `attempts.max` above 1 refused | `executeOperation()` in `execution/execute.ts` |
| Job engine | the improvement loop, stop reasons `outcome_met`, `attempts_exhausted`, `budget_exhausted`, `not_retryable`, `stalled`, `approval_rejected`; job error `OUTCOME_UNMET`; events `outcome_evaluated`, `improvement_attempt`, `improvement_stopped` | `afterAttempt()`, `notRetryable()`, `stopLoop()`, `loopEnded()`, `replaceableOutput()` in `runtime/engine.ts` |
| Store | `JobRequest.outcome`, `Job.outcome` (`JobOutcomeState`), the `closeAndReserve` budget step, still schema 6 | `jobs/store.ts` |
| State table | the gated `improve` reason on the edges from `running`, `submitting`, `waiting_external` and `collecting` to `queued` and `waiting_approval` | `TRANSITIONS`, `GATED_REASONS`, `edgeReasons()` in `jobs/states.ts` |
| CLI options | `--outcome <json>` on `vibe operation validate\|estimate\|execute` and `vibe job submit` | `addOutcomeOptions()`, `outcomeFromFlags()`, `outcomeLines()` in `commands/_shared/outcome-options.ts` |
| MCP tool argument | `outcome` on `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` | `tools/manifest/operation.ts`, reused by `tools/manifest/job.ts` |
| Route body member | `outcome` on `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs` | `operationRequest()` in `api/routes.ts`; the runtime's wire submit in `runtime/executors.ts` and `runtime/runtime.ts` |
| Workflows | step `outcome` (`workflow.schema.json`), `maxUsd` and `maxTotalUsd` in the estimate, the step receipt's outcome section (`workflow/receipt.schema.json`) | `workflow/validate.ts`, `workflow/orchestrator.ts`, `workflow/estimate.ts`, `workflow/receipt.ts` |
| SDK | `OutcomeContract`, `ReceiptOutcome`, `receiptSucceeded()`, `outcome` on submit, validate and estimate | `packages/sdk/src/types.ts`, `packages/sdk/src/client.ts` |
| Example client | the outcome line of `check-receipt`, `partial` as not successful | `examples/eikonexus-integration/receipt.mjs`, `client.mjs` |
| Fixtures and examples | `m8-outcome.json`; `docs/examples/workflows/outcome-image-to-video.yaml` | `execution/receipt-compat.test.ts`, `commands/outcome-scenario.ffmpeg.test.ts` |
| Benchmark | `pnpm bench:ops`: `metrics.cliStartup`, `jobSubmit`, `hashing`, `restartRecovery` | `scripts/bench-ops.mts` |

- M8 adds no command path, no MCP tool and no HTTP route.
- The OpenAPI document `packages/cli/schemas/api/openapi.json` is regenerated with `pnpm gen:openapi`, and `docs/cli-reference.md` with `pnpm gen:reference`.

### Done-when ledger

Paths are relative to `packages/cli/src/` unless they start with `packages/`, `docs/`, `examples/` or `scripts/`.

#### AC-1: the outcome member on every surface

| Claim | Tag | Evidence |
| --- | --- | --- |
| The parser accepts every member and returns the contract as asked, defaults the attempt limit to 1 and caps it at 10, and refuses a non-object, unknown members at each level, wrong types, a duration `min` above its `max`, a requirement the operation's output cannot have, and an unknown evaluator. | UNIT-VERIFIED | `execution/outcome.test.ts`: "accepts every member and returns the contract as asked", "defaults the attempt limit to 1 and caps it at the workflow step cap", "refuses a value that is not an object, and unknown members at each level", "refuses wrong types and malformed values", "refuses a duration range whose min is above its max", "refuses a requirement the operation's output cannot have", "refuses an unknown semantic evaluator" |
| Validate, estimate, prepare and execute give the same usage error for a malformed contract and write nothing. | UNIT-VERIFIED | `execution/outcome.test.ts`: "validate, estimate, prepare and execute give the same usage error and write nothing" |
| The request schema describes the member and refuses unknown members and values, with the contract version still `"1"`. | UNIT-VERIFIED | `execution/schemas.test.ts`: "validate the outcome member of a request and reject unknown members and values" |
| The CLI, the MCP tools and HTTP refuse a malformed contract with the same structured error before anything runs, refuse a member the published schema rejects, and accept a valid one on validate and estimate with the same answer; the CLI refuses an `--outcome` that is not JSON. | MOCK-VERIFIED | `api/outcome-parity.network.test.ts`: "refuses %s with the same usage error on every surface before anything runs", "refuses a member the published schema rejects on every surface before anything runs", "refuses an outcome that is not JSON on the CLI with a usage error", "accepts a valid contract on validate and estimate on every surface, with the same answer" |
| The MCP tools take `outcome` as an optional object with the request schema's members, refuse what the schema or the contract rejects, and accept a valid one without running anything. | MOCK-VERIFIED | `tools/manifest/job.test.ts` (the outcome block): "is an optional object with the request schema's members on each tool", "refuses an outcome the schema rejects before anything runs, and one only the contract rejects with its USAGE_ERROR on every tool", "accepts a valid outcome on validate and estimate without running anything" |
| The SDK sends the member with submit, validate and estimate, and leaves it out when absent. | MOCK-VERIFIED | `packages/sdk/src/client.test.ts`: "forwards the outcome member of submit, validate and estimate in the request body, and leaves it out when absent" |
| A request without `outcome` gets the receipt and job it got before M8, equal to the committed fixture and with no outcome section. | MOCK-VERIFIED | `api/outcome-parity.network.test.ts`: "gives a request without outcome the receipt and job it got before: equal to the committed fixture, no outcome section" |
| A synchronous execute without `outcome` gets the receipt it always got. | LOCAL-INTEGRATION-VERIFIED | `execution/execute.outcome.ffmpeg.test.ts`: "a request without an outcome member gets the receipt it always got" |
| `node packages/cli/dist/index.js schema operation.execute` and `schema job.submit` show the `outcome` option. | UNVERIFIED | The planner's `schema shows the outcome option` check; this ledger records no result |
| The pre-existing execution, runtime and API test files pass with their assertions intact. | UNVERIFIED | The tester runs `pnpm test`; see AC-21 for the earlier test lines M8 changed |

#### AC-2: a wrong-length clip is partial, not completed

| Claim | Tag | Evidence |
| --- | --- | --- |
| A 2-second mock clip against a 4 to 6 second contract gives execution and integrity passed, compliance failed with the expected range and the measured duration, status `partial` and `OUTCOME_UNMET`. | LOCAL-INTEGRATION-VERIFIED | `execution/execute.outcome.ffmpeg.test.ts`: "a 2-second mock clip against a 4 to 6 second contract is partial, with the expected range and the measured duration" |
| A provider on the fake network that succeeds with a real FFmpeg-encoded clip of the wrong length ends the job `failed` with `OUTCOME_UNMET` and a `partial` receipt, never `completed`. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-5: with attempts.max 2 and a persistent failure, stops after exactly 2 submissions with the evidence of both" |
| The built CLI prints `partial` with `--json` in its error envelope and exits non-zero, and exits 0 for a clip that meets its contract. | LOCAL-INTEGRATION-VERIFIED | `commands/operation-outcome.process.test.ts`: "prints partial and exits non-zero for a 2-second mock clip that must last 4 to 6 seconds, and 0 for one that meets its contract" |
| The MCP tools and the SDK see the same: an unmet contract is partial and its job is not completed. | LOCAL-INTEGRATION-VERIFIED | `tools/manifest/job.test.ts`: "passes through operation_execute and job_submit: a met contract completes, an unmet one is partial and the job is not completed"; `packages/sdk/src/client.test.ts`: "sends an outcome contract to a runtime: a met one completes with its outcome section, an unmet one ends the job failed with a partial receipt" |
| The live command in the scratch directory shows compliance failed, status `partial` and a non-zero exit. | UNVERIFIED | The tester runs it ([the execution API page](../execution-api.md#one-attempt-on-the-cli) has the commands); this ledger records no result |

#### AC-3: a corrupt file fails integrity although the provider succeeded

| Claim | Tag | Evidence |
| --- | --- | --- |
| A job whose provider accepts the submit, reports the job done and serves bytes with a valid MP4 signature that are no MP4 fails integrity at the probe or decode check, skips compliance with that reason, and ends `failed` with `INTEGRITY_FAILED`; the provider's submit and download both happened. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-3: a corrupt file the provider delivered as a success fails integrity, skips compliance, and fails the receipt" |
| On files: a valid MP4 signature that ffprobe cannot read, a container that parses with a stream that does not decode, an empty file and unknown bytes each fail integrity. | LOCAL-INTEGRATION-VERIFIED | `execution/outcome-validate.ffmpeg.test.ts`: "a file with a valid MP4 signature that ffprobe cannot read fails integrity, and compliance is skipped with that reason", "a file whose container parses but whose stream does not decode fails integrity at the decode check", "an empty file and a file of unknown bytes fail integrity" |

#### AC-4: deterministic validation of every requirement kind

| Claim | Tag | Evidence |
| --- | --- | --- |
| Each requirement kind has a passing and a failing case on real files measured with ffprobe, each check records expected and actual: format, resolution, aspect ratio, duration minimum, duration maximum, a duration range, audio required, audio absent and artifact count. | LOCAL-INTEGRATION-VERIFIED | `execution/outcome-validate.ffmpeg.test.ts`: "passes every verdict for a whole clip that meets the contract, with expected and actual on every check", "format: passes on the MIME type of the bytes, fails on another", "resolution: passes on the exact size, fails on another", "aspect ratio: passes within the tolerance, fails on another ratio", "duration minimum: passes at or above it, fails below it", "duration maximum: passes at or below it, fails above it", "duration range: a 2-second clip fails a 4 to 6 second range with both recorded", "audio required: passes with an audio stream, fails without", "audio absent: passes without an audio stream, fails with one", "artifact count: passes when enough artifacts arrived, fails when fewer did" |
| An unmet requirement on whole media is `partial`, a failed run fails execution and skips the other three, a contract without requirements skips compliance, and the verdicts are identical on repeat. | LOCAL-INTEGRATION-VERIFIED | `execution/outcome-validate.ffmpeg.test.ts`: "an unmet requirement on whole media is partial, not failed", "a failed run fails execution and skips the other three", "a contract without requirements skips compliance and completes", "gives identical verdicts on repeat" |
| The four verdicts are separate required properties of the receipt schema, and a receipt with the outcome section and the `partial` status validates while malformed ones are rejected. | LOCAL-INTEGRATION-VERIFIED | `execution/schemas.test.ts`: "validate the outcome section and the partial status of a receipt, and reject malformed ones" |
| The validation module calls the existing `ffprobe()`, `detectFileMime()` and `validateOutput()` (with `decodeError()` added beside `ffprobe()` in `commands/_shared/media-detect.ts`), and adds no second ffprobe wrapper. | UNVERIFIED | Code review of `execution/outcome-validate.ts` and `git diff 19e2cc1..HEAD -- packages/cli/src/commands/_shared/media-detect.ts`; no test asserts the absence of another wrapper |

#### AC-5: the attempt limit

| Claim | Tag | Evidence |
| --- | --- | --- |
| With `attempts.max` 2 and an output that keeps failing, the provider gets exactly 2 submits, the receipt holds both attempts' evidence with their checks, the stop reason is `attempts_exhausted`, the job is `failed`, and its events record each evaluation, the queued attempt and the stop. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-5: with attempts.max 2 and a persistent failure, stops after exactly 2 submissions with the evidence of both" |
| A user retry of a job whose attempts reached `attempts.max` is refused with `JOB_NOT_RETRYABLE`. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "the mock provider's local attempts replace the output the attempt before delivered, and a user retry respects attempts.max" |
| A user retry of a job that stopped as `budget_exhausted` is refused against what remains of `outcome.maxSpendUsd`, not the whole limit, with nothing sent or reserved. | MOCK-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-6: a user retry after budget_exhausted is refused against what remains of outcome.maxSpendUsd, with nothing sent or reserved" |
| Live with the keyless mock, `vibe job submit` with attempts max 2 and `vibe job inspect --json` show two attempts of evidence and a job that is not completed. | UNVERIFIED | The tester runs it ([the execution API page](../execution-api.md#two-attempts-in-a-job) has the commands); this ledger records no result |

#### AC-6: the contract's spend limit

| Claim | Tag | Evidence |
| --- | --- | --- |
| A retry whose estimate is above what remains of `maxSpendUsd` is not sent: one submit, nothing reserved afterwards, stop reason `budget_exhausted` with `estimateUsd` and `remainingUsd` as decimal strings. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-6: a retry over what remains of outcome.maxSpendUsd is not sent, nothing stays reserved, and the amounts are strings" |
| A first attempt whose estimate is above `maxSpendUsd` is refused with `POLICY_DENIED` before any submit, and no job is created. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-6: a first attempt whose estimate is above outcome.maxSpendUsd is refused before any submit" |
| The rule on its own: a first attempt within the limit passes, one above it or with no price is refused. | UNIT-VERIFIED | `execution/outcome.test.ts`: "lets a first attempt within the limit through, and refuses one above it or with no price" |
| A synchronous execute refuses a first attempt the limit cannot cover before anything runs. | LOCAL-INTEGRATION-VERIFIED | `execution/execute.outcome.ffmpeg.test.ts`: "refuses a first attempt the contract's spend limit cannot cover, before anything runs" |

#### AC-7: approval of an additional attempt

| Claim | Tag | Evidence |
| --- | --- | --- |
| A retry above the approval threshold waits in `waiting_approval` with its estimate reserved and nothing sent; an approval over MCP is refused with `APPROVAL_NOT_ALLOWED` and sends nothing; an approval from the CLI path sends exactly one more attempt. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "waits in waiting_approval with nothing sent, and an approve sends exactly one more attempt" |
| A rejection ends the job with no further submit, the evidence so far, `approval_rejected` in a `partial` receipt and its hold released. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a reject ends the job with no further submit, the evidence so far and approval_rejected, its hold released" |
| Approving such an attempt over HTTP with the approval token sends it. | UNVERIFIED | The route calls the same engine approval with `via: "http"`, which M5's approval tests cover for a first attempt; no test approves an improvement attempt over HTTP |

#### AC-8: non-retryable failures are not retried

| Claim | Tag | Evidence |
| --- | --- | --- |
| With `attempts.max` 3, an `auth` refusal and an `invalid-request` refusal each make exactly one submission, give a `failed` receipt, and stop as `not_retryable` with the kind recorded. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "refusal makes exactly one submission and stops as not_retryable with its kind" (the fixed part of a template run for `auth` and `invalid-request`) |
| A submit that timed out after the provider took it ends in `unknown_external_state` with one submission, and is not sent again. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a submit that timed out after the provider took it ends in unknown_external_state with one submission" |
| A retryable refusal (`rate-limit`) is tried again and the job completes. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a retryable refusal (rate limit) is tried again under the contract" |

#### AC-9: stalled improvement

| Claim | Tag | Evidence |
| --- | --- | --- |
| With `attempts.max` 3 and the identical failing artifact every time, the loop stops after 2 submissions with `stalled`, and the receipt holds both attempts. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-9: the identical failing artifact every time stops as stalled before the attempt limit" |
| A request whose own `duration` the clip measures is not retried, since the same request cannot meet the requirement. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-9: a request whose own duration the clip measures is not retried, since the same request cannot meet the requirement" |
| The ADR states the stalled rule and its precedence against the attempt limit. | UNVERIFIED | [ADR 0009](../adr/0009-outcome-contracts-and-bounded-improvement.md#the-stalled-rule-and-its-precedence); no test covers documents |

#### AC-10: the request is never rewritten

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every submission of one execution carries the same request body (prompt and generation parameters), and the job's stored params are the ones given. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "AC-10: every submission of one execution carries the same prompt and parameters" |
| The loop code has no prompt modification. | UNVERIFIED | Code review of `afterAttempt()` and `prepareAttempt()` in `runtime/engine.ts`; no test asserts an absence |

#### AC-11: every attempt goes through M3 accounting

| Claim | Tag | Evidence |
| --- | --- | --- |
| Each attempt is reserved before its submit and settled when it ends; after the job the ledger's settled amount equals the sum of the attempt costs in the receipt and nothing is reserved. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "reserves each attempt before its submit and settles it when it ends: the ledger equals the receipt's attempt costs" |
| A retry the shared budget cannot hold is refused with `BUDGET_EXCEEDED` and not sent. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a retry the shared budget cannot hold is refused with BUDGET_EXCEEDED and not sent" |
| A retry a workflow run's budget cannot hold is refused and not sent. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a retry a workflow run's budget cannot hold is refused and not sent" |
| A restart between attempts keeps the evidence and the pending attempt in the store, recovers with no action, and sends the next attempt once. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "a restart between attempts neither loses the evidence nor sends an extra submission" |
| The `improve` edge moves a job whose attempt ended back to `queued` or `waiting_approval` only with that reason, as a new attempt. | UNIT-VERIFIED | `jobs/states.test.ts`: "moves a job whose attempt ended back to queued or waiting_approval under an outcome contract only with improve, a new attempt" |

#### AC-12: semantic evaluation is off by default and honest when on

| Claim | Tag | Evidence |
| --- | --- | --- |
| Without an evaluator the record is `not_performed`; the mock evaluator's record is probabilistic and names its id, version, limitations and evidence; no evaluator is called after a deterministic failure or without an artifact; an unknown evaluator is a usage error. | UNIT-VERIFIED | `execution/semantic.test.ts`: "is not performed when no evaluator was selected", "the mock evaluator's record is probabilistic and names its id, version, limitations and evidence", "calls no evaluator after a deterministic verdict failed, nor without an artifact", "an unknown evaluator name is a usage error in the contract" |
| Receipts with and without the evaluator say the same thing in the outcome section and in `validation.semantic`, and validate against the schema; a failing semantic verdict does not change the status. | LOCAL-INTEGRATION-VERIFIED | `execution/semantic.test.ts`: "a receipt under a contract without an evaluator says not_performed in both places, and validates", "a receipt with the mock evaluator says performed in both places, and validates", "a failing semantic verdict does not change the status, and the evaluator is not called after a deterministic failure" |
| In a job: `not_performed` by default, no evaluator call after a deterministic failure, and a failing semantic verdict recorded as probabilistic with no further submission. | LOCAL-INTEGRATION-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "without an evaluator the outcome section says not_performed", "the evaluator is not called when a deterministic verdict failed", "a failing semantic verdict is recorded as probabilistic and causes no further submission" |
| The receipt of the AC-2 live command shows `not_performed`. | UNVERIFIED | The tester runs it; the process test of AC-2 asserts the same on the built CLI |

#### AC-13: outcome contracts on workflow steps

| Claim | Tag | Evidence |
| --- | --- | --- |
| Validation keeps a step's parsed contract, refuses a malformed one with `WORKFLOW_INVALID` naming the step and the path with the contract's message, refuses one on an approval step, and refuses a first step whose first attempt is over its `maxSpendUsd` with the step named. | UNIT-VERIFIED | `workflow/validate.test.ts`: "an outcome contract on a step, parsed by the contract and kept on the normalized step", "a malformed outcome contract with WORKFLOW_INVALID naming the step and the path, with the contract's own message", "an outcome contract on an approval step, which writes no artifact", "checks a first step's outcome contract with the contract, so a first attempt over its maxSpendUsd is refused with the step named" |
| `workflow.schema.json` mirrors the request schema's outcome definition and rejects malformed step outcomes; the workflow receipt schema takes a step receipt with an outcome section, completed or partial. | UNIT-VERIFIED | `workflow/schemas.test.ts`: "mirrors the execution request schema's outcome definition exactly", "rejects a malformed step outcome: an unknown member, a numeric spend limit, too many attempts, a bad audio value", "takes a step receipt with an outcome section, completed or partial" |
| A run whose steps meet their contracts completes with each step receipt carrying its outcome section; a run whose clip misses its duration fails the clip, does not run the transcode on it, and does not complete. | LOCAL-INTEGRATION-VERIFIED | `workflow/outcome.ffmpeg.test.ts`: "completes a run whose steps meet their contracts, each step receipt carrying its outcome section", "fails a run whose clip misses its duration requirement: the clip fails, the transcode does not run, the receipt carries the outcome section" |
| The estimate accounts for every allowed attempt capped by `maxSpendUsd`, and refuses a step whose first attempt is over it. | MOCK-VERIFIED | `workflow/estimate.network.test.ts`: "accounts for a step's outcome contract: every allowed attempt, capped by its maxSpendUsd", "refuses a step whose first attempt is over its outcome contract's maxSpendUsd, naming it" |
| `vibe workflow validate docs/examples/workflows/outcome-image-to-video.yaml` exits 0. | UNVERIFIED | The planner's `outcome example workflow validates` check; the scenario test of AC-14 validates the same file in process |

#### AC-14: the specification's section 43 scenario

| Claim | Tag | Evidence |
| --- | --- | --- |
| On the mock providers and local FFmpeg, through the CLI path and through the HTTP API: capabilities are discovered, a routed image.generate with explicit requirements and a maximum budget is validated and run as a durable job that is held until its submitting client is gone, its receipt records provider, operation, attempts, cost, artifacts and the four verdicts, the committed workflow makes a video from it validated against duration and format and a final output with the FFmpeg transcode, every run completes with every verdict passed, and the normalized receipts of the two surfaces are deep-equal. | LOCAL-INTEGRATION-VERIFIED | `commands/outcome-scenario.ffmpeg.test.ts`: "validates, routes and runs the image as a durable job, runs the workflow, and gives equal receipts on both surfaces" |
| The commands documented for the scenario run keylessly from the scratch directory. | UNVERIFIED | The tester runs [the documented commands](../execution-api.md#end-to-end-without-a-key-an-image-and-a-video-under-outcome-contracts); this ledger records no result |

#### AC-15: receipt contract and compatibility

| Claim | Tag | Evidence |
| --- | --- | --- |
| The committed `m8-outcome.json` carries the contract, four passed verdicts, a probabilistic semantic record, one attempt's evidence and `outcome_met`; every earlier fixture has no outcome section and says semantic evaluation was not performed. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "the m8 fixture carries the outcome section: the contract, four verdicts, a probabilistic semantic record, the attempt evidence and the stop reason" |
| Every fixture, the new one included, validates with Ajv 2020 strict. | UNIT-VERIFIED | `execution/receipt-compat.test.ts`: "the current fixtures validate against the committed receipt schema (Ajv 2020, strict)" |
| An outcome receipt produced now has the members of the committed m8 fixture, and receipts produced without a contract have the members of theirs. | LOCAL-INTEGRATION-VERIFIED | `execution/receipt-compat.test.ts`: "an outcome receipt produced now has the members of the committed m8 fixture", "a receipt produced now has the members of the committed fixture of its kind" |
| The example client reads receipts with and without the outcome section, treats `partial` as not successful, and `check-receipt` prints the status and the outcome line. | LOCAL-INTEGRATION-VERIFIED | `api/example-receipt.test.ts`: "reads a receipt without an outcome section as before: no summary, and completed is a success", "summarizes the outcome section of an M8 receipt: the stop reason and the four verdicts", "treats a partial receipt, like a failed one, as not successful", "check-receipt prints the status and the outcome line and exits 0 for receipts with and without an outcome section" |
| An HTTP job with an outcome gets the receipt and loop state of the CLI job after normalization, and a synchronous execute gets the same verdicts on the CLI and MCP. | LOCAL-INTEGRATION-VERIFIED | `api/outcome-parity.network.test.ts`: "gives an HTTP job with an outcome the receipt and loop state of the CLI job after normalization", "gives a synchronous execute under an outcome contract the same verdicts on the CLI and MCP" |
| The OpenAPI document is what the generator renders from the served routes. | MOCK-VERIFIED | `api/openapi.test.ts`: "is what pnpm gen:openapi renders from the route table (run it after changing a route)" |
| `pnpm gen:openapi:check` exits 0. | UNVERIFIED | The tester's gate check; this ledger records no result |

#### AC-16: the operational benchmark

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm bench:ops` measures CLI startup, job submission latency, hashing throughput and restart recovery of the built CLI, prints JSON with hardware, operating system, versions, the commit and sample counts, reports a metric it could not measure as `not_measured` with a reason, makes no network or paid call and writes only to temporary directories unless given an output path. | UNVERIFIED | `scripts/bench-ops.mts`; no test runs it, by design: it is not referenced by any `test` script or vitest include. The tester runs `pnpm build && pnpm bench:ops` and checks `git status`; this ledger records no figure |
| No document in the repository states a benchmark figure, and none is committed as a results file. | UNVERIFIED | The judge greps the documents; no test covers documents |

#### AC-17: README separates available, experimental and planned

| Claim | Tag | Evidence |
| --- | --- | --- |
| README.md has the headings `## Available today`, `## Experimental` and `## Planned`, and every `vibe` command path named in the first two resolves in the live schema of the built CLI, and every `pnpm` script named there exists. | LOCAL-INTEGRATION-VERIFIED | `commands/readme-commands.test.ts`: "has the heading ## %s", "names in Available today and Experimental only vibe commands the live schema lists", "names in Available today and Experimental only pnpm scripts the root package.json defines" |
| The extraction finds group and action words in code and skips file names and flags, splits at headings outside fenced code only, and reads code, not prose. | UNIT-VERIFIED | `commands/readme-commands.test.ts`: "finds group and action words in code, and skips file names and flags", "splits sections at ## headings outside fenced code only", "reads code from fences and inline spans, not prose" |
| Capabilities verified only on mocks or local integration are under Experimental and say so, and unbuilt ones are under Planned. | UNVERIFIED | Reading README.md against this ledger's tags; no test judges wording |
| The keyless Available-today commands exit 0, and `bash scripts/sync-counts.sh --check` exits 0. | UNVERIFIED | The tester runs them; this ledger records no result |

#### AC-18: the public and engineering documents

| Claim | Tag | Evidence |
| --- | --- | --- |
| VISION.md and ARCHITECTURE.md exist at the root; ROADMAP.md, CONTRIBUTING.md and SECURITY.md describe the execution layer as experimental; `docs/migration/execution-engine.md` exists and is linked from README.md and `docs/docs.json`; the execution API and workflow pages document the outcome contract, the loop's bounds and check order, every stop reason, the receipt's outcome section, `partial`, the mock evaluator and the keyless scenario. | UNVERIFIED | The planner's `new root documents, ADR and migration guide exist` check; [the execution API page](../execution-api.md#outcome-contracts), [the workflow page](../workflows.md#outcome-contracts); no test covers documents |
| No em dash appears in these documents or in any Markdown file M8 added or changed; their relative links resolve; ARCHITECTURE.md's module map matches `packages/`. | UNVERIFIED | The planner's `no em dash in the public and M8 documents` and `no em dash in any Markdown file changed by M8` checks; the judge checks the links and the map |

#### AC-19: this ledger, the ADR and the migration slice

| Claim | Tag | Evidence |
| --- | --- | --- |
| This section maps AC-1 to AC-22 to test names with one tag per claim and no counts or results, lists known limitations and what is not built, and the [continuation](#continuation-the-specification-milestones-and-where-to-start-next) gives the state of every specification milestone 0 to 10 and where the next run should begin; ADR 0009 and the M8 slice of the migration plan exist. | UNVERIFIED | The planner's `ledger covers M8 and the continuation` check; no test covers documents |
| Every test name quoted in this section is found with `grep -F` in the file named beside it. | UNVERIFIED | Each was checked with `grep -F` when this section was written; the judge checks it again |

#### AC-20: project checks

| Claim | Tag | Evidence |
| --- | --- | --- |
| `pnpm build`, `pnpm lint`, `pnpm test`, `pnpm typecheck`, `pnpm gen:reference:check`, `pnpm agent-sync:check`, `pnpm gen:openapi:check`, `pnpm gen:models:check`, `bash scripts/sync-counts.sh --check` and `pnpm providers:check --offline` exit 0, and `pnpm -F @vibeframe/cli test:integration` passes, in this checkout and in a fresh clone. | UNVERIFIED | They are the tester's gate checks, and this ledger records no result from them |

#### AC-21: nothing earlier regresses

| Claim | Tag | Evidence |
| --- | --- | --- |
| Every command path listed before M8 is still listed. | LOCAL-INTEGRATION-VERIFIED | `commands/cli-compat.test.ts`: "still lists every baseline command path"; the judge compares the command headings of `git show 19e2cc1:docs/cli-reference.md` with the regenerated file |
| The existing keyless example `docs/examples/workflows/mock-image-to-video.yaml` validates and runs with no keys. | LOCAL-INTEGRATION-VERIFIED | `commands/workflow-example.ffmpeg.test.ts`: "validates against the committed workflow schema", "runs with no keys and returns a receipt with three completed steps, their artifacts and costs" |
| No M1 to M7 assertion was removed or loosened. | UNVERIFIED | The earlier test lines M8 changed are: in `jobs/states.test.ts`, the expected edge reasons now read a reason list (`[edge.reason].flat()`) and the `waiting_approval` and `queued` expectations from attempt-ending states also accept `improve`, which the new edge allows; in `execution/receipt-compat.test.ts`, an import line and the fixture list `CURRENT`, which gained `m8-outcome.json`; and comment lines in `workflow/estimate.network.test.ts` and `workflow/schemas.test.ts`, and an import line in `packages/sdk/src/client.test.ts`. The tester reads `git diff 19e2cc1..HEAD -- '*.test.ts'` and runs the suite |

#### AC-22: release hygiene

| Claim | Tag | Evidence |
| --- | --- | --- |
| CHANGELOG.md is untouched, no package version changed, the generated files are produced by their scripts, `docs/research` holds only `current-state.md`, commits follow the conventional format with no agent attribution, and nothing was pushed, published or released. | UNVERIFIED | The planner's `CHANGELOG is untouched`, `no package version changed` and `docs/research holds only current-state.md` checks and the `--check` commands of AC-20; the judge reads `git log 19e2cc1..HEAD` |

### Known limitations

- The only semantic evaluator is `mock`, which does not look at the content: whether an artifact matches its prompt is not judged by anything built.
- Every contracted attempt decodes its outputs from start to end once, which takes time in proportion to a video's length.
- The stalled rule compares an attempt with the one before it only, so a provider whose failures alternate keeps trying until the attempt limit.
- The mock video provider returns the same clip every time, so on the mock alone an improvement loop either stops as `not_retryable` (when the request states the `duration` the clip measures), `attempts_exhausted` or `stalled`; an attempt that meets the contract after one that missed is shown only on the fake provider network.
- Approving an improvement attempt over HTTP, and through `vibe workflow approve` for a workflow step, go through the same engine approval as the CLI path, but no test of their own covers them.
- Everything is verified on the mock providers, the fake provider network, loopback sockets and local FFmpeg on one machine, plus one manual run against a runtime on a second machine over Tailscale (M6, REMOTE-HOST-VERIFIED); no live provider or real evaluator was used.

### Not built in M8

These are out of scope for M8 and are not claimed anywhere above:

- AC-23, the optional free local transform remedy: no FFmpeg remux replaces a paid attempt when only the container format is unmet.
- AC-24, the optional contract-level approval point: a contract cannot hold every additional attempt for approval regardless of the policy threshold; only the policy's approval threshold holds one.
- a model-backed semantic evaluator, any live or paid evaluation, and semantic verdicts that drive a retry or a provider switch;
- prompt rewriting or enhancement between attempts, and switching provider because a requirement is unmet;
- a retry loop in synchronous `vibe operation execute`;
- outcome contracts and loops in the legacy `vibe generate`, `vibe build`, `vibe remix` and `vibe run` pipeline paths;
- content-aware requirements (black frames, motion, subtitle accuracy, reference preservation), signed receipts and provenance standards such as C2PA;
- benchmarks of paid providers or of media quality, published benchmark figures, and the benchmark in CI or `pnpm test`;
- operational intelligence (specification Milestone 10), and verification against a live provider or a real remote host.

### Keyless command sequence

From the repository root after `pnpm install` and `pnpm build`, with no provider key set, `vibe` as the built CLI (`node packages/cli/dist/index.js`), FFmpeg on the `PATH`, and `$SCRATCH` an empty directory:

```sh
cd "$SCRATCH"

# One attempt, judged: a 2-second mock clip against a 4 to 6 second contract is partial and exits non-zero.
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"frame.png"}' --json
vibe operation execute video.generate --params '{"provider":"mock","prompt":"a paper boat drifts","image":"frame.png","duration":2,"output":"short.mp4"}' \
  --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":4,"max":6}}}' --json

# A malformed contract is refused before anything runs (exit 2).
vibe operation validate video.generate --params '{"provider":"mock","prompt":"x","image":"frame.png","output":"x.mp4"}' --outcome '{"requirements":{"durationSeconds":{"min":6,"max":4}}}' --json

# Two attempts in a durable job, with the evidence of both (start the runtime in a second terminal first).
vibe runtime start --state-dir "$SCRATCH/state" --api-port 8787 --json
vibe job submit video.generate --state-dir "$SCRATCH/state" --params '{"provider":"mock","prompt":"a paper boat drifts","image":"frame.png","output":"retry.mp4"}' \
  --outcome '{"requirements":{"durationSeconds":{"min":4,"max":6}},"attempts":{"max":2}}' --wait --json   # ends failed: exits 1 with JOB_NOT_COMPLETED, the job in data.job
vibe job inspect <jobId> --state-dir "$SCRATCH/state" --json

# The outcome workflow: validated, estimated with its worst case, and run.
vibe workflow validate <repo>/docs/examples/workflows/outcome-image-to-video.yaml
vibe workflow estimate <repo>/docs/examples/workflows/outcome-image-to-video.yaml --json
vibe run <repo>/docs/examples/workflows/outcome-image-to-video.yaml --state-dir "$SCRATCH/state" --json
```

The second command prints the receipt in its error envelope with `status` `partial`, compliance failed with the range and `2.000 s`, and semantic `not_performed`.
The job ends `failed` with `OUTCOME_UNMET`, two attempts in `outcome.attempts` and `stopReason` `attempts_exhausted`.
[The execution API page](../execution-api.md#end-to-end-without-a-key-an-image-and-a-video-under-outcome-contracts) walks the whole section 43 scenario through the CLI and curl.

## Continuation: the specification milestones and where to start next

The specification this work follows (the execution engine specification, outside this repository) defines Milestones 0 to 10.
Their state on this branch at the end of M8:

| Milestone | State | Where it is recorded |
| --- | --- | --- |
| 0: Baseline and product evolution | Done: the repository audit, the baseline build and test status, the architectural weaknesses, the language and migration decisions. | [The current-state audit](current-state-2026-12.md), [ADR 0001](../adr/0001-typescript-core.md), [the migration plan](migration-plan.md) |
| 1: Unified execution contract | Done. | The M1 sections above, [ADR 0002](../adr/0002-execution-contract.md) |
| 2: Durable jobs | Done. | [The M2 section](#m2-durable-jobs-and-the-local-runtime), [ADR 0003](../adr/0003-durable-jobs-and-local-runtime.md) |
| 3: Policies and cost management | Done. | [The M3 section](#m3-execution-policies-and-budget-accounting), [ADR 0004](../adr/0004-policies-and-budget-accounting.md) |
| 4: Media workflows | Done. | [The M4 section](#m4-declarative-media-workflows), [ADR 0005](../adr/0005-declarative-workflows.md) |
| 5: Execution API and SDK | Done; the SDK is used from the workspace and not published. | [The M5 section](#m5-the-http-execution-api-and-sdk), [ADR 0006](../adr/0006-execution-api-and-sdk.md) |
| 6: Eikonexus-ready integration | Done on VibeFrame's side: the integration contract, the example client, caller correlation, receipt compatibility and fixtures. The integration into Eikonexus itself is a separate repository task and has not been done. | [The M6 section](#m6-caller-context-runtime-identity-and-remote-operation), [ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md) |
| 7: Capability-aware routing | Done. | [The M7 section](#m7-routing-placement-and-local-resources), [ADR 0008](../adr/0008-routing-and-placement.md) |
| 8: Outcome-oriented execution | Done, except the two optional items AC-23 and AC-24 listed under not built; the only semantic evaluator is a mock. | This M8 section, [ADR 0009](../adr/0009-outcome-contracts-and-bounded-improvement.md) |
| 9: Remote and local execution | Partly done. | Below |
| 10: Operational intelligence | Not started. | Below |

Milestone 9 is partly done by earlier milestones.
Built: runtime identity (M6), client reconnection with resumable event streams (M5), remote artifact transfer by upload, import and download over HTTP (M5), runtime profiles and a non-loopback bind guarded by tokens (M6), resource-aware local concurrency and a report of local resources (M7), and one local generation adapter for image.generate (M7).
Not built:

- secure remote runtime configuration: TLS termination, relays or tunnels, more than one user, token scopes beyond the API and approval tokens, and rate limiting (today a remote runtime is reached over plain HTTP behind a proxy or a private network the operator provides);
- CLI commands to upload an artifact to or download one from a runtime;
- local execution adapters for operations other than image.generate, GPU or acceleration-backend detection, and a local video generation path;
- validation of the security boundaries and of jobs completing independently of the client against a runtime on a real second host; every remote claim so far is verified on loopback across processes on one machine.

Milestone 10 (operational intelligence: evidence-backed routing, reliability, cost, latency, resource utilization and quality evaluation) is not started.
Nothing ranks providers by history, latency or quality, no reliability estimate exists, and no learned behavior is built.
The specification asks for adaptive behavior only when enough reliable evidence exists, and the evidence it would need (receipts of real provider runs, real failures and real costs) has not been gathered: everything so far ran on mocks, the fake provider network and local FFmpeg.

Where the next run should begin: Milestone 9's unbuilt parts, starting with secure remote runtime configuration and a verification of the runtime on a real second host (the security boundaries, client disconnection and artifact transfer across machines), followed by a live verification of M1 to M8 against real providers under explicit spending approval from the user.
Milestone 10 should start only after those runs have produced receipts worth learning from, beginning with read-only reports over the recorded evidence before any adaptive routing.

### Fixes after the M8 gate

The M8 review left three non-blocking findings open at the gate, and the judge noted that `vibe job submit --wait` exited 0 for a job that ended failed.
The stall, `--wait`, mock video and check-order rows have tests that failed on the gated code and pass now; the replacement row is tested on the new helper that replaced the hidden sibling file, and the ledger row is the ledger alone.
The later rows came from running the example client against a runtime on another host, and from running the suite without FFmpeg as the CI runner does.

| Claim | Tag | Evidence |
| --- | --- | --- |
| Two identical retryable provider refusals in a row (for example two rate-limit answers) are not a stall: an attempt whose execution failed produced no artifact to measure, and the loop goes on to the attempt limit. | MOCK-VERIFIED | `runtime/outcome-loop.ffmpeg.test.ts`: "two identical retryable refusals in a row are not a stall: the loop goes on to the attempt limit" |
| An attempt that may replace an earlier attempt's delivered output keeps the earlier bytes in the artifact store and puts nothing beside the user's file, so a runtime that dies mid-attempt leaves no hidden file in the user's directory; the bytes are copied back from the store when the attempt writes nothing or throws. | UNIT-VERIFIED | `runtime/replace-output.test.ts` |
| `vibe job submit --wait` exits 1 with `JOB_NOT_COMPLETED`, the job in `data.job`, when the job ends failed, cancelled or with an unknown outcome, locally and over HTTP, as `vibe workflow ... --wait` does for a run. | LOCAL-INTEGRATION-VERIFIED | `api/cli-remote.test.ts`: "exits with JOB_NOT_COMPLETED from submit --wait when the job ends failed, locally and over HTTP, with the job in data" |
| The user-retry spend-limit refusal has its own ledger row (above, in the M8 done-when ledger). | UNVERIFIED | Ledger only |
| In a durable job the mock video provider may leave out `output`: the video is rendered into the artifact store's staging directory and kept only in the store, and nothing is written into the job's workspace; outside a job it still needs an output and names `vibe job submit`. Found when the example client, which collects results by download and names no output, could not use the mock provider against a runtime on another host. | LOCAL-INTEGRATION-VERIFIED | `runtime/mock-video-no-output.ffmpeg.test.ts`; `api/example-client.process.test.ts`: "runs the whole flow on the free mock provider: no output on the runtime's host, and a running job that cannot be cancelled is reported, not failed" |
| The example client reports a job it cannot cancel (one the runtime already runs on its own machine) and follows it to its end, instead of failing the flow. | LOCAL-INTEGRATION-VERIFIED | Same process test |
| `operation execute` refuses a contract allowing more than one attempt with `USAGE_ERROR` before it checks for FFmpeg, so a machine without FFmpeg hears what is wrong with the request. | UNIT-VERIFIED | `execution/outcome.test.ts`: "operation execute refuses more than one attempt and names vibe job submit", run with FFmpeg off the PATH |
| Every test that needs FFmpeg skips where it is absent: the suite passes with FFmpeg off the PATH, as on the CI runner. | LOCAL-INTEGRATION-VERIFIED | `VIBE_TEST_INTEGRATION=1 vitest run` in `packages/cli` with a PATH holding every tool but ffmpeg and ffprobe |

## Live acceptance run, 2026-12-14

The first run of the execution layer against a live, paid provider, following the specification's long-term acceptance scenario.
One machine, the built CLI at `main` after 0.118.2, an isolated home directory, only `GOOGLE_API_KEY` and `XAI_API_KEY` passed to the runtime, and a runtime policy of `--max-spend 2.00`.
It billed $0.13 in all: $0.02 for the still (Grok's image charge is not reported, so this is the catalog estimate) and $0.11 for the clip (reported by xAI).

### What it checked

| Claim | Tag | Evidence |
| --- | --- | --- |
| A request that names no provider is routed by `--routing-policy cheapest --max-cost-usd 0.05` among the providers with a key, with the reason for every candidate. | LIVE-VERIFIED | `vibe operation estimate image.generate`: OpenAI ineligible (`missing_key`), Gemini and Grok eligible, mock `named_only`; winner `grok/grok-imagine-image` at $0.02. |
| An image job submitted without `--wait` completes after the submitting client has exited, and a later client reads it. | LIVE-VERIFIED | `vibe job submit` returned at once; a separate `vibe job inspect` saw `completed`. |
| The image is validated against an outcome contract with four verdicts. | LIVE-VERIFIED | Execution, integrity, technical and compliance passed: a 1280x720 PNG, `format` image/png, `aspect_ratio` 16:9; stop reason `outcome_met`, 1 attempt. |
| The receipt records the routing decision, the caller context, the cost and its basis, and the outputs by sha256. | LIVE-VERIFIED | Receipt of the image job; caller `acceptance-scenario`, correlation id `live-1`. |
| A workflow uses that image to generate a video, validated against its duration and format, then transcodes it locally. | LIVE-VERIFIED | `vibe run` of a two-step workflow with an `image` input: Grok 1.5 Lite 480p, 5.042 s, `video/mp4`, verdicts all passed, then `media.transcode`; workflow budget $0.50, $0.11 settled. |
| The provider's reported charge settles the reservation. | LIVE-VERIFIED | Reservation $0.10, settled at $0.11 `reported`. The reservation was below the charge: fixed in #485, which prices a Grok clip at the length xAI returns and rounds up to the cent. |
| Over the HTTP API, a client finds the job by correlation id, reads its receipt, downloads the artifact by hash, and reads the workflow run; without a token it gets 401. | LIVE-VERIFIED | `GET /v1/jobs?correlationId=live-1`, `/v1/jobs/{id}/receipt`, `/v1/artifacts/{sha256}` (bytes matched the receipt hash), `/v1/workflows/runs/{runId}`. |
| The runtime refuses an API allowed root that contains its state directory. | LIVE-VERIFIED | `--api-allow-root` around the state directory: `USAGE_ERROR` before start. |

### What it did not check

- Any provider other than Grok, and any paid run on another machine.
- A retry: both contracts were met on the first attempt, so the bounded improvement loop did not run.
- Approval: the policy had no approval threshold, so no job waited for a person.
- The TypeScript SDK and the MCP tools: the API was called with `curl` and the CLI.
- Grok's clips carry an extra cover-art video stream (mjpeg); the integrity check counts it and passes, and the transcode drops it.


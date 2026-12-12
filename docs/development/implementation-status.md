---
type: Reference
title: "Implementation Status: Execution Contract (M1)"
description: "What the M1 execution contract slice actually does, how each claim was verified, and the commands that were run with their exit codes."
tags: [execution-contract, status, verification]
---

# Implementation Status: Execution Contract (M1)

This ledger records what the M1 slice of the execution contract does and how each claim was verified.
It was written on 2026-12-12 against commit `f22563c` (`feat: capability list and operation execute commands and MCP tools`) on Node v22.23.3, pnpm 9.15.4 and FFmpeg 8.1 on macOS.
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
| The listing describes `image.generate`, `media.resize`, `media.thumbnail` and `media.inspect` with media types, a parameter schema, execution mode, cost and location. | UNIT-VERIFIED | `execute.test.ts`: "describes the four operations with parameters, cost, mode, and location" |
| The `image.generate` providers, models, aliases and defaults equal what the catalog returns through `listModels()` and `defaultModel()`, plus the mock. | UNIT-VERIFIED | `execute.test.ts`: "lists exactly the catalog's image providers and models, plus the mock" |
| The new non-test source contains no catalog model id literal. | UNIT-VERIFIED | `grep -rnE 'gpt-image\|nano-banana\|grok-imagine'` over the new source files, excluding tests, matched nothing (exit 1) |
| `vibe capability list --json` runs with no keys, no `.env` and an empty config home. | LOCAL-INTEGRATION-VERIFIED | `operation.test.ts`: "lists the four operations as JSON without keys"; the keyless run below |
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
| The committed schemas compile under Ajv (draft 2020-12), every capability descriptor validates, and mock receipts validate while malformed ones (wrong version, cost without fields, `md5` hash, extra `apiKey` field, no `executionId`) do not. | UNIT-VERIFIED | `schemas.test.ts`: "each has an $id and the contract's schema version", "validate every capability descriptor", "validate requests", "validate a mock receipt and reject a malformed one" |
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

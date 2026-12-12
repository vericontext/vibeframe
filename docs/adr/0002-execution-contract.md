---
type: Decision
title: "ADR 0002: The Execution Contract"
description: "The shape of VibeFrame's versioned execution contract (operations, capability descriptors, requests, receipts, artifact records and validation) and the decisions behind it, as built in M1."
tags: [adr, architecture, execution-contract]
---

# ADR 0002: The Execution Contract

- Status: Accepted
- Date: 2026-12-12
- Scope: the execution contract as built in M1 (`packages/cli/src/execution/`, `packages/cli/schemas/execution/`, `vibe capability list`, `vibe operation execute`, the MCP tools `capability_list` and `operation_execute`)

## Context

Before M1, every media operation in VibeFrame had its own command, its own flags and its own JSON envelope.
An agent could discover commands through `vibe schema --list`, but there was no single machine-readable description of what an operation takes, produces, costs and where it runs, and no single record of what one run read, wrote and cost.
Paid generations already wrote a take and a ledger line through `withTake` (`packages/cli/src/takes/record.ts`), but free local work wrote nothing, and nothing tied inputs to outputs by content hash outside the take graph.

[The migration plan](../architecture/migration-plan.md) sets the direction: wrap the existing executors behind one versioned contract, one operation at a time, without changing any existing command.
[ADR 0001](./0001-typescript-core.md) decides that the core is TypeScript inside `packages/cli`.
This ADR records the contract's shape and the decisions made while building the M1 slice.
It describes the code at commit `f22563c` and later, not a plan.

## The contract

The contract lives in `packages/cli/src/execution/`.
`contract.ts` holds the types and `CONTRACT_VERSION`, `capabilities.ts` builds the descriptors, `execute.ts` holds the one execute path, `artifacts.ts` builds artifact records and runs technical validation, `mock-image.ts` is the deterministic mock image provider, and `local-media.ts` runs FFmpeg and ffprobe.
`index.ts` re-exports the public surface.

### Operations

M1 has four operations, listed in `OPERATION_IDS`:

- `image.generate`: one image from a text prompt, through a catalog image provider (paid, records a take) or the built-in mock provider (free, local, deterministic).
- `media.resize`: scale an image or video to exactly width by height with FFmpeg.
- `media.thumbnail`: one frame of an image or video, scaled to cover width by height and center-cropped to it.
- `media.inspect`: ffprobe's streams and container format, returned in the receipt's `result`.

Operation ids are `<family>.<action>`.
They are not CLI paths: every operation runs through the same command (`vibe operation execute <operation>`) and the same MCP tool (`operation_execute`).

### Capability descriptor

A capability descriptor (`CapabilityDescriptor`) is the machine-readable description of one operation.
It has:

- `schemaVersion` (the contract version) and `capabilityVersion` (the version of this operation's descriptor).
- `operation` and a one-line `description`.
- `inputMediaTypes` and `outputMediaTypes` as MIME types.
- `parameters`: a JSON Schema object with `additionalProperties: false`, its `required` list and one entry per parameter (type, description and optional `enum`, `pattern`, `minLength`, `minimum`, `maximum`).
- `providers`: for `image.generate`, one entry per provider with `mock`, `location`, `cost`, the catalog `models` it serves, its `defaultModel` and the request `parameters` it accepts; empty for local operations.
- `executionMode`: `sync` for every M1 operation.
- `cost`: `kind` (`free` or `paid`), a human-readable `basis` and a `unit`.
- `location`: `local` or `remote` for the operation's default path; each provider states its own.

The `image.generate` descriptor is built on every call from `IMAGE_GENERATOR_PROVIDERS` and the model catalog through `listModels()` and `defaultModel()`.
A catalog edit therefore changes the listing without a code change, and the execution module contains no model id literal.
The mock provider is appended to that list by the execution module (see below).

### Execution request

An execution request (`ExecutionRequest`) is an `operation` id, a `params` object and an optional `schemaVersion`.
The request schema fixes only this envelope; the params are checked against the operation's descriptor at run time, because the provider and model enums come from the catalog.

### Receipt

A receipt (`Receipt`) records one run:

- `schemaVersion`, `executionId` (`exec_<base36 time>_<8 hex>`), `operation` and `status` (`completed` or `failed`).
- `request`: the params as asked.
- `provider` and `model`: `null` for local operations; `mock` and `null` for the mock provider; the provider id and the catalog model id for a real provider.
- `inputs` and `outputs`: artifact records.
- `timing`: `startedAt`, `finishedAt` and `durationMs`.
- `cost`: one cost summary (see "Money").
- `validation.technical` with a status (`passed`, `failed` or `skipped` when there is no output to check) and its checks, and `validation.semantic` fixed at `not-performed`.
- `result` for operation data that is not a file (the probe of `media.inspect`).
- `takeId` for a paid generation that recorded a take.
- `error` (`code`, `message` and the provider error `kind` when there is one) on a failed receipt.

### Artifact record

An artifact record (`Artifact`) describes one file an execution read or wrote: `role` (`input` or `output`), absolute `path`, `hash` (`algorithm` and `value`), `bytes`, `mediaType` (`image`, `video`, `audio` or `other`), `mimeType`, and `width` and `height` for images and video.
The MIME type comes from the file's leading bytes (`detectMime` in `artifacts.ts`), never from its name, so a JPEG saved as `.png` is reported as `image/jpeg`.
Image dimensions are read from the PNG, JPEG or GIF header; other images and video are probed with ffprobe.

### Validation

There are two layers.

Request validation runs before anything executes, and a request that fails it is refused (see "Strict rejection").
A refusal returns a `StructuredError` from `commands/output.ts`, never a receipt.

Technical validation runs after the operation, on each expected output: `exists`, `mime` (the detected type equals the type the output's extension promises) and `dimensions` (when the request fixes a size: the mock provider's width and height, a real provider's `size`, and the width and height of `media.resize` and `media.thumbnail`).
A failed check turns the receipt's status to `failed` with error code `VALIDATION_FAILED`.
A run that fails inside the provider or FFmpeg also returns a failed receipt (with the provider error code and kind, or `EXECUTION_FAILED`), so a caller always sees what ran and what it cost.
The CLI and MCP surfaces turn a failed receipt into a structured error that carries the receipt in `data.receipt` (`receiptFailure` in `execute.ts`).

Semantic validation (does the image show what the prompt asked for) is not performed in M1, and the receipt says so explicitly rather than omitting the field.

## Decisions

### One execute path, wrapping the existing executors

`executeOperation(request, ctx)` in `execute.ts` is the only way to run an operation.
The CLI command `vibe operation execute` and the MCP tool `operation_execute` both call it; `vibe capability list` and `capability_list` both call `listCapabilities()` and `getCapability()`.
A real `image.generate` calls the existing `executeImageGenerate` from `commands/ai-image.ts`, the same function behind `vibe generate image`, the `generate_image` MCP tool and `vibe run`.
That function opens the adapter through `createImageGenerator`, saves the file and records the take through `withTake` exactly once.
The contract adds no second generation path and changes no existing command.

The path has two phases.
A prepare phase checks the request and returns either a refusal or a run closure, and writes nothing.
The run phase executes, hashes and validates outputs, and builds the receipt.

### Content hash: sha256 via node:crypto

Artifacts are hashed with sha256 through `hashFile` in `packages/cli/src/takes/take.ts`, the same function the take graph uses for take outputs.
The algorithm is named in every record (`hash.algorithm`), and the receipt schema accepts only `sha256` in this version.

BLAKE3 was considered and not chosen:

- Node has no built-in BLAKE3.
  Using it means a native addon or a wasm package, and ADR 0001 explains why native code is costly here: the CLI and MCP server are esbuild bundles, the MCPB bundle has no `node_modules`, and the publish workflow builds once on Linux.
  A wasm build avoids that but adds a dependency for a hash Node already provides in native code.
- Takes already store sha256.
  Using BLAKE3 for receipts would split the hashes in two: a receipt output and the take it links to would name the same bytes by different digests, and a consumer could not join them without rehashing.
  With sha256 in both, the network contract test asserts that the take's `outputs[0].sha256` equals the receipt's `outputs[0].hash.value`.
- Hashing speed does not matter at M1 sizes.
  Outputs are single images and short clips, the hash runs in native code inside `node:crypto`, and provider latency or FFmpeg dominate every run.

Because the algorithm is a field, a later contract version can add another algorithm without changing the record's shape.
Adopting BLAKE3 or a content-addressed store is out of M1's scope.

### Money: USD as a number, with its basis

`cost` is `{ usd, currency: "USD", basis, verified }`.
`usd` is a JSON number of US dollars, the same representation the take and the ledger use.

- For a real provider, the figure and its basis are copied from the take `withTake` wrote (`imageCost` in `execute.ts` reads it back with `readTake`), so the receipt and the take cannot disagree.
- When takes are off (`VIBE_TAKES=off`) there is no take to read, and the receipt carries the catalog estimate from `estimateImageCostUsd` with basis `estimate`.
- The mock provider and local operations carry `usd: 0` with basis `none`.
- A provider failure with no take carries `usd: 0`, basis `none` and `verified: false`, because whether anything was billed is unknown.

`basis` reuses the take's `TakeCostBasis` values (`reported`, `metered`, `estimate`, `upper-bound`) and adds `none` for work that bills nothing.
`verified` is derived from the basis, not set independently: it is true for `reported` and `metered`, and for `none` on local and mock work, where zero is exact; it is false for `estimate` and `upper-bound`.
The CLI's success envelope sets `costUsd` from `cost.usd` and `costEstimated` from `!cost.verified`.

Integer minor units (cents or micro-dollars) were not adopted, because the take graph and ledger already use a number of dollars and a second representation would need conversion at the one place the two must match.

### Receipts are returned, not persisted

A receipt is returned to the caller (printed by the CLI, returned by the MCP tool) and is not written anywhere.
There is no receipt store, no receipt file and no `receipt show` command in M1.

The take remains the only durable cost record.
A paid receipt links to it through `takeId`, and its `cost` is a summary copied from that take; it holds no usage records, prices or ledger lines of its own.
This keeps spend accounting in one place: `vibe take list`, `vibe take log`, the ledger and `--max-cost` see a contract generation exactly as they see `vibe generate image`.
The take's `origin` records the surface (`via: "cli"` with `command: "operation execute"`, or `via: "mcp"` with `command: "operation_execute"`).
Free work records no take and no ledger line, as before M1.

The cost of this choice is that a free local run leaves no durable record beyond its output file.
Persisting receipts is a later decision.

### The mock provider lives in the execution module

The mock provider is selected by naming `provider: "mock"` on `image.generate` and is never chosen by default.
It is implemented in `mock-image.ts`: a dependency-free PNG encoder on `node:zlib` that draws a gradient and checker pattern from the sha256 of the canonical request (operation, provider, prompt, width, height and seed, but not the output path).
The same request therefore always writes the same bytes, which makes it usable as a fixture across runs and machines.

It is not registered in the `@vibeframe/ai-providers` image registry, the provider resolver, `vibe doctor`, `vibe setup` or the model catalog.
Its descriptor entry is added in `capabilities.ts` with `mock: true`, `location: "local"`, `cost: "free"` and no models.
Registering it as a provider would have made it reachable from `vibe generate image`, provider fallback, doctor output and the catalog, where a fake provider could be picked by accident or mistaken for a real one.
Keeping it inside the contract means it exists only where a caller asks for it by name, and every receipt it produces says `provider: "mock"`.

### Strict rejection

A request is refused, with a `USAGE_ERROR` (or `NOT_FOUND` for a missing input, `API_KEY_MISSING` for a missing key) and nothing written, when:

- the `schemaVersion` is given and is not the contract's;
- the operation is unknown;
- `params` is not an object;
- a parameter is not in the descriptor, has the wrong type, or breaks its `enum`, `pattern`, `minLength`, `minimum` or `maximum`;
- a required parameter is missing;
- the provider is not listed for the operation, the model is not in the catalog for that provider, or the model is retired;
- a parameter is not one the chosen provider takes (for example `width` for `openai`, or `size` for `mock`);
- the output extension is not one the operation writes, or the mock provider is asked for a non-PNG output or no dimensions;
- the input file does not exist, the output equals the input, or FFmpeg is missing;
- `time` is given to `media.thumbnail` for a still image;
- the provider's API key is missing (the `ApiKeyError` from `executeImageGenerate` is raised before the provider is reached).

Unknown parameters are refused rather than ignored because an ignored parameter silently changes what a caller paid for: a misspelled `size` would still bill a generation at the default size.
The CLI exits non-zero (2 for a usage error) and prints the project's JSON error envelope; the MCP tool returns `success: false` with the structured failure.

### Schema location and versioning

The JSON Schemas are committed in `packages/cli/schemas/execution/`: `capability.schema.json`, `request.schema.json` and `receipt.schema.json`.
They use JSON Schema draft 2020-12, and each has an `$id` under `https://vibeframe.ai/schemas/execution/`.
Every object with a fixed shape sets `additionalProperties: false`; only the free-form `params` of a request and the `request` and `result` of a receipt are open objects.
`schemas.test.ts` compiles them with Ajv (a dev dependency only) and validates every capability descriptor, requests, and receipts from the mock, real-adapter and local paths against them; a field added to the TypeScript types without the schema fails that test.

`CONTRACT_VERSION` in `contract.ts` is `"1"`, and each schema pins `schemaVersion` to the same constant.
The version and the schemas change together.
Adding an optional field, an operation or a provider is a compatible change within a version only if the schemas are updated in the same commit; removing or retyping a field is a new contract version.
`capabilityVersion` versions one operation's descriptor independently of the contract.

## Consequences

Positive:

- An agent can discover operations, parameters, cost and providers from one JSON listing that follows the catalog, and run any of them through one command or tool.
- Every run returns one record with inputs and outputs by sha256, joinable with the take graph.
- Paid work through the contract is visible to the existing take, ledger and cost tooling with no new accounting path.
- The mock provider makes the whole path testable and demonstrable with no key and no network.
- The JSON Schemas let a non-TypeScript consumer validate descriptors and receipts.

Negative:

- Receipts are not persisted, so a local operation leaves no durable record of its own.
- `usd` is a floating-point number, so sums across many receipts inherit floating-point rounding, as the ledger already does.
- The schemas live in the repository but are not in the published `@vibeframe/cli` tarball (its `files` field ships `dist`, `README.md` and `CONTEXT.md`), so a consumer of the npm package cannot load them from it yet.
- Every M1 operation is synchronous; long-running work such as video generation needs an asynchronous mode and job handling before it can join the contract.
- Technical validation checks dimensions for a real provider only when the request fixes a `size`; a ratio or resolution request is checked for existence and type only.
- Only `image.generate` and three local operations are behind the contract; every other command still runs on its own path.

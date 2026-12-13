---
type: Reference
title: "Migration Plan: Executors Behind The Execution Contract"
description: "How VibeFrame's existing executors move behind a versioned execution contract one operation at a time, what stays as it is, and the compatibility rules every step keeps."
tags: [architecture, execution-contract, migration]
---

# Migration Plan: Executors Behind The Execution Contract

This plan describes how the existing executors move behind a versioned execution contract over several milestones without breaking any command.
It is written at commit `bf7ec34`, before any of the contract exists, except for the M2, M3, M4, M5, M6, M7 and M8 sections, which record what those milestones built.
The repository it starts from is described in [the current-state audit](../research/current-state.md).
The language decision behind it is [ADR 0001](../adr/0001-typescript-core.md).

## What the contract is

The execution contract is one way to discover and run a media operation, whatever surface asks for it.
It has four parts:

- **Capability descriptors**: one machine-readable entry per operation (for example `image.generate` or `media.resize`) naming its inputs, outputs, parameter schema, execution mode, cost characteristics, whether it runs locally or calls a remote provider, and for remote operations the providers and models it accepts.
- **Execution requests**: an operation id plus parameters, validated strictly against the descriptor before anything runs.
- **One execute path**: the function every surface calls to validate a request, run it and build the result.
- **Receipts**: a versioned record of one execution, with the request, input and output artifacts by content hash, timing, cost, technical validation results and, for paid work, a link to the take.

Descriptors, requests and receipts each get a committed JSON Schema, so a consumer can validate them without reading TypeScript.

## Principle: wrap, do not rewrite

The contract calls the executors that exist; it does not replace them.
Today every paid generation already runs through an `execute*` function that calls `withTake` once, and that function is already reached from the CLI, MCP tools and `vibe run`.
The contract becomes one more caller of the same function.
An executor moves behind the contract when a descriptor and a handler exist for it, not when its command changes.

Routing an existing command (`vibe generate image`, `vibe edit ...`, `vibe media ...`, `vibe run`) through the contract is a separate, later decision.
When it happens, the command's flags, JSON envelope and take behavior must stay byte-for-byte compatible with the snapshot tests.

## The M1 slice

M1 proves the contract with one remote operation and three local ones.
Everything in this section is planned; none of it exists at `bf7ec34`.

| Operation | Kind | What runs | Existing code it reuses |
| --- | --- | --- | --- |
| `image.generate` | remote, paid | The existing image executor with a real `ImageGenerator` adapter | `executeImageGenerate` in `packages/cli/src/commands/ai-image.ts`, which calls `withTake`; `createImageGenerator` through `openImageGenerator` in `packages/cli/src/commands/_shared/image-jobs.ts` |
| `image.generate` with provider `mock` | local, free | A deterministic image encoder inside the execution module, for keyless tests and demos | None; the mock is never added to the ai-providers registries, the provider resolver, `vibe doctor`, `vibe setup` or the catalog |
| `media.resize` | local, free | FFmpeg as an external process | `execSafe` in `packages/cli/src/utils/exec-safe.ts`, `ffmpegToolsAvailable` in `packages/cli/src/commands/_shared/ffmpeg-gate.ts` |
| `media.thumbnail` | local, free | FFmpeg as an external process | Same as `media.resize` |
| `media.inspect` | local, free | ffprobe as an external process | Same gate; fills the gap that `vibe media info` cannot report image dimensions |

The planned shape, as recorded in the M1 plan:

- New code lives in one module, `packages/cli/src/execution/`, and the JSON Schemas in `packages/cli/schemas/execution/`.
- Two hand-written Commander commands, `vibe capability list` and `vibe operation execute <operation> --params <json>`, and two manifest tools, `capability_list` and `operation_execute`, all call the same contract functions.
- The `image.generate` descriptor reads its providers and models from the catalog (`listModels`, `findModel`, `defaultModel`), so a catalog edit changes the listing without a code edit, and no model id is written in contract code.
- A request with an unknown operation, an undefined parameter, or a provider or model the descriptor does not list is refused with a structured error before anything runs, and leaves no output file and no take.
- For a real provider, the receipt reads cost, cost basis and take id back from the take `withTake` wrote, so there is exactly one cost record; the receipt carries a summary and the link.
- Artifact hashes reuse `hashFile` (sha256) from `packages/cli/src/takes/take.ts`, the same hash takes already store.

M1 adds no durable jobs, no persistent state, no receipt store, no new provider adapters and no new operation families.

## The M2 slice

M2 adds durable jobs and a local runtime on top of the contract.
This section was added at commit `e397805` and describes what was built; the decisions and their reasons are in [ADR 0003](../adr/0003-durable-jobs-and-local-runtime.md).

### What moved in M2

- **Execution requests can run as durable jobs.**
  `vibe job submit <operation> --params <json>` and the MCP tool `job_submit` hand an execution request to a local runtime (`vibe runtime start`), which persists it as a job and runs it after the submitting process has exited.
  `vibe job inspect`, `job list`, `job events`, `job cancel` and `job retry`, with matching MCP tools, follow and control it, and `vibe runtime status` and `runtime_status` report whether a runtime is running.
- **The execute path is split in two.**
  `prepareOperation()` in `packages/cli/src/execution/execute.ts` runs every M1 check and refusal and returns a run or a plan without running it; `executeOperation()` is built on it and behaves as in M1.
  The runtime calls `prepareOperation()` at submit and again when the job starts, so a refused request never becomes a job.
- **`video.generate` is the first asynchronous operation.**
  Its descriptor has `executionMode: "async"`, lists the providers in `VIDEO_GENERATOR_PROVIDERS` with their catalog models, and is built in `packages/cli/src/execution/video-generate.ts` with no model id literal.
  It runs only as a durable job, through the existing `executeVideoGenerate` with `wait: false`, so its take is recorded by `withTake` at submit and settled once by `settleSubmittedTake` when the job finishes.
  `vibe operation execute video.generate` is refused with a hint to submit a job.
- **Provider requests gained two narrow tools.**
  `withSingleAttempt` in `packages/ai-providers/src/shared/http.ts` turns off `providerRequest`'s retries for one call tree, and the job path wraps the paid submit in it.
  `fetchVideo` on `VideoGenerator`, implemented by every registered video provider, returns the downloaded bytes with the size and digest the server declared, so the job can verify them.
- **New state, in one directory.**
  The job journal, the runtime lock and the content-addressed artifact store live in one state directory: `--state-dir`, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`.
  Nothing is created there until a runtime starts on it; the read commands create nothing.
- **Receipts of jobs are kept.**
  A job stores its receipt, with the job's id in the receipt's optional `jobId` field.
  A receipt from `vibe operation execute` is still returned and not stored.

### What stays in M2

- `vibe operation execute`, `vibe capability list` and their MCP tools need no runtime and behave as in M1 for every sync operation.
- `.vibeframe/jobs` records and `vibe status job` are unchanged and need no runtime.
  Durable jobs are bridged to them, not migrated: a durable job writes no legacy record, `vibe status job` never reads the journal, and a take is settled by whichever path owns its provider job.
- `vibe generate video`, `generate music`, `vibe build`, `vibe render` and the other existing asynchronous commands keep their current path and their job records.
- The take graph is still the only spend record, the catalog the only source of model ids, and the tool manifest the only place MCP tools are defined.

### Relation to the later direction

The later direction below is unchanged.
M2 delivers the durable jobs named in its second item, building beside the job records `vibe status job` reads rather than on them; moving the existing asynchronous commands onto durable jobs is still a separate decision.

## The M3 slice

M3 adds execution policies and budget accounting on top of the contract and the durable jobs.
This section was added at commit `9f68cbc` and describes what was built; the decisions and their reasons are in [ADR 0004](../adr/0004-policies-and-budget-accounting.md).

### What moved in M3

- **One execution policy per state directory.**
  `<stateDir>/policy.json` names the allowed operations, providers and models, local-only, how unpriced work is handled, an approval threshold, the most attempts and the longest duration per job, and a shared spend limit.
  `vibe policy set` writes it and `vibe policy show` and the MCP tool `policy_show` read it; no MCP tool writes it.
  With no file nothing is restricted.
- **The policy is enforced in the contract.**
  `prepareOperation()` in `packages/cli/src/execution/execute.ts` resolves the provider and model, prices the request, and calls `evaluatePolicy()` from `packages/cli/src/policy/policy.ts` before any key is resolved or any path is checked.
  `vibe operation execute`, `vibe job submit`, their MCP tools, a direct `executeOperation()` call, and the runtime at dispatch and retry all get the same structured refusal (`POLICY_DENIED` with `data.rule`) before any provider request.
- **The contract can validate and estimate.**
  `validateOperation()` and `estimateOperation()` run the same steps without running anything, behind `vibe operation validate|estimate` and `operation_validate`, `operation_estimate`.
  Estimates come from the model catalog only (`packages/cli/src/execution/estimate.ts`); an unpriced request is `unknown`, with no amount and no tier bound in its place.
- **Decimal money.**
  `packages/cli/src/policy/money.ts` holds every policy and budget figure as `bigint` micro-dollars and serializes it as a decimal string; estimator floats cross into it once, rounded half-up at six decimals.
- **A budget ledger in the job store.**
  The store commits each reservation, settlement and release in the same transaction as the job it belongs to, and checks that a reservation fits under the limit synchronously before it writes, so concurrent jobs cannot reserve more than the limit.
  `STORE_SCHEMA_VERSION` is 2, and a version 1 journal opens through the `from: 1` migration.
  `vibe budget show` and `budget_show` report limit, reserved, settled and remaining.
- **Jobs reserve, settle and wait for approval.**
  The engine reserves a priced paid job's estimate when it is accepted or retried, and closes the reservation on the state that ends the attempt: settled when the provider may have billed, released when it did not, and held in `unknown_external_state`.
  A request over the approval threshold waits in the new `waiting_approval` state until the user runs `vibe job approve|reject`, or an agent rejects it with `job_reject` (only the user approves).
  The runtime enforces the policy's maximum attempts at retry and its maximum duration on each tick.
- **Receipts carry accounting.**
  A receipt gains an optional `accounting` object (the policy decision, the reservation as a decimal string with its final state, and the cost status and basis), described in `receipt.schema.json` under contract version 1.

### What stays in M3

- `vibe generate *`, `vibe edit *`, `vibe build`, `vibe run`, `vibe take extend|edit` and `vibe remix` are not gated by the policy and do not reserve against the shared budget.
  They keep their `--max-cost` ceiling and `BuildBudget`, unchanged.
- The take graph is still the only record of what was billed; the budget ledger records reservations and settlements of durable jobs only, and the take ledger is unchanged.
- Existing estimators keep their behavior and their float `costUsd` fields; `estimateImageCostUsd` still falls back to the tier bound for existing commands.
- With no `policy.json`, `vibe operation execute` and the durable jobs behave as in M2, and mock and local operations need no runtime.
- Under a spend limit, paid remote work through sync `vibe operation execute` is refused toward `vibe job submit` (rule `budget_requires_job`), because only the runtime writes the ledger.

### Relation to the later direction

M3 delivers the budget reservations named in the third item of the later direction, using the catalog through the descriptors' providers and models rather than a separate cost table.
It covers the contract and durable jobs only; bringing the legacy paid commands under the policy and the shared budget is a separate decision, made when they move behind the contract.

## The M4 slice

M4 adds declarative media workflows on top of the contract, the durable jobs and the budget ledger.
This section was added at commit `e5c0944` and describes what was built; the decisions and their reasons are in [ADR 0005](../adr/0005-declarative-workflows.md), and the user guide is [the workflow page](../workflows.md).

### What moved in M4

- **A versioned workflow format.**
  A YAML file with `version: 1`, typed `inputs`, a `budget`, a `parallelism` and steps that each name a contract operation (or `approval`), with `${{ inputs.<name> }}` and `${{ steps.<id>.output }}` references, `when` conditions and per-step `retry`.
  Its JSON Schema is `packages/cli/schemas/workflow/workflow.schema.json`, and the workflow receipt's is `packages/cli/schemas/workflow/receipt.schema.json`.
- **`vibe run` reads both formats.**
  A file whose steps name an `operation` runs as a workflow; a file whose steps name an `action` runs down the legacy path, unchanged; a file that mixes them is refused with `WORKFLOW_MIXED_FORMAT`.
- **Workflows check, plan and price before they run.**
  `vibe workflow validate|plan|estimate` and `vibe run <file> --dry-run` check each step against its capability descriptor, the references, the dependency graph, artifact media types, inputs and path bounds, and price each step with `estimateOperation`, with no runtime, no request, no job and no file.
  `vibe workflow validate`, and the runtime when it starts a run, also run the contract's own checks (`prepareOperation`) on the steps that depend on no other step, so a missing input file, a policy refusal or a missing video provider key is refused before a run starts.
- **Steps are durable jobs, and the runtime drives the run.**
  A workflow run is a record in the job journal (`STORE_SCHEMA_VERSION` 3, with an identity `from: 2` migration), each operation step is a durable job tagged with its run and step, and the runtime's orchestrator (`packages/cli/src/workflow/orchestrator.ts`) advances runs, so a client exit or a runtime restart loses nothing.
  `vibe workflow inspect|list` read runs with or without a runtime, and `vibe run <file> --resume` reruns only what failed and what follows.
- **The workflow budget is a group reservation in the M3 ledger.**
  The store's reservation check gains an optional per-run ceiling, checked in the same commit as each reservation, so a run stops before the step that would cross its budget and parallel steps cannot jointly cross it.
- **Approval steps.**
  An `approval` step, or a step job the policy holds, pauses the run until the user runs `vibe workflow approve`; `vibe workflow reject` ends it.
  No MCP tool approves or rejects a workflow.
- **MCP tools.**
  `workflow_validate`, `workflow_estimate`, `workflow_inspect` and `workflow_run` call the same executors as the CLI, scoped to the agent's workspace.
- **The contract gained what the keyless example needs.**
  `media.transcode` (local FFmpeg), an `image` parameter on `video.generate`, and a mock video provider that is local, free and absent from every provider registry, the resolver, `vibe doctor`, `vibe setup` and the catalog.

### From legacy `action:` pipelines to `operation:` workflows

Legacy pipelines keep working unchanged: they load, dry-run and run through `packages/cli/src/pipeline/` with their own `--budget-usd`, `--resume` checkpoint file (`.pipeline-state.yaml`) and output directory, whatever `version` field they carry.
Nothing converts them automatically, and the two formats are not mixed in one file.

A legacy step can move to a workflow step only when a contract operation does its work.
At `e5c0944` that is true of two of the 33 legacy actions, and only in part:

| Legacy action | Contract operation | What does not carry over yet |
| --- | --- | --- |
| `generate-image` | `image.generate` | `count` (one image per step), and providers the operation does not list in `vibe capability list` |
| `generate-video` | `video.generate` (with `image` for image-to-video) | `mode`, `runwayModel` and `seedanceModel` (the catalog `model` replaces them), and providers the operation does not list |

The other 31 actions (`generate-tts`, `generate-sfx`, `generate-music`, `generate-storyboard`, `generate-motion`, every `edit-*`, `audio-*`, `detect-*`, `analyze-*` and `review-video` action, and `scene-build` and `scene-render`) have no contract operation yet, so a pipeline that uses them stays a legacy pipeline.
`media.resize`, `media.thumbnail`, `media.inspect` and `media.transcode` are operations that no legacy action offers.

For the steps that do map, the conversion is mechanical:

| Legacy pipeline | Workflow |
| --- | --- |
| `action: generate-image` and parameters beside it | `operation: image.generate` and parameters under `params:` |
| `$image.output` | `${{ steps.image.output }}` |
| `${ENV_VAR}` | no counterpart: a workflow never reads the environment, so pass the value as an input |
| `budget: { costUsd: 5 }` (a float) and `--budget-usd` | `budget: { usd: "5.00" }` (a decimal string) in the file, reserved in the job store ledger |
| `maxToolErrors`, `--fail-fast`, `--max-errors` | no new step starts once a step fails; `retry: { maxAttempts }` per step for retryable provider failures |
| outputs relative to `-o <dir>` | outputs relative to the working directory, which must contain them |
| `--resume` from the checkpoint file | `vibe run <file> --resume`, from the run record in the job journal |

`vibe workflow validate` refuses a legacy pipeline with `WORKFLOW_INVALID` and points at `vibe run <file> --dry-run`, and `vibe run` refuses the legacy-only flags on a workflow file and the workflow-only flags on a legacy pipeline.
Each further action moves when its executor moves behind the contract (see the steps below); the pipeline format follows the operations, not the other way round.

### What stays in M4

- Legacy pipelines, their 33 actions, their flags, their JSON output, their checkpoint file and the MCP `run` tool behave as before; the `run` tool refuses a workflow file with a pointer to `workflow_run`.
- Legacy pipelines are not gated by the policy and do not reserve against the shared budget, as in M3.
- `vibe operation execute` and `vibe job submit` behave as in M3; a workflow step is an ordinary job to them.
- The take graph is still the only record of what was billed, the catalog the only source of model ids, and the tool manifest the only place MCP tools are defined.

### Relation to the later direction

M4 delivers the pipeline item of the later direction for operations that are behind the contract: a workflow step's metadata, parameters and cost come from capability descriptors and `estimateOperation`, not from `ACTION_METADATA` and `COST_ESTIMATES`.
Moving the remaining legacy actions is the same work as moving their executors behind the contract.

## The M5 slice

M5 puts a versioned HTTP API in front of the runtime that M2 to M4 built, and a TypeScript SDK on top of it.
This section was added at commit `bd5b091` and describes what was built; the decisions and their reasons are in [ADR 0006](../adr/0006-execution-api-and-sdk.md), and the user guide is [the execution API page](../execution-api.md).

### What moved in M5

- **The runtime serves an HTTP API under `/v1`.**
  `vibe runtime start` also starts a `node:http` server in the runtime process (`packages/cli/src/api/`), on `127.0.0.1` and an ephemeral port by default, behind a bearer token kept owner-only in `<state-dir>/api-token` or set with `VIBEFRAME_API_TOKEN`.
  Its routes cover capabilities, providers and models, operation validate and estimate, job submit, list, get, cancel, retry and approve, job events as Server-Sent Events with resume, receipts, workflow validate, estimate and execute, workflow runs, and artifact upload, import and download.
  The handlers call the same contract, engine, store, orchestrator and artifact store functions the CLI and MCP reach, and decide nothing themselves.
- **A third job origin.**
  A job submitted over the API is `via: "http"`, runs in a runtime-owned workspace (`<state-dir>/workspaces/<id>`), and may name files only there, in the artifact store (inputs) and in the directories given with `--api-allow-root`; anything else is `PATH_NOT_ALLOWED`.
  The job store is at schema 4 (an identity migration from 3), which adds the `http` origin and an optional `correlationId` on jobs.
- **Approval over HTTP.**
  The engine accepts an approval from `cli` and from `http`, recorded as `approvedBy.via: "http"`, and still refuses one from `mcp`; workflow approval stays CLI-only.
  Over HTTP the approve route takes only the approval token, a second owner-only token that opens no other route, so a client holding the API token cannot approve its own spend.
- **Committed events can be followed.**
  The store gained an in-process `subscribe` that hears each committed job event, which the SSE stream uses to subscribe and then replay without a gap or a duplicate.
- **Remote artifacts behind an SSRF guard, and redaction.**
  An artifact can be imported from a public `http` or `https` URL, checked address by address, connected to by the checked address and re-checked at every redirect.
  `providerRequest` strips a request's own credentials from provider errors, and the runtime redacts provider keys and its tokens from every response, stream frame and log line.
- **An OpenAPI document.**
  `packages/cli/schemas/api/openapi.json` is generated from the route table (`pnpm gen:openapi`), and a test keeps it equal to the served routes.
- **The SDK package.**
  `packages/sdk` (`@vibeframe/sdk`, private, no dependencies) is a typed `fetch` client for the API, with an example that runs as its own process.
- **The job commands can reach a runtime by URL.**
  `vibe job submit`, `inspect`, `list`, `events`, `cancel` and `retry` take `--runtime-url` and `--runtime-token` (or `VIBEFRAME_RUNTIME_URL` and `VIBEFRAME_RUNTIME_TOKEN`, the token going only to that URL) and then use the API instead of the state directory, with the same JSON shapes.

### What stays in M5

- The newline-delimited JSON loopback transport, the lock liveness probe, and every CLI and MCP path that used it behave as before; the loopback protocol still takes only `cli` and `mcp` jobs.
- `vibe job` without a URL, `vibe job approve` and `reject`, `vibe workflow`, `vibe run`, the policy and budget commands, and every MCP tool are unchanged; M5 adds no MCP tool and no command path.
- An agent over MCP still cannot approve a job or a workflow.
- The take graph is still the only spend record, the catalog the only source of model ids, the journal the only job store, and the tool manifest the only place MCP tools are defined.
- Execution receipts and takes keep their version `"1"`; the only change to them is the added `http` value of `via`.

### Relation to the later direction

M5 delivers the HTTP API and SDK item of the later direction for the operations and workflows that are behind the contract.
What a caller can reach over HTTP grows with the contract: each executor that moves behind it is reachable from the API, the SDK and `--runtime-url` with no route change, through the job and workflow routes.

## The M6 slice

M6 makes the M5 execution API usable as the execution backend of an outside creative application, and operable on another host.
This section was added at commit `e2be790` and describes what was built; the decisions and their reasons are in [ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md), and the integration guide is [the Eikonexus integration page](../integrations/eikonexus.md).
The real Eikonexus application has not been integrated.
A runtime on a second machine was checked by hand once afterwards, over Tailscale and on the mock provider only (see the implementation ledger).

### What moved in M6

- **Jobs carry an opaque caller context.**
  `POST /v1/jobs` takes `caller: {application?, correlationId?, externalProjectRef?}`, each a non-empty string of at most 256 characters, checked for shape and length only and stored verbatim as `job.caller`.
  The top-level `correlationId` became an alias of `caller.correlationId` (different values are a 400), and the job's `correlationId` is the effective one.
  `GET /v1/jobs` filters on it with `?correlationId=`, before paging.
  Every event of the job carries `caller` when it is served, in the stream, after a resume and in the JSON list.
- **The runtime has a stable identity.**
  `<state-dir>/runtime-id` holds an `rt_` id created on the first start; `GET /v1/health`, `vibe runtime status` and the ready line report it.
- **Job receipts name their caller and their runtime.**
  The engine passes the job's caller context and the runtime id to `buildReceipt`, so receipts of completed and failed jobs carry `caller` (when the job had one) and `runtime: {id}`.
  `receipt.schema.json` declares both as optional members and stays at version `"1"`; real receipts of this milestone are committed as fixtures with a compatibility test, including one with an unknown newer major that is refused.
- **The job store is at schema 5**, an identity migration from 4 that adds the optional `caller` field.
- **Named remote runtime profiles.**
  The six `vibe job` commands that reach a runtime by URL also take `--runtime-profile <name>` or `VIBEFRAME_RUNTIME_PROFILE`, naming `runtimes.<name>: {url, tokenEnv | tokenFile}` in the user config, which holds a reference to the token and never the token.
  `vibe job submit` gained `--caller-application`, `--caller-correlation-id` and `--caller-project-ref`, and `vibe job list` gained `--correlation-id`.
- **The SDK** types and sends `caller` on submit, reads it on jobs, events and receipts, lists by `correlationId`, and returns `runtimeId` from `health()`.
- **An example client** in `examples/eikonexus-integration/` performs the whole flow over HTTP with Node built-ins only, from a directory it shares with no runtime, and its tests run it as separate processes against a separately started runtime.

### What stays in M6

- Every route, method, status code, error code, command, flag, MCP tool and JSON envelope of M1 to M5 keeps its behavior; M6 adds no route, no command path and no MCP tool.
- A submission without `caller`, and one with only the M5 top-level `correlationId`, behave as before.
- Caller context decides nothing: the policy, the budget, the paths and the provider parameters are what they would be without it, and VibeFrame keeps no state per application or project.
- Workflow runs and synchronous `vibe operation execute` receipts carry no caller context and no runtime id.
- The receipt and take versions stay `"1"`, the take format is unchanged, and the take graph stays the only spend record.
- The CLI has no artifact upload or download command, and nothing terminates TLS, relays traffic or installs the runtime as a service.

### Relation to the later direction

M6 turns the HTTP API of M5 into something an outside application can build on: it can tie work to its own records, find it again, verify what came back and where it ran, and reach a runtime on another host.
Capability-aware routing, outcome contracts, improvement loops, resource-aware concurrency and local execution adapters remain for later milestones, and they reach integrations through the same job, event and receipt shapes.

## The M7 slice

M7 adds deterministic, explainable routing and placement to the execution contract, a budget- and approval-gated fallback inside durable jobs, a local concurrency limit with a report of the machine's local resources, and one local image adapter.
This section was added at commit `7090475` and describes what was built; the decisions and their reasons are in [ADR 0008](../adr/0008-routing-and-placement.md), and the API guide is [the execution API page](../execution-api.md#route-by-constraints).

### What moved in M7

- **Routing is one step of the shared path.**
  `assess()` in `execution/execute.ts` checks every candidate provider the capability descriptor lists with the checks it already ran for one (target resolution against the descriptor and the catalog, the workspace key, the FFmpeg gate, a local endpoint's answer, `estimateFor`, `evaluatePolicy`), and the pure `decideRouting()` in `execution/routing.ts` picks the winner.
  Validate, estimate, execute and every job step go through it, so the CLI, MCP, HTTP and the job engine get one decision.
- **Requests take an optional routing member.**
  `routing: {policy?, prefer?, execution?, maxCostUsd?}` states a selection policy (`cheapest`, or `preference` with an order), a placement (`local_only`, `cloud_only`, `prefer_local`, `prefer_cloud`, `any`) and a maximum cost.
  `request.schema.json` declares it, and the contract version stays `"1"`.
  `vibe operation validate|estimate|execute` and `vibe job submit` take `--routing`, `--routing-policy`, `--prefer`, `--execution` and `--max-cost-usd`; the `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` MCP tools, `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs` take `routing`.
- **Every answer carries the routing decision.**
  Validate and estimate return `routing` (every candidate with its eligibility, reason code and estimate, the winner and the rule), jobs store it as `job.routing`, and receipts carry it as an optional member of `receipt.schema.json` (still `"1"`).
  A request no candidate can serve is refused with `NO_ELIGIBLE_PROVIDER`, and a named provider its own routing constraints exclude with `PROVIDER_NOT_ELIGIBLE`, both HTTP 422 with the decision in `data.routing`.
- **Durable jobs fall back under the budget and the approval policy.**
  A routed job whose attempt fails with `rate-limit` (the retryable kinds minus the ones that may have been billed) moves along a new gated `fallback` edge to the next eligible candidate, releasing its hold and reserving the candidate's estimate in one commit; too little budget fails it with `BUDGET_EXCEEDED`, and a candidate over the approval threshold waits in `waiting_approval`.
- **The job store is at schema 6**, an identity migration from 5 that adds the optional request member `routing`, the job fields `routing` and `error.data`, and the `releaseAndReserve` budget step.
- **The runtime bounds local work and reports its machine.**
  `vibe runtime start --local-concurrency <n>` (default derived from CPUs and memory) keeps excess local jobs queued while remote jobs still start; `GET /v1/runtime/capabilities`, `vibe runtime status --json` and the `runtime_status` MCP tool report FFmpeg and ffprobe, CPU count, memory, free disk, configured local endpoints with their reachability, and the effective limit.
- **One local generation adapter.**
  `createLocalImageGenerator()` in `packages/ai-providers/src/local-image/` serves image.generate as provider `local` from an OpenAI-compatible model server on a loopback URL (`VIBEFRAME_LOCAL_IMAGE_ENDPOINT` or `localEndpoints.image` in the user config), behind the `ImageGenerator` contract and its contract suite.
- **The SDK** types the routing member, the decision on validate, estimate, jobs and receipts, and the runtime capabilities, sends `routing` on submit, and reads the capabilities with `runtimeCapabilities()`.

### What stays in M7

- A request that names its provider, and a request without a routing member, run where they ran before and get the same refusals with the same codes; the decision is only added (`policy: "explicit"` or `"default"`).
  The request hash of a job without a routing member is unchanged, and so are its events.
- The default provider order, the resolver and the provider registries are unchanged, and the mock provider is still used only when a request names it.
- Every route, command, flag, MCP tool and JSON envelope of M1 to M6 keeps its behavior; M7 adds one route (`GET /v1/runtime/capabilities`), options on existing commands and a member on existing tool arguments, and no MCP tool.
- The legacy `vibe generate` and `vibe build` paths keep their provider flags and do not route, and `vibe generate image` cannot reach the local adapter.
- Prices come from the model catalog through `estimateFor`, policy decisions from `evaluatePolicy`, and money comparisons from `policy/money.ts`; no provider list, model id or price table was added.
- The local adapter is not in `IMAGE_GENERATOR_PROVIDERS`, the model catalog, `MODELS.md` or the provider counts, records no take and costs nothing.
- The receipt and take versions stay `"1"`, and the take graph stays the only spend record.
- Synchronous `vibe operation execute` does not fall back, and a job never falls back on a kind that may have been billed.

### Relation to the later direction

M7 makes the provider choice a stated, checkable part of the contract instead of a caller's guess, and gives the runtime the local-resource facts and limits it needs to run local work next to remote work.
It is a deterministic baseline: it ranks by catalog price, a stated order and placement, never by quality, latency or history.
Outcome contracts and evaluation loops, secure remote runtime work, and adaptive routing that learns from execution history remain for later milestones, and they can build on the same decision, its reason codes and the fallback steps recorded on jobs and receipts.

## The M8 slice

M8 adds outcome contracts to the execution contract and to workflow steps, four separate deterministic verdicts on every attempt, an optional semantic evaluator that is off by default, a `partial` receipt status, and a bounded improvement loop inside durable jobs.
This section was added at commit `4851ff7` and describes what was built; the decisions and their reasons are in [ADR 0009](../adr/0009-outcome-contracts-and-bounded-improvement.md), and the guides are [the execution API page](../execution-api.md#outcome-contracts) and [the workflow page](../workflows.md#outcome-contracts).

### What moved in M8

- **Requests take an optional outcome member.**
  `outcome: {requirements?, attempts?, maxSpendUsd?, semantic?}` states what the artifact must be (format, resolution, aspect ratio, a duration range, audio required or absent, an artifact count), how many attempts a durable job may make, the most they may cost together, and an optional semantic evaluator.
  `parseOutcome()` in `execution/outcome.ts` checks it from `checkRequest()`, so every surface refuses a malformed one alike; `request.schema.json` declares it, and the contract version stays `"1"`.
  `vibe operation validate|estimate|execute` and `vibe job submit` take `--outcome <json>`; the `operation_validate`, `operation_estimate`, `operation_execute` and `job_submit` MCP tools, `POST /v1/operations/validate`, `/estimate` and `POST /v1/jobs` take `outcome`.
- **Receipts judge the artifact.**
  Under a contract, `buildReceipt` calls `validateOutcome()` in `execution/outcome-validate.ts`, which measures each output with the existing `ffprobe()` (extended in place with a decode pass, `decodeError()`), `detectFileMime()` and `validateOutput()`, and reports the execution, integrity, technical and compliance verdicts separately, each check with its expected and actual values.
  The receipt gains an optional `outcome` section (the contract, the verdicts, the semantic record, every attempt's evidence, the submissions and the stop reason) and the status `partial`; `receipt.schema.json` stays at `"1"`, and a new fixture, `m8-outcome.json`, is committed beside the earlier ones.
- **Semantic evaluation has an interface and a mock.**
  `execution/semantic.ts` defines the evaluator interface, records every result as probabilistic with its evaluator, limitations and evidence, and registers one deterministic `mock` evaluator; no model-backed evaluator is built.
- **Durable jobs run a bounded improvement loop.**
  `afterAttempt()` in `runtime/engine.ts` decides after every attempt whether to stop (`outcome_met`, `attempts_exhausted`, `budget_exhausted`, `not_retryable`, `stalled`, `approval_rejected`) or to queue the same request again along the new gated `improve` edge in `jobs/states.ts`, reserving the next attempt's estimate in the same commit with the new `closeAndReserve` budget step in `jobs/store.ts`.
  The loop's evidence is the job's optional `outcome` field; the store stays at schema version 6.
  A job whose outcome is unmet ends `failed` with `OUTCOME_UNMET` and a `partial` receipt.
- **Synchronous execute evaluates and reports.**
  `vibe operation execute` judges its one attempt, exits non-zero on a partial receipt, and refuses `attempts.max` above 1, pointing at `vibe job submit`.
- **Workflow steps take the same member.**
  `workflow.schema.json` describes a step's `outcome`, `vibe workflow validate` checks it against the step's operation, the step's job runs with it, `vibe workflow estimate` reports each contracted step's `maxUsd` and the run's `maxTotalUsd`, and a step whose outcome is unmet fails and stops its dependents.
  A keyless example is committed as `docs/examples/workflows/outcome-image-to-video.yaml`.
- **The SDK and the example client** type the member, the outcome section and `partial`; the example client's receipt reader prints the stop reason and the four verdicts and treats `partial` as not successful.
- **The OpenAPI document** is regenerated with the member and the receipt section.
- **An operational benchmark** of the built CLI runs with `pnpm bench:ops` (`scripts/bench-ops.mts`), outside `pnpm test`.

### What stays in M8

- A request without an outcome member gets the receipt, the job, the request hash and the events it got before M8.
- Every command path, flag, MCP tool, HTTP route, job state and receipt member of M1 to M7 keeps its behavior; M8 adds an option, a tool argument and a body member, and no command path, MCP tool or route.
- The legacy `vibe generate`, `vibe build`, `vibe remix` and `vibe run` pipeline paths keep their own checks and take no outcome contract.
- The take graph stays the only spend record, the job store ledger the only budget ledger, `ProviderError.kind` the only failure taxonomy and `retryableKind()` the only retryability source.
- M7's fallback on provider errors is unchanged, and an unmet outcome never moves a job to another provider.
- The receipt, workflow, API and take versions stay `"1"`.

### Relation to the later direction

M8 makes a receipt describe the artifact, not only the provider call, and bounds what may be spent trying to get it right.
It is deterministic: the requirements are technical measurements, and the only semantic evaluator is a mock.
A model-backed evaluator, quality-aware or history-based routing, and operational intelligence built from the evidence receipts now record remain for later milestones (Milestone 10 of the specification), and they can build on the verdicts, the per-attempt evidence and the stop reasons recorded on jobs and receipts.

## What stays

These are not replaced by the contract; the contract is built on them.

- **The take graph** (`packages/cli/src/takes`, `docs/take-graph.md`): every paid generation still writes its take and its ledger line through `withTake`, whichever surface ran it.
  A receipt links to a take by id; it never becomes a second spend record.
- **The model catalog** (`packages/ai-providers/src/catalog`): the only source of model ids, aliases, defaults, lifecycle and prices.
- **The provider contracts**: `ImageGenerator` and `createImageGenerator` (`packages/ai-providers/src/image`), `VideoGenerator` and `createVideoGenerator` (`packages/ai-providers/src/video`), with `providerRequest` and `ProviderError.kind` (`packages/ai-providers/src/shared`).
  Handlers branch on `error.kind`, never on provider names.
- **The tool manifest** (`packages/cli/src/tools/manifest`, `defineTool`): new MCP tools are manifest entries, so `packages/mcp-server` picks them up through its bundle without server code changes.
- **Discovery and control commands**: `vibe schema` stays the source of truth for command paths, cost tiers and surfaces; `vibe run`, `vibe status job` and `--max-cost` keep their behavior.
- **The fake provider network** (`packages/ai-providers/src/testing`, `packages/cli/src/testing`): contract tests for remote operations run real adapters against it instead of mocking modules.

## How an executor moves behind the contract

Each later operation follows the same steps M1 uses for `image.generate`.

1. Make sure the work is an exported `execute*` function.
   Where it is not, extract it first without changing the command's output (for example `readMediaInfo` in `packages/cli/src/commands/media.ts`, which is private to its Commander module today).
2. Make sure the executor opens its provider through a registry factory.
   The 21 direct `ClaudeProvider`, `GeminiProvider` and `ReplicateProvider` constructions listed in the audit move to registries before their operations get descriptors.
3. Write the capability descriptor, reading providers, models and prices from the catalog and the tier from the command's cost tier.
4. Write a handler that calls the executor and maps its result into the receipt; request validation stays in the shared execute path.
5. If the executor records a take, read cost and take id back from the take instead of computing them again.
6. Add tests: a contract test (fake provider network for remote operations, local FFmpeg for local ones, skipped where FFmpeg is absent), a schema validation test for the receipt, and an MCP tool test.
7. Leave the existing command untouched, and confirm its envelope snapshot did not change.

## Compatibility rules

Every milestone keeps these rules.
A change that would break one needs its own decision record and a major version.

- **Command paths**: every path `vibe schema --list` printed at `bf7ec34` (81 paths) stays listed, and new paths are additions.
  A committed test asserts the baseline list.
- **JSON envelopes**: existing commands print the same success and error envelopes; `envelope-snapshots.test.ts` and `error-envelopes.test.ts` pin them, and their snapshots change only by additions for new commands.
- **MCP tool names**: the 68 existing tool names stay, including names whose command moved (`edit_animated_caption`); new tools follow `<group>_<action>`.
- **Take format**: takes keep `TAKE_SCHEMA_VERSION` `"1"` and their write rules: a take is written once (a `submitted` take is written once more when it settles), and every write appends its ledger line.
  The contract adds no fields to takes.
- **Receipt format**: receipts carry their own schema version, independent of the take version.
  Within a version a change only adds an optional member or an enum value, in the same commit as the schema file; anything else is a new major version with its own schema file, which consumers refuse until they support it ([ADR 0007](../adr/0007-caller-context-runtime-identity-and-remote-profiles.md#receipt-schema-evolution-and-version-policy)).
- **No model ids in contract code**: descriptors and handlers read the catalog.
- **No credentials in receipts**: a receipt never contains an API key or a value derived from one.
- **Generated files**: `docs/cli-reference.md`, `MODELS.md` and the agent host configs are regenerated with their scripts, never edited by hand, and their `--check` commands stay green.
- **Counts**: `scripts/sync-counts.sh --check` stays green after tools are added.

## Later direction

These are directions for later milestones, not commitments, and nothing in M1 depends on them.
Their order and scope are decided when each milestone is planned.

- More operation families behind the contract, starting with those whose executors already sit on a per-kind contract (image edit, video generation and its continuations, speech).
- Durable jobs and persisted receipts, building on the job records `vibe status job` already reads.
- Budget reservations that use the descriptors' cost characteristics before a request runs.
- Pipeline steps (`packages/cli/src/pipeline`) whose metadata and cost come from descriptors instead of `ACTION_METADATA` and `COST_ESTIMATES`.
- Other ways to reach the execute path, such as an HTTP API or an SDK.
- Routing between providers, and outcome checks beyond technical validation.

## Risks

- **Two discovery surfaces**: `vibe schema` describes commands and the capability listing describes operations.
  Mitigation: the listing covers operations only, and `vibe schema` stays authoritative for command paths, flags, cost tiers and surfaces.
- **Double cost records**: a handler that prices its own result would disagree with the take.
  Mitigation: rule 5 above, and a test that the take and the receipt agree.
- **Mock leaking into real paths**: a mock provider visible to the resolver or `vibe doctor` would mislead users.
  Mitigation: the mock lives only in the execution module, and no registry lists it.
- **Local tool availability**: FFmpeg may be missing.
  Mitigation: the existing FFmpeg gate refuses with a structured error, and FFmpeg tests skip where it is absent.

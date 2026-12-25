---
type: Decision
title: "ADR 0005: Declarative Media Workflows"
description: "How VibeFrame runs versioned workflow files of contract operations: the format and how vibe run tells it from a legacy pipeline, run state kept by the runtime in the job journal, resume, the workflow budget as group reservations in the M3 ledger, approval steps, and the security limits on untrusted definitions, as built in M4."
tags: [adr, architecture, workflows, jobs, budget]
---

# ADR 0005: Declarative Media Workflows

- Status: Accepted
- Date: 2026-12-13
- Scope: declarative media workflows as built in M4 (`packages/cli/src/workflow/`, the workflow run records and group reservations in `jobs/store.ts` and `jobs/workflow-runs.ts`, the `workflow_*` runtime methods in `runtime/protocol.ts` and `runtime/runtime.ts`, `vibe run` on a workflow file, `vibe workflow validate|plan|estimate|inspect|list|approve|reject`, the MCP tools `workflow_validate`, `workflow_estimate`, `workflow_inspect` and `workflow_run`, the JSON Schemas in `packages/cli/schemas/workflow/`, and the contract additions `media.transcode`, the `image` parameter of `video.generate` and its mock provider)

## Context

[ADR 0002](./0002-execution-contract.md) gave VibeFrame one execution contract, [ADR 0003](./0003-durable-jobs-and-local-runtime.md) made its requests durable jobs run by a single-writer local runtime, and [ADR 0004](./0004-policies-and-budget-accounting.md) added one execution policy and a shared budget ledger in the job store.
Each of those works on one request at a time.

`vibe run` already ran multi-step YAML pipelines (`packages/cli/src/pipeline/`), but those steps name one of 33 legacy actions, call each command's `execute*` function in the client process, keep their state in a checkpoint file beside the output, and enforce their own `--budget-usd` with float figures.
None of it goes through the contract, the job store, the policy or the shared ledger, so a pipeline step is neither durable nor counted against the operator's limit, and a pipeline cannot be validated against operation schemas before it runs.

M4 adds a second file format that `vibe run` reads: a versioned workflow whose steps name contract operations and run as durable jobs.
This ADR records the decisions made while building it.
It describes the code at commit `e5c0944` and later, not a plan.
[ADR 0001](./0001-typescript-core.md) still holds: everything here is TypeScript inside `packages/cli`, and M4 adds no dependency (YAML is read with `yaml` and the schemas are checked in tests with `ajv`, both already in the workspace).

## Layout

- `packages/cli/src/workflow/` holds the pure pieces: the format (`types.ts`), the loader and format detection (`load.ts`), validation (`validate.ts`), references and conditions (`resolve.ts`), the plan (`plan.ts`) and the estimate (`estimate.ts`), none of which opens the job store or makes a request.
- `workflow/orchestrator.ts` runs workflow runs inside the runtime, and `workflow/receipt.ts` builds the workflow receipt.
- `workflow/executors.ts` holds the executors that `commands/workflow.ts`, `commands/run.ts` and `tools/manifest/workflow.ts` share.
- `jobs/workflow-runs.ts` defines the stored run record, and `jobs/store.ts` stores it and checks group reservations.
- `packages/cli/schemas/workflow/workflow.schema.json` and `receipt.schema.json` are the committed JSON Schemas of the definition and the receipt.
- `docs/examples/workflows/mock-image-to-video.yaml` is the committed keyless example.

## Decisions

### The format: a versioned YAML file of operation steps

A workflow file is YAML with these top-level fields, and no others:

- `version`: the format version, `1` (the number or the string `"1"`); a missing version is `WORKFLOW_INVALID` and any other is `WORKFLOW_VERSION_UNSUPPORTED`.
- `name` and an optional `description`.
- `inputs`: typed inputs by name, each `{ type, description?, required?, default? }`.
  The types are `string`, `number`, `integer`, `boolean`, `image`, `video` and `audio`; the last three are file paths checked by their content.
  An input with no default is required unless it says otherwise.
- `budget`: `{ usd: "<decimal>" }`, the most the run may spend, written as a decimal string (a number is refused).
- `parallelism`: how many steps run at once, 1 to 16, default 2; the runtime's own concurrency caps it as well.
- `steps`: the steps, in file order.

A step is `{ id, operation, description?, params?, needs?, when?, retry? }`:

- `id` and input names start with a letter and use letters, digits, `_` and `-`, so a reference is never ambiguous.
- `operation` is a contract operation id (`vibe capability list`) or the literal `approval`, a pause gate that runs no job and takes no params.
- `params` are the operation's parameters, checked against its capability descriptor.
- `needs` lists steps this one waits for without reading them.
- `when` is a condition (see below), and `retry` is `{ maxAttempts }`, 1 to 10 attempts in all.

The shape is fixed by `workflow.schema.json` (strict, `additionalProperties: false`), and the receipt by `receipt.schema.json`.
Each carries its own version (`WORKFLOW_VERSION` and `WORKFLOW_RECEIPT_VERSION`, both `"1"`), and the code and the schema change together.

These alternatives were considered and rejected:

- **Extending the legacy pipeline format.**
  Its steps are flat maps where parameters sit beside `id` and `action`, references use `$step.output` and `${ENV}` substitution, and the step names are command actions, not operations.
  Keeping both meanings in one format would make every file ambiguous about which path runs it.
- **JSON only.**
  The legacy pipelines are YAML, and users write these by hand; the MCP tools and the runtime take the parsed definition as a JSON object, so JSON callers are covered without a second file format.

### `vibe run` tells the formats apart before the legacy loader reads the file

`detectFormat` in `workflow/load.ts` looks at the steps:

- every step has `operation`: a workflow, which then must declare a supported `version`;
- every step has `action`: a legacy pipeline, which goes down the legacy path unchanged, whatever its `version` field says;
- a mix of the two, or a step with both: `WORKFLOW_MIXED_FORMAT`, and nothing runs.

A missing file, YAML that does not parse, and a file with no steps array are left to the legacy loader, so the legacy errors stay byte-identical.
The flags that only the legacy path takes (`--output`, `--fail-fast`, `--budget-usd`, `--budget-tokens`, `--max-errors`, `--effort`) are a usage error on a workflow file, and the workflow-only flags (`--input`, `--run-id`, `--state-dir`) are a usage error on a legacy pipeline.
The MCP `run` tool keeps running legacy pipelines and refuses a workflow file with a pointer to `workflow_run`.
`vibe workflow validate|plan|estimate` refuse a legacy pipeline with `WORKFLOW_INVALID`, pointing at `vibe run <file> --dry-run`.

### References and conditions: one syntax, no expressions, no environment

A parameter can read the run's inputs and earlier steps through exactly these references (`workflow/resolve.ts`):

- `${{ inputs.<name> }}`: an input's value.
- `${{ steps.<id>.output }}`: the absolute path of the step's first output artifact.
- `${{ steps.<id>.result.<key> }}`: non-file result data from the step's receipt.
- `${{ steps.<id>.status }}`: a step's status, in conditions only.

A parameter that is exactly one reference takes the value as is (a number stays a number); a reference inside a longer string is interpolated as text.
Nothing else is substituted: `${HOME}` and `$step.output` stay literal text, and `${{ env.HOME }}` is refused as an unknown reference.
So a definition cannot read an environment variable into a parameter, and a secret in the environment never reaches a plan, an estimate, a receipt or an error.

A step depends on every step its params or `when` reference and every step in its `needs`.
The condition form is `when: { ref, equals | notEquals | in }`, where `ref` is `inputs.<name>`, `steps.<id>.status` or `steps.<id>.result.<key>`, and values are compared without type coercion (an unset value compares as null).
A false condition records the step as `skipped`, with no job and no cost, and a step whose params or `needs` read a skipped step is skipped too.
There are no loops, functions, sub-workflows or expressions beyond this form.

### Validation refuses before anything runs

`validateWorkflow` checks, in this order, and refuses with the first problem as one structured error whose `data` names the step (and the parameter, reference or input) at fault:

1. the shape and version;
2. step ids and operations;
3. parameter names against the operation's descriptor;
4. references in params, `needs` and `when`, and the dependency graph;
5. the input values, including the path bounds of file inputs, checked before a file is read;
6. each parameter value: a literal through the contract's own `checkParameters`, a literal file path against the path bounds, and a reference to a step's output against the media types the receiving parameter accepts.

`validateWorkflow` resolves no key, makes no request, starts no job and writes no file.
A step's output path may not be built from another step's result, so every output path is known, and checked, before the run.
A literal file path holding a control character (a newline or a tab included) is refused with `WORKFLOW_INVALID_PARAMETER`, as the contract's `resolveFileParam` would refuse it later.
The runtime validates the definition again when it starts or resumes a run, since a client is not trusted.

A second pass, `validateSteps`, runs the contract's own checks on every operation step that depends on no other step and whose `when` is not false, as a job submit runs them (`prepareOperation`: the policy on the catalog estimate, input files, an output that already exists, FFmpeg, and a video provider's key).
`vibe workflow validate` and the `workflow_validate` tool run it, and so does the runtime when it starts a run, so a refusal the first jobs would get starts no run.
Such a refusal keeps the code the job would have failed with (for example `NOT_FOUND`, `API_KEY_MISSING` or `POLICY_DENIED`), with the step in `data.step`.
This pass resolves keys but makes no request and writes nothing.
Plan, estimate and the dry run skip it, so they work without any key, and resume skips it, because the outputs of completed steps exist by then.
A step that reads another step's output is checked only when its job is submitted, since that input does not exist before the run.

### The runtime drives the run, and its state is in the job journal

Orchestration lives in the runtime, the job store's single writer, not in the `vibe run` process:

- A workflow run is a record in the job journal (a `workflow` op), holding the validated definition, the resolved inputs, the definition hash, the working directory, the per-step state and, once the run ends, its receipt.
  Each write puts the whole record.
  `STORE_SCHEMA_VERSION` is 3; the `from: 2` migration is the identity, since a version 2 journal has no `workflow` op.
- Each operation step is a normal durable job, submitted through `engine.submit` with the idempotency key `workflow:<runId>:<stepId>:<first 16 hex of the job request hash>` and the tag `workflow: { runId, stepId }`.
  So a step's job is visible through `vibe job inspect` and `vibe job list`, passes the policy at submit and dispatch as every job does, and reserves in the same commit that creates it.
  A crash between creating the job and writing the run record is healed on the next pass, because the same key replays the job instead of submitting a second one.
- The orchestrator advances every open run on each runtime tick and whenever one of its jobs changes, and every decision (a pass, an approval, a resume) runs one at a time.
- `vibe run <file>` validates the file, sends the definition to the runtime (`workflow_start` or `workflow_resume`), and then waits by reading the store read-only, like `job submit --wait`.
  A client that exits changes nothing, and a runtime that restarts continues its open runs from the journal.
- `vibe workflow inspect` and `vibe workflow list` fold the journal read-only and answer with or without a runtime, saying so when a run is open and nothing advances it.

A run is `running`, `waiting_approval`, `completed`, `failed`, `budget_stopped` or `rejected`; the last four are ending states, and each ending state gets a receipt.
A step is `pending`, `running`, `waiting_approval`, `completed`, `failed`, `skipped`, `not_run`, `unknown` (its job is in `unknown_external_state`) or `rejected`.
Once a step fails, is unknown or is rejected, or the budget refuses a step, nothing new starts: the steps already running finish, and the unstarted ones end `not_run`.

These alternatives were considered and rejected:

- **Orchestrating in the client**, as the legacy executor does.
  A client that exits, or a host that times the command out, would stop the run between steps, and two clients would need to coordinate writes to the journal, which only the runtime may write.
- **A separate workflow store.**
  A second file would need its own locking, its own recovery and its own migration, and the budget check would have to read across two stores in one commit.

### Resume keeps what succeeded and never spends twice by accident

`vibe run <file> --resume [--run-id <id>]` continues a run that ended without completing; without `--run-id` it takes the newest run of the same workflow name from the same directory.
It validates the current file and inputs again, then decides per step, in plan order:

- completed, with the same request hash, the same input file hashes, and every recorded output still on disk with its recorded sha256: reused as it is, with its job, receipt and cost;
- completed, but its request changed (the file or the inputs changed, or a step it reads runs again): it and its dependents run as new jobs, under a new idempotency key;
- completed, but a file it reads changed in place: it and its dependents run as new jobs, like a changed request;
- completed with the same request, but an output is gone or changed: the resume is refused with `WORKFLOW_OUTPUT_CHANGED` and nothing is written, because running it again would spend again without anyone asking;
- failed or cancelled: retried through `engine.retry` as the same job when the request and its input files are unchanged, or submitted as a new job when either changed;
- in `unknown_external_state`: left as it is, never resubmitted, so the run stays failed;
- never started: submitted when its turn comes.

The request hash covers a file input only by its path, so when a step is submitted the orchestrator also records the sha256 of every file its params name for reading (`file: "input"` parameters, whether the path came from a workflow input, a literal or an earlier step's output) as the step's `inputHashes`.
Resume compares them with the files as they are now, so a file overwritten in place is never answered with the output made from its old content.
A file that cannot be read when the step is submitted gets no entry, and the job reports it.
An approval step that was approved stays approved unless a step before it runs again.
Resuming a completed, running or waiting run changes nothing and returns it (a completed run with its stored receipt); a rejected run is not resumable (`WORKFLOW_NOT_RESUMABLE`).
A resume that continued a run returns the steps it reused (`reusedSteps`), which `vibe run` labels `(reused)`, and a step that ran again as a new job keeps its earlier jobs in `supersededJobIds`, which `vibe workflow inspect` shows.
A run is resumed under the stricter of the caller that started it and the caller that resumes it (`mcp` is stricter than `cli`): an agent that resumes a run started at the CLI validates its definition and runs its new steps with an agent's limits, and a later CLI resume does not loosen it.
A failed step that runs again as a retry of its own job keeps the caller of that job; its parameters were checked when it was first submitted.
The request hash does not include the caller, so a change of caller never makes a completed step look changed.

### Per-step retry goes through the engine's retry

A step with `retry: { maxAttempts: n }` whose job failed with a retryable provider error (the kinds `rate-limit`, `provider`, `network` and `timeout`, as `providerFailure` in `commands/output.ts` marks them) is retried through `engine.retry` on the same job until it has made `n` attempts.
Because it is the same job, the policy's `maxAttempts` still caps it, and M2's rules for collecting a finished provider job again apply.
A paid request whose outcome is not known ends with the kind `unconfirmed` (added 2026-12-26), which is not retryable.
A non-retryable failure is not retried, and a job in `unknown_external_state` is never retried by a step's policy.

### The workflow budget is a group reservation in the M3 ledger

A run's `budget.usd` does not get a ledger of its own.
The store's reservation check (ADR 0004) gains an optional group ceiling: a job tagged with a run that declares a budget reserves with `group: { id: runId, limit }`, and the store then also requires `group settled + group open reservations + estimate <= group limit`, where the group is every job tagged with that run.
The check runs synchronously in the same commit that creates or retries the job, next to the shared policy limit, so two steps of one run submitted at once cannot both take the last of its budget.

- A run with a budget reserves the estimates of its priced paid steps even when the policy sets no spend limit; a run with no budget reserves only under the policy's limit, as before M4.
- A refusal says which ceiling refused it: `BUDGET_EXCEEDED` with `data.scope` `workflow` or `shared`.
- The orchestrator turns that refusal into the run's `WORKFLOW_BUDGET_EXCEEDED` error, naming the step, the scope, the estimate, the remaining amount and the limit as decimal strings, and ends the run `budget_stopped`.
  The steps that fit complete, the step that would cross the budget is never submitted, nothing after it is sent, and its dependents end `not_run`.
- Reservations close as ADR 0004 describes, per job, so a run that ends leaves no reservation open except an `unknown_external_state` hold, which ADR 0004 keeps on purpose.

What a shared budget does not guarantee holds here too: a provider can bill more than the estimate, and an unpriced step reserves nothing (it runs under a budget only as the policy's `unknownCost` allows).
The estimate reports unpriced steps as unknown and the total as a lower bound, so the operator can see this before running.

### Approval: a pause step, approved only by the user at the CLI

A step with `operation: approval` holds the run: when its dependencies have completed it becomes `waiting_approval`, no job is created for it, and no step after it starts.
A step whose job the policy holds in `waiting_approval` (over the approval threshold) shows the same way.
While only approvals remain, the run is `waiting_approval`, and `vibe run` returns with the run id, a note and `nextActions` naming the approve and reject commands (both `requiresConfirmation: true`).

- `vibe workflow approve <runId> [--step <id>] [--wait]` approves the waiting steps (or one), approving a held job through `engine.approve`, and the runtime runs what follows.
- `vibe workflow reject <runId> [--step <id>] [--reason <text>]` ends the run `rejected` with `WORKFLOW_REJECTED`; nothing after the step runs, and a held job is rejected and its reservation released.

Only the user approves, as in ADR 0004: the runtime refuses `workflow_approve` from any caller whose `via` is not `cli` with `APPROVAL_NOT_ALLOWED`, and no MCP tool approves or rejects a workflow (`workflow approve` and `workflow reject` map to no tool in the CLI sync test).
As before, this is a boundary of VibeFrame's surfaces, not authentication: an agent host that lets an agent run `vibe workflow approve` without asking clears the gate all the same.
Choosing one of several candidate outputs at an approval step is not built; the step is a pause-and-approve gate.

### Security limits: a definition is untrusted

A workflow file may come from anywhere, including an agent, so it gets the bounds of an agent's workspace even at the CLI:

- **No shell, script or plugin step.**
  A step runs a contract operation or is an approval step; anything else (`shell`, `exec`, a step with a command field) is refused at validation, and there is no flag to allow it.
- **No environment substitution.**
  The only references are the four above; see the section on references.
- **Path confinement.**
  Every file input and every file parameter, literal or resolved from a reference, must stay inside the run's working directory or the runtime's artifact store after symlinks are followed (`staysInside` in `utils/path-confine.ts`).
  A path outside them is `WORKFLOW_PATH_OUTSIDE_ROOT`, at validation for what is known then and again before a step's job is submitted; the step's job then also passes the contract's own `resolveFileParam`.
  A file a step reads from another step must be that step's output, whole (`${{ steps.<id>.output }}`): a file path built from a step's result, or with text around a step reference, is refused at validation with `WORKFLOW_INVALID_PARAMETER`, because no check could bound it before the run.
  Over MCP the workflow file itself must also be inside the agent's workspace, and a run started from elsewhere is reported as not found.
- **Processes only through `execSafe`.**
  The workflow module imports no process API.
  The operations it runs spawn FFmpeg and ffprobe only through `execSafe` in `utils/exec-safe.ts`, with argument arrays and never a shell string, so text with shell metacharacters in a prompt or a file name is passed as one literal argument.
- **No credentials in records.**
  The run record and the receipt carry no key and nothing derived from one.

### Contract additions for the keyless example, and what the mock proves

The committed example is mock image generate, then mock image-to-video, then a local FFmpeg transcode, and it needs no key.
The contract lacked two pieces for it, and M4 adds only those:

- `media.transcode`: a local, free, sync operation that re-encodes a video with FFmpeg to H.264 (yuv420p, even dimensions), with AAC audio when the source has audio, in the container the output's extension names (`.mp4` or `.mov`), never replacing an existing file.
- An `image` parameter on `video.generate`, which every catalog video provider takes as the first frame, and a mock provider for it.
  The mock is local, free and sync: it encodes a short clip of the image held still with FFmpeg inside the job, and the prompt and seed do not change its pixels.
  Like the image mock, it is not registered in the ai-providers registries, the provider resolver, `vibe doctor`, `vibe setup` or the catalog.

The mock video provider proves that the workflow machinery carries an image from one step into an image-to-video step and its output into the next.
It proves nothing about real image-to-video providers: how they accept the image, what they bill, or what they return.
The real-provider path with an image is covered only by the fake provider network, and no real provider was called for M4.

### The workflow receipt

When a run reaches an ending state the orchestrator builds one receipt (`workflow/receipt.ts`, schema version `"1"`) and stores it on the run record.
It lists every step in file order with its status, its job id and execution id, the step's execution receipt from M1, its artifacts with path, media type, size and sha256, its cost (status, decimal-string amount when known, basis) and its error; then the totals (estimated, confirmed and committed as decimal strings, and the steps whose cost is unknown); and the run's budget snapshot from the ledger (limit, reserved, settled, remaining).
A step is reported by its last job, so the totals cover each step's last job only.
The cost of a job a resume replaced is not in the totals; it is in the budget snapshot's `settled`, which covers every job tagged with the run, so `settled` is the whole run's spend.
Listing replaced jobs in the receipt would change its schema for a case only a changed file or input causes; the run record and inspection keep them instead.
A run that ends `failed`, `budget_stopped` or `rejected` is returned by `vibe run` and `workflow_run` as a structured error whose `data` carries the run id, the step at fault and the receipt.

## Error codes

All are structured errors from `workflowError` in `commands/output.ts`, never retryable as they are.

| Code | Exit | When |
| --- | --- | --- |
| `WORKFLOW_INVALID` | 2 | The definition's shape is wrong (a missing `version` included), or the file is not a workflow. |
| `WORKFLOW_VERSION_UNSUPPORTED` | 2 | `version` is not `1`. |
| `WORKFLOW_MIXED_FORMAT` | 2 | A file mixes `action:` and `operation:` steps. |
| `WORKFLOW_UNKNOWN_OPERATION` | 2 | A step names something that is not a contract operation or `approval`. |
| `WORKFLOW_UNKNOWN_PARAMETER` | 2 | A step passes a parameter its operation does not define. |
| `WORKFLOW_INVALID_PARAMETER` | 2 | A parameter value is missing, wrongly typed or refused by the contract. |
| `WORKFLOW_DUPLICATE_STEP` | 2 | Two steps share an id. |
| `WORKFLOW_UNKNOWN_REFERENCE` | 2 | A reference names a step or input that does not exist, or is not one of the four forms. |
| `WORKFLOW_CYCLE` | 2 | Steps depend on each other in a cycle; `data.cycle` lists them. |
| `WORKFLOW_ARTIFACT_TYPE_MISMATCH` | 2 | A step's output (or a file input) is a media type the receiving parameter does not take. |
| `WORKFLOW_INPUT_MISSING` | 2 | A required input was not given. |
| `WORKFLOW_INPUT_INVALID` | 2 | An input is wrongly typed, undeclared or unreadable. |
| `WORKFLOW_PATH_OUTSIDE_ROOT` | 2 | A file input, file parameter or (over MCP) the workflow file is outside the allowed roots. |
| `WORKFLOW_BUDGET_EXCEEDED` | 1 | The run stopped before a step whose estimate did not fit its budget or the shared limit. |
| `WORKFLOW_STEP_FAILED` | 1 | The run ended `failed`; `data.step` names the step. |
| `WORKFLOW_REJECTED` | 1 | A step was rejected and the run ended `rejected`. |
| `WORKFLOW_RUN_NOT_FOUND` | 3 | No such run in the state directory (or none in the caller's workspace), or no earlier run of the file to resume. |
| `WORKFLOW_NOT_WAITING_APPROVAL` | 2 | `approve` or `reject` of a run or step that does not wait for approval. |
| `WORKFLOW_NOT_RESUMABLE` | 2 | `--resume` of a rejected run. |
| `WORKFLOW_OUTPUT_CHANGED` | 1 | `--resume` found a completed step's output gone or changed; nothing was resumed. |

`APPROVAL_NOT_ALLOWED` (exit 2, from ADR 0004) is returned for an approval that does not come from the CLI, and `RUNTIME_NOT_RUNNING` when a run, resume, approve or reject finds no runtime.

## Consequences

Positive:

- A workflow is checked against the same operation schemas, policy and catalog prices that single requests use, before any step runs, and the refusal names the step at fault.
- Steps are durable jobs: a run survives the client exiting and the runtime restarting, and each step's job is visible with the job commands.
- Resume reruns only what failed and what follows it, and refuses rather than pay twice for an output that changed.
- A workflow budget is exact decimal money checked in the same commit as each reservation, so parallel steps cannot jointly cross it.
- A definition cannot run a command, read the environment or touch files outside its working directory and the artifact store.
- Legacy `action:` pipelines run exactly as before.

Negative:

- Running a workflow needs a running runtime (`vibe runtime start`); validate, plan, estimate, inspect and list do not.
- Only contract operations can be steps, so most of what legacy pipelines do (the 33 legacy actions) is not available to workflows yet.
- A workflow budget is a guard on new steps, not a hard cap, for the same reasons as the shared budget in ADR 0004.
- Approval needs the user at the CLI, and an agent can neither approve nor reject a workflow through MCP.
- The keyless example exercises the mock video provider, which says nothing about how a real image-to-video provider behaves.

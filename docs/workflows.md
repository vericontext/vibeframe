---
type: Reference
title: "Media Workflows"
description: "Declarative media workflows run by vibe run: the version 1 file format, inputs, references, conditions, retry, outcome contracts on steps with their verdicts, loop bounds and stop reasons, approval steps, budgets, parallelism, statuses, error codes, resume, and the commands to validate, plan, estimate, run, inspect, approve and resume a workflow."
tags: [workflows, run, jobs, budget, outcome]
---

# Media Workflows

A workflow is a YAML file of steps that each run one VibeFrame operation, such as `image.generate`, `video.generate` or `media.transcode`.
You can check it, plan it and price it before anything runs, and then run it on the local runtime, where every step is a durable job.
A run survives your terminal closing, stops before a step that would cross its budget, can pause for your approval, and can be resumed after a failure without paying again for the steps that already succeeded.
When it ends it returns a receipt listing each step's job, output files with their sha256, and cost.

`vibe run` also runs the older pipeline format, whose steps name an `action:`.
Those files keep working exactly as before; see [the pipeline recipe](./recipes.md#5-run-a-video-as-yaml-pipeline).
A file whose steps name an `operation:` is a workflow, and this page describes it.
The design and its reasons are in [ADR 0005](./adr/0005-declarative-workflows.md), and outcome contracts on steps in [ADR 0009](./adr/0009-outcome-contracts-and-bounded-improvement.md).

## Try the keyless example

The repository has a workflow that needs no API key and bills nothing: [`docs/examples/workflows/mock-image-to-video.yaml`](./examples/workflows/mock-image-to-video.yaml).
It draws a mock still, turns it into a two-second mock clip, and transcodes the clip with FFmpeg.
It needs FFmpeg on your `PATH`.

Run it from an empty directory, because its outputs are written relative to the directory you run it from, under `workflow-output/`.
Point `VIBEFRAME_RUNTIME_DIR` at a directory of your choice to keep the runtime's state out of `~/.vibeframe/runtime`.

```sh
export VIBEFRAME_RUNTIME_DIR="$PWD/vibe-state"
EXAMPLE=<repo>/docs/examples/workflows/mock-image-to-video.yaml

vibe workflow validate "$EXAMPLE"          # schema, references, cycles, types, paths
vibe workflow plan "$EXAMPLE"              # each step's dependencies and the run groups
vibe workflow estimate "$EXAMPLE"          # per-step cost and the total, from the model catalog
vibe run "$EXAMPLE" --dry-run              # the same estimate and plan, from vibe run

vibe runtime start                         # in a second terminal, with the same VIBEFRAME_RUNTIME_DIR
vibe run "$EXAMPLE" --json                 # runs the three steps and prints the receipt
vibe workflow list                         # runs in this state directory
vibe workflow inspect <runId>              # step by step: status, job, outputs, errors, receipt
```

`<repo>` is where you cloned VibeFrame.
Validate, plan, estimate and the dry run need no runtime, make no provider request, start no job and write no file.
`vibe workflow validate` also checks each step that depends on no other step as its job would be checked: the policy, its input files, an output that already exists, and a video provider's key.
The runtime runs the same checks when a run starts, so a refusal the first jobs would get starts no run.
Plan, estimate and the dry run skip these checks, so they work without any key.
`vibe run` without `--dry-run` needs the runtime: without one it fails with `RUNTIME_NOT_RUNNING` and starts nothing.
Each step's job is a normal durable job, so `vibe job list` and `vibe job inspect <jobId>` show it too.

Steps never overwrite a file.
Running the example a second time in the same directory is refused before a run starts, naming the first step, because `workflow-output/still.png` already exists; move the outputs away or run it from another directory.

A second keyless example, [`docs/examples/workflows/outcome-image-to-video.yaml`](./examples/workflows/outcome-image-to-video.yaml), runs the same three kinds of step under [outcome contracts](#outcome-contracts): the still must be a 640x360 PNG at 16:9, and the clip an MP4 of 1.5 to 2.5 seconds with no audio track.
It writes under `outcome-output/`:

```sh
OUTCOME_EXAMPLE=<repo>/docs/examples/workflows/outcome-image-to-video.yaml
vibe workflow validate "$OUTCOME_EXAMPLE"
vibe workflow estimate "$OUTCOME_EXAMPLE"       # adds each contracted step's maxUsd and the run's maxTotalUsd
vibe run "$OUTCOME_EXAMPLE" --json              # with the runtime running
```

The run completes, and the receipts of `still` and `clip` each carry an outcome section with the four verdicts passed and `stopReason` `outcome_met`.

## The file format

```yaml
version: 1
name: still-to-clip
description: A still, an approval, then a clip made from it.
inputs:
  prompt:
    type: string
    default: a paper boat drifting on a calm lake at dawn
  draft:
    type: boolean
    default: true
budget:
  usd: "0.50"
parallelism: 2
steps:
  - id: still
    operation: image.generate
    params:
      provider: mock
      prompt: ${{ inputs.prompt }}
      width: 640
      height: 360
      output: out/still.png

  - id: review
    operation: approval
    needs: [still]

  - id: clip
    operation: video.generate
    needs: [review]
    retry:
      maxAttempts: 3
    params:
      provider: mock
      prompt: ${{ inputs.prompt }}
      image: ${{ steps.still.output }}
      duration: 2
      output: out/clip.mp4

  - id: final
    operation: media.transcode
    when:
      ref: inputs.draft
      equals: false
    params:
      input: ${{ steps.clip.output }}
      output: out/final.mov
```

Top-level fields (no others are allowed):

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | The format version: `1`, as a number or the string `"1"`. |
| `name` | yes | The workflow's name; `--resume` finds earlier runs by it. |
| `description` | no | Free text. |
| `inputs` | no | Typed inputs by name (see below). |
| `budget` | no | `{ usd: "<decimal>" }`: the most the run may spend, as a quoted decimal string. |
| `parallelism` | no | How many steps may run at once, 1 to 16; default 2. The runtime's `--concurrency` caps it too. |
| `steps` | yes | The steps, in file order. |

Step fields:

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique in the file: a letter, then letters, digits, `_` or `-`. |
| `operation` | yes | An operation from `vibe capability list`, or `approval`. |
| `description` | no | Free text. |
| `params` | no | The operation's parameters, checked against its schema in `vibe capability list --json`. An `approval` step takes none. |
| `needs` | no | Step ids this step waits for without reading their output. |
| `when` | no | A condition; when it is false the step is skipped. |
| `retry` | no | `{ maxAttempts: n }`, 1 to 10 attempts in all, the first included. |
| `outcome` | no | An outcome contract: what the step's artifact must be, how many attempts its job may make and what they may cost together (see [Outcome contracts](#outcome-contracts)). Not on an `approval` step. |

There are no shell, script or plugin steps: a step runs an operation or is an approval step, and anything else is refused at validation.
Run `vibe capability list --json` to see every operation, its parameters, its providers and whether it is local and free.

## Inputs

An input has a `type` and optionally `description`, `required` and `default`.
An input with no default is required unless it sets `required: false`.

| Type | Value |
| --- | --- |
| `string`, `number`, `integer`, `boolean` | A value of that type. |
| `image`, `video`, `audio` | A path to a file of that kind, checked by its content, inside the working directory. |

Give inputs on the command line with `--input name=value`, once per input; text is converted to the declared type:

```sh
vibe run still-to-clip.yaml --input prompt="a red kite over the sea" --input draft=false
```

## References

Parameters read inputs and earlier steps with `${{ ... }}`:

| Reference | Value |
| --- | --- |
| `${{ inputs.<name> }}` | The input's value. |
| `${{ steps.<id>.output }}` | The path of the step's first output file. |
| `${{ steps.<id>.result.<key> }}` | A value from the step's non-file result data, by a dotted key path (for example `result.format.duration` of a `media.inspect` step); array items cannot be addressed. |
| `${{ steps.<id>.status }}` | The step's status; in conditions only. |

A parameter that is exactly one reference takes the value with its type, so a number stays a number.
A reference inside longer text is written into the text.
Nothing else is substituted: `${HOME}` and `$still.output` stay literal text, and `${{ env.HOME }}` is refused, so a workflow can never read an environment variable or a key.

A step depends on every step it references and every step in its `needs`, and it starts only once all of them have completed.
A reference to a step's output must be a media type the receiving parameter accepts: an image output cannot feed a parameter that takes a video.
An output path must be written in the file or come from an input; it cannot be built from another step, so every output path is known and checked before the run.

## Conditions

```yaml
when:
  ref: inputs.quality     # or steps.<id>.status, or steps.<id>.result.<key>
  in: [high, max]         # or equals: <value>, or notEquals: <value>
```

`ref` is `inputs.<name>`, `steps.<id>.status` or `steps.<id>.result.<key>`, compared with exactly one of `equals`, `notEquals` or `in`.
Values are compared as they are, with no conversion between types, and a value that is not set compares as `null`.
A step whose condition is false is `skipped`: it gets no job and costs nothing.
A step whose params or `needs` read a skipped step is skipped too.

## Retry

`retry: { maxAttempts: 3 }` retries a step whose provider call failed in a way that may succeed later (rate limiting, a provider or network error, a timeout), until it has made three attempts in all.
A paid request that was sent but got no clear answer (`unconfirmed`) is not retried, because the provider may have accepted and billed it.
A failure that will not change by retrying (a refused request, a missing key, a policy refusal) is not retried.
The state directory's execution policy (`vibe policy show`) may set a lower maximum number of attempts, and that one wins.
A step whose provider job is in an unknown state is never retried; see [Resume](#resume).

## Outcome contracts

A step may say what its artifact must be with `outcome`, the same member a single request takes (see [the execution API page](./execution-api.md#outcome-contracts) for every detail):

```yaml
  - id: clip
    operation: video.generate
    params:
      provider: mock
      prompt: ${{ inputs.prompt }}
      image: ${{ steps.still.output }}
      output: out/clip.mp4
    outcome:
      requirements:
        format: video/mp4             # the MIME type of the bytes
        durationSeconds: { min: 1.5, max: 2.5 }
        audio: absent                 # or required
        # resolution: { width: 640, height: 360 }
        # aspectRatio: "16:9"
        # artifactCount: 1
      attempts: { max: 2 }            # 1 to 10, default 1
      maxSpendUsd: "0.05"             # every attempt together, a quoted decimal string
      # semantic: { evaluator: mock } # off by default
```

`vibe workflow validate` checks the contract against the step's operation as the execution contract does, and refuses a malformed one with `WORKFLOW_INVALID`, naming the step and the path (for example `steps[1].outcome`) with the contract's own message: an unknown member, a wrong type, a duration range whose `min` is above its `max`, or a requirement the operation's output cannot have, such as a duration on an image.
An `approval` step writes no artifact, so it has no outcome.
A first step whose first attempt is estimated above its `maxSpendUsd` is refused with `POLICY_DENIED`, the step named.

After each attempt the runtime measures the step's artifact with ffprobe and records four separate verdicts, each check with what was expected and what was found:

| Verdict | Passes when |
| --- | --- |
| `execution` | The operation ran without an error. |
| `integrity` | Every output exists, is not empty, has a known media signature, is read by ffprobe and decodes from start to end. |
| `technical` | The bytes are the promised type and the requested size (the check every step already had). |
| `compliance` | Every requirement is met, measured on the file: format, resolution, aspect ratio within 1%, duration within the range plus 0.1 seconds on each side, audio, and the artifact count. |

When a requirement is unmet on whole media, the step's receipt is `partial` with `OUTCOME_UNMET`; when an output is not whole media, it is `failed` with `INTEGRITY_FAILED`.
Either way the step is `failed`, the steps that read its output do not run, and the run ends `failed` with `WORKFLOW_STEP_FAILED`, never `completed`.
A semantic evaluator runs only when it is named and every deterministic verdict passed; its result is marked probabilistic and never changes the step's status.

The step's job makes the attempts the contract allows, so `retry.maxAttempts` does not apply to a step with an outcome; the workflow does not retry it again on top.
After each attempt the job stops, in this order, when:

1. the outcome is met (`outcome_met`);
2. `attempts.max`, or the policy's lower `maxAttempts`, is reached (`attempts_exhausted`);
3. the failure would not change by trying again, or the provider may already have billed it (`not_retryable`), including a requirement the step's own params rule out, such as `duration: 2` against a range of 4 to 6 seconds;
4. the attempt produced an artifact that failed with the same checks and the same measurements as the one before (`stalled`; a provider refusal such as a rate limit is never a stall);
5. the next attempt does not fit what is left of `maxSpendUsd`, the run's `budget` or the shared spend limit (`budget_exhausted`).

Otherwise the same request runs again, unchanged: the prompt and params are never rewritten, and an unmet requirement never moves the step to another provider.
Each further attempt is priced and reserved against the run's budget before it is sent, like any step, so the loop cannot cross the budget.
One whose estimate is above the policy's approval threshold waits for approval with nothing sent, and the step shows `waiting_approval` like any step held for approval (see [Approval](#approval)) until `vibe workflow approve <runId>` sends it; a rejection stops the job with `approval_rejected`.
With `attempts.max` 2 and the same failure twice, the stop reason is `attempts_exhausted`; with 3 or more it is `stalled` after the second attempt.

`vibe workflow estimate` prices a contracted step's first attempt like any step, and adds `maxUsd`, the most its job may spend over every allowed attempt (each at the estimate, capped by `maxSpendUsd`), and the run's `maxTotalUsd`.
The total and the budget check stay on first attempts.

## Approval

A step with `operation: approval` pauses the run once the steps before it have completed.
No step after it starts until you approve it.
A paid step whose estimate is over the policy's approval threshold pauses the run the same way.

While it waits, `vibe run` returns with the run's status `waiting_approval`, a note, and the commands to approve or reject it:

```sh
vibe workflow inspect <runId>                       # shows the run and the step as waiting_approval
vibe workflow approve <runId> --wait                # runs what follows and prints the receipt
vibe workflow approve <runId> --step review         # approve only one waiting step
vibe workflow reject <runId> --reason "wrong framing"   # ends the run rejected; nothing after it runs
```

Only you approve, from the CLI.
No MCP tool approves or rejects a workflow, and the runtime refuses an approval that does not come from the CLI with `APPROVAL_NOT_ALLOWED`.

## Budget

`budget: { usd: "0.50" }` caps what the run may spend.
Before each paid step starts, its estimate from the model catalog is reserved against the run's budget in the runtime's budget ledger.
A step whose estimate does not fit in what is left is never sent: the run stops before it with `WORKFLOW_BUDGET_EXCEEDED`, naming the step, the estimate, what was left and the budget, and ends `budget_stopped`.
The steps that fit complete, and nothing after the stopped step runs.
Steps running in parallel reserve one at a time, so together they cannot cross the budget.

The state directory's shared spend limit (`vibe policy set --max-spend`) applies as well, and whichever is lower stops the run first; `vibe budget show` reports the shared figures.
Local operations and the mock providers cost exactly zero.

A budget guards against starting work you did not plan for; it is not a hard cap on what a provider bills:

- A provider can bill more than its estimate; the receipt records what it reported.
- A step the catalog cannot price reserves nothing.
  `vibe workflow estimate` lists such steps as `unknown` and marks the total as a lower bound.
  Under a shared spend limit the policy refuses unpriced work unless it allows it.

Run `vibe workflow estimate` or `vibe run <file> --dry-run` before any workflow with paid steps.

## Parallelism

Steps that do not depend on each other run at the same time, up to `parallelism` (default 2) and never more than the runtime's `--concurrency` (default 4).
`vibe workflow plan` shows each step's dependencies and the groups the steps run in: every step in a group depends only on steps in earlier groups.
Set `parallelism: 1` to run one step at a time.

## Statuses

A run is in one of these statuses:

| Status | Meaning |
| --- | --- |
| `running` | Steps are running or about to start. |
| `waiting_approval` | Only steps waiting for approval remain. |
| `completed` | Every step completed or was skipped. |
| `failed` | A step failed or its outcome is unknown; the steps after it did not run. |
| `budget_stopped` | A step did not fit in the budget and was not sent. |
| `rejected` | A waiting step was rejected. |

A step is in one of these:

| Status | Meaning |
| --- | --- |
| `pending` | Not started yet. |
| `running` | Its job is queued, running or waiting on the provider. |
| `waiting_approval` | An approval step, or a job held for approval. |
| `completed` | Done; its output and cost are in the receipt. |
| `failed` | Its job failed, or its artifact missed the step's outcome contract; the error is on the step. |
| `skipped` | Its condition was false, or it reads a skipped step. |
| `not_run` | The run ended before it could start. |
| `unknown` | Its job was sent, but whether the provider accepted it is unknown. |
| `rejected` | It waited for approval and was rejected. |

`vibe workflow list --status failed` lists the runs in one status.

## Resume

When a run ends `failed` or `budget_stopped`, fix the cause and continue it:

```sh
vibe run <file> --resume                    # the newest run of this workflow from this directory
vibe run <file> --resume --run-id <runId>   # a given run
```

Resume reads the file and inputs again and keeps what already succeeded:

- A completed step whose request did not change, whose input files still have the sha256 they had when the step was sent, and whose output files are still there with the same sha256, is reused: it is not sent again, and its job, receipt and cost appear unchanged in the new receipt.
- A completed step whose request changed (you edited its params or inputs, or a step it reads runs again) runs again as a new job, with the steps after it.
- A completed step that reads a file you changed in place (a `file` or `image` input, or a literal input path in its params) runs again as a new job, with the steps after it, even though its params still name the same path.
  The stale output is never reused; a step with a fixed `output` path then fails on the existing file, so move that file away before you resume.
- A completed step whose request did not change but whose output was deleted or modified stops the resume with `WORKFLOW_OUTPUT_CHANGED`, and nothing runs.
  Restore the file, or change the step (for example its output path) so that it runs as a new step.
- A failed step is retried as the same job when its request and input files are unchanged, or runs as a new job when they changed; then the steps after it run.
- A step whose outcome is `unknown` is never sent again, because the provider may already have it (and may bill it); the run stays failed.
  Check it with `vibe job inspect <jobId>`; if you accept paying for it again, retry that job yourself with `vibe job retry <jobId> --acknowledge-unknown`.

Resume works from a new terminal, and after the runtime was stopped and started again.
Resuming a completed run returns its receipt and sends nothing; a rejected run cannot be resumed.

## Receipts

A run that ends returns a receipt (in `data.receipt` with `--json`, and on `vibe workflow inspect <runId>`).
It lists every step with its status, job id, execution receipt, output files (path, media type, size, sha256) and cost; the totals as decimal strings; and the run's budget (limit, reserved, settled, remaining).
A step is reported by its last job, and the totals sum those jobs only.
When a resume ran a step again as a new job, the job it replaced is listed in the step's `supersededJobIds` on `vibe workflow inspect`, not in the receipt, and its cost is not in the totals.
The budget's `settled` amount covers every job of the run, replaced ones included, so it is the whole run's spend.
A step with an outcome contract carries its job's receipt with the outcome section: the contract, the four verdicts, the semantic record, every attempt's evidence (provider, outputs, cost and verdicts), the number of submissions and the stop reason; that receipt is `completed`, `partial` or `failed`.
Its JSON Schema is [`packages/cli/schemas/workflow/receipt.schema.json`](../packages/cli/schemas/workflow/receipt.schema.json), and the file format's is [`packages/cli/schemas/workflow/workflow.schema.json`](../packages/cli/schemas/workflow/workflow.schema.json).

## Paths and safety

A workflow file is treated as untrusted, even at the CLI:

- Every file input and every file parameter must stay inside the directory you run it from, or the runtime's artifact store, after symlinks are followed; anything else is refused with `WORKFLOW_PATH_OUTSIDE_ROOT` before a file is read or written.
- Text with shell characters (`;`, `$(...)`, backticks, `|`, `&&`, newlines) is passed as data, never run.
- Environment variables are never read into a workflow.

## Errors

Every refusal is a structured error with a stable code; with `--json` its `data` names the step, and the parameter, reference or input, at fault.
Validation errors exit 2 and run nothing.
A first step refused by its own operation's checks keeps the code its job would have failed with (for example `NOT_FOUND`, `API_KEY_MISSING` or `POLICY_DENIED`), with the step named in `data.step`, and runs nothing either.

| Code | Exit | Meaning |
| --- | --- | --- |
| `WORKFLOW_INVALID` | 2 | The file's shape is wrong (for example a missing `version`), it is not a workflow, or a step's `outcome` is malformed (`data.step` and `data.path` name it). |
| `WORKFLOW_VERSION_UNSUPPORTED` | 2 | `version` is not `1`. |
| `WORKFLOW_MIXED_FORMAT` | 2 | The file mixes `action:` and `operation:` steps. |
| `WORKFLOW_UNKNOWN_OPERATION` | 2 | A step names something that is not an operation or `approval`. |
| `WORKFLOW_UNKNOWN_PARAMETER` | 2 | A step passes a parameter its operation does not have. |
| `WORKFLOW_INVALID_PARAMETER` | 2 | A parameter value is missing, wrongly typed or refused by the operation. |
| `WORKFLOW_DUPLICATE_STEP` | 2 | Two steps have the same id. |
| `WORKFLOW_UNKNOWN_REFERENCE` | 2 | A reference names a step or input that does not exist. |
| `WORKFLOW_CYCLE` | 2 | Steps depend on each other in a cycle; `data.cycle` lists them. |
| `WORKFLOW_ARTIFACT_TYPE_MISMATCH` | 2 | A step's output, or a file input, is a media type the parameter does not take. |
| `WORKFLOW_INPUT_MISSING` | 2 | A required input was not given. |
| `WORKFLOW_INPUT_INVALID` | 2 | An input is wrongly typed, undeclared or unreadable. |
| `WORKFLOW_PATH_OUTSIDE_ROOT` | 2 | A path is outside the allowed directories. |
| `WORKFLOW_BUDGET_EXCEEDED` | 1 | The run stopped before a step that did not fit in its budget. |
| `WORKFLOW_STEP_FAILED` | 1 | The run ended `failed`; `data.step` names the step. |
| `WORKFLOW_REJECTED` | 1 | A step was rejected. |
| `WORKFLOW_RUN_NOT_FOUND` | 3 | No such run, or no earlier run to resume. |
| `WORKFLOW_NOT_WAITING_APPROVAL` | 2 | Approve or reject of a run or step that is not waiting. |
| `WORKFLOW_NOT_RESUMABLE` | 2 | Resume of a rejected run. |
| `WORKFLOW_OUTPUT_CHANGED` | 1 | Resume found a completed step's output gone or changed. |

A run that ends `failed`, `budget_stopped` or `rejected` exits 1 and carries the run id, the step and the receipt in `data`, with a suggestion to inspect and resume it.

## Commands

| Command | Runtime | What it does |
| --- | --- | --- |
| `vibe workflow validate <file>` | not needed | Checks the file, its inputs and its first steps. |
| `vibe workflow plan <file>` | not needed | Shows dependencies and run groups. |
| `vibe workflow estimate <file>` | not needed | Prices each step and the total. |
| `vibe run <file> --dry-run` | not needed | The estimate and the plan, through `vibe run`. |
| `vibe run <file>` | needed | Starts a run and waits until it ends or waits for approval. |
| `vibe run <file> --resume [--run-id <id>]` | needed | Continues a run that failed or stopped. |
| `vibe workflow list [--status <s>]` | not needed | Lists runs. |
| `vibe workflow inspect <runId>` | not needed | Shows a run step by step, with its receipt. |
| `vibe workflow approve <runId> [--step <id>] [--wait]` | needed | Approves waiting steps. |
| `vibe workflow reject <runId> [--step <id>] [--reason <text>]` | needed | Rejects waiting steps and ends the run. |

`validate`, `plan`, `estimate` and `run` take `--input name=value`, and every command takes `--state-dir <dir>` (default `$VIBEFRAME_RUNTIME_DIR`, else `~/.vibeframe/runtime`) and `--json`.
`vibe schema workflow.validate` (and the other `workflow.*` paths) prints each command's parameters.

Agents reach the same executors through the MCP tools `workflow_validate`, `workflow_estimate`, `workflow_run` and `workflow_inspect`, scoped to the agent's workspace.
`workflow_run` needs a running runtime, and a run that waits for approval continues only when you run `vibe workflow approve`.

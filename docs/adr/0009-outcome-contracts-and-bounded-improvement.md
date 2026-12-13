---
type: Decision
title: "ADR 0009: Outcome Contracts And Bounded Improvement"
description: "How the execution contract judges the artifact and not only the provider call, as built in M8: the optional outcome member of a request and a workflow step, four separate deterministic verdicts and an optional semantic evaluator, the duration and aspect ratio comparison rules, the partial receipt status, a bounded improvement loop inside durable jobs with its check order, the exact stalled rule and its precedence against the attempt limit, the output replacement rule, and the alternatives that were not taken."
tags: [adr, architecture, execution-contract, outcome, validation, jobs, budget, workflows]
---

# ADR 0009: Outcome Contracts And Bounded Improvement

- Status: Accepted
- Date: 2026-12-13
- Scope: the outcome contract in `packages/cli/src/execution/outcome.ts`, the deterministic verdicts in `packages/cli/src/execution/outcome-validate.ts`, the semantic evaluator interface in `packages/cli/src/execution/semantic.ts`, the outcome branch of `buildReceipt` and the single-attempt rule of `executeOperation` in `packages/cli/src/execution/execute.ts`; the `outcome` member of the request schema and the outcome section and `partial` status of the receipt schema (`packages/cli/schemas/execution/`); the improvement loop in `packages/cli/src/runtime/engine.ts`; the `improve` edge in `packages/cli/src/jobs/states.ts`, the job's `outcome` field and the `closeAndReserve` budget step in `packages/cli/src/jobs/store.ts`; the step-level `outcome` of workflows (`packages/cli/src/workflow/`, `packages/cli/schemas/workflow/`); `--outcome` of `vibe operation validate|estimate|execute` and `vibe job submit`, the MCP tools that take `outcome`, the HTTP request bodies, and the SDK types

## Context

Until M8 a receipt said whether the provider call and the technical validation succeeded: the bytes were the promised type and the requested size.
It did not say whether the artifact was what the caller needed.
A provider could answer "succeeded" with a clip of the wrong length, a file that starts like an MP4 but does not decode, or a video with a sound track the caller wanted absent, and the receipt said `completed`.
A caller that wanted "a 4 to 6 second MP4 with no audio, and try once more if it is not" had to measure the file itself, decide whether another attempt was worth paying for, and track what every attempt cost.

M8 lets a request state what the artifact must be and how much effort may go into getting it.
VibeFrame measures every attempt with the tools it already has, reports four verdicts separately, and may try again inside a durable job, but only within explicit bounds and the M3 accounting.
This ADR describes the code at commit `4851ff7` and later, not a plan.

## Decisions

### The outcome member

A request may carry an optional `outcome` member beside `params` and `routing`:

| Member | Meaning |
| --- | --- |
| `requirements.format` | The MIME type the output's bytes must be, one of the operation's output media types (for example `video/mp4`). |
| `requirements.resolution` | `{width, height}`: the exact pixel size of the picture. |
| `requirements.aspectRatio` | `"W:H"` with positive integers, such as `"16:9"`. |
| `requirements.durationSeconds` | `{min?, max?}`, at least one of them: an inclusive range of seconds. |
| `requirements.audio` | `"required"` or `"absent"`: whether the output must have an audio stream. |
| `requirements.artifactCount` | 1 to 100: how many output artifacts the run must deliver. |
| `attempts.max` | 1 to 10 (the workflow step cap, `MAX_STEP_ATTEMPTS`): how many attempts a durable job may make. Default 1. |
| `maxSpendUsd` | A decimal string of USD: the most every attempt of this execution may cost together. |
| `semantic.evaluator` | The name of a registered semantic evaluator; none by default. |

`parseOutcome()` in `execution/outcome.ts` is the only check of the member, written like `parseRouting()`.
`checkRequest()` in `execution/execute.ts` calls it, so the CLI, the MCP tools, the HTTP API, the job engine and workflow validation refuse a malformed contract with the same `USAGE_ERROR` before anything runs.
It refuses an unknown member at any level, a wrong type, a duration range whose `min` is above its `max`, an unknown evaluator, and a requirement the operation's output cannot have: a duration or an audio track on an image, a picture requirement on audio, or any requirement on an operation that writes no file.
A `format` narrows what the output can be, so `durationSeconds` with `format: "image/png"` is refused even on an operation that could write video.

A first attempt the contract's spend limit cannot cover is refused before anything runs, with `POLICY_DENIED` and rule `outcome_max_spend` (its estimate is above `maxSpendUsd`) or `outcome_unknown_cost` (it has no price to hold against the limit).
A machine without FFmpeg and ffprobe cannot measure anything, so a contract is refused there too.

The request and receipt schemas describe the member and the section, and the contract version stays `"1"`.
A request without `outcome` takes none of these paths: its job, its request hash, its receipt and its events are what they were before M8.

### Four verdicts, kept apart

After an attempt, `validateOutcome()` in `execution/outcome-validate.ts` produces four verdicts, always in this order and always as separate members of the receipt:

1. **execution**: the run itself (the provider call, the FFmpeg step) succeeded.
2. **integrity**: every output exists, is not empty, starts with a known media signature (`detectFileMime`), is read by ffprobe with at least one stream, and decodes from start to end (`decodeError`).
   A file with a valid container signature whose streams do not decode fails here.
3. **technical**: the existing technical validation (`validateOutput` in `execution/artifacts.ts`): the bytes are the promised type and the requested size.
4. **compliance**: each requirement of the contract against what ffprobe measured, and the number of artifacts delivered.

A verdict that cannot be reached is `skipped` with its reason: nothing past a failed execution is checked, and compliance is not measured on an artifact that failed integrity.
A contract with no requirements skips compliance.
Every check records its `expected` and `actual` values as text, so the receipt shows what was measured, not only that something failed.
Paths and FFmpeg's in-memory addresses are scrubbed from the messages, so the same file gives the same verdicts on every run and on every machine.

Integrity and technical validity are separate because they answer different questions.
A file can be the right MIME type and size and still not decode; a decodable file can be a different size than asked.
Keeping them apart lets a caller tell "the provider delivered garbage" from "the provider delivered something else".

The verdicts reuse the existing probing and inspection code: `ffprobe()` and `decodeError()` in `commands/_shared/media-detect.ts` (extended in place with the decode pass), `detectFileMime()` and `validateOutput()` in `execution/artifacts.ts`, all through `execSafe` with argument arrays and `SAFE_INPUT_ARGS`.
There is no second ffprobe wrapper.

### Comparison rules

- **Format** is the MIME type read from the bytes, never the file name or the container name ffprobe reports (which the check records beside it).
- **Resolution** is exact, on the first video stream's stored size.
- **Aspect ratio** `W:H` passes when `|width * H - height * W| <= 1% of height * W`, on the stored picture size, so an encoder's even-size rounding passes and a different ratio does not.
- **Duration** is an inclusive range widened by a fixed tolerance of 0.1 seconds on each side: a clip passes when `min - 0.1 <= duration <= max + 0.1`.
  The duration is the container's, else the first video or audio stream's.
  Containers store durations in their own timescale and encoders end on a whole frame, so a clip asked for 4 seconds may measure 4.04 seconds.
  The tolerance is fixed rather than a fraction, so it never grows with the range and a 0 to 600 second range is not loosened by a minute.
- **Audio** `required` passes with at least one audio stream; `absent` passes with none.
- **Artifact count** passes when at least that many artifacts were delivered and validated.

### Receipt status and the partial status

`Receipt.status` gains `partial`, used only under an outcome contract.
The status follows from the verdicts:

- `failed` when the execution, the integrity of an output or its technical validation failed;
- `partial` when the artifacts are whole but a requirement is unmet (fewer artifacts than asked included);
- `completed` otherwise.

A provider that reports success but delivers bytes that do not decode therefore gives a `failed` receipt with `INTEGRITY_FAILED`, and a wrong-length clip gives a `partial` one with `OUTCOME_UNMET`.
The semantic verdict never changes the status.
A partial receipt keeps its artifacts: they are whole media and may still be useful, so they stay in the receipt and in the artifact store, but nothing reports them as a met outcome.
`vibe operation execute` exits non-zero on a partial receipt and prints it in the error envelope, and a durable job whose outcome is unmet ends in state `failed` with error code `OUTCOME_UNMET`, never `completed`.

The receipt's `outcome` section holds the contract as asked, the four verdicts and the semantic record of the last attempt, the evidence of every attempt (provider, model, outputs, cost, verdicts, semantic record and error), the number of submissions, the stop reason and its detail.
The receipt's existing `validation.semantic.status` reads `performed` only when the section's semantic status is `passed` or `failed`, so a receipt never says both that semantic evaluation ran and that it did not.

### Semantic evaluation is optional and probabilistic

`execution/semantic.ts` defines a `SemanticEvaluator` (id, version, `probabilistic: true`, limitations, and `evaluate()`), whose findings use the review report's issue shape (`ReviewIssue` in `commands/_shared/review-report.ts`).
The only built-in evaluator is `mock`: deterministic, local and free.
It does not look at the pixels or the sound; it checks only that the artifact is the kind of media the operation makes, and says so in its limitations.
It exists so the contract, the receipt and the tests have a real evaluator to run.

The evaluator runs only when the contract names one and all four deterministic verdicts passed.
Otherwise the semantic record is `not_performed` with the reason (none selected, a deterministic verdict failed, no artifact), and the evaluator is not called.
When it runs, its record is marked probabilistic and names the evaluator's id and version, its score (the lowest across the artifacts), its issues, its limitations and its evidence.
A failing semantic verdict is recorded and nothing more: it does not change the status, it is not a reason for another attempt, and it never causes a provider submission.
A model-backed evaluator is not built.

### Synchronous execute makes one attempt

`vibe operation execute` (and the `operation_execute` MCP tool) judges its single attempt against the contract and reports it truthfully.
It never tries again: a contract with `attempts.max` above 1 is refused there with a `USAGE_ERROR` that names `vibe job submit`, since further attempts need a durable job to hold their state, their reservations and their approvals.
Its receipt's stop reason is `outcome_met` when the outcome is met and `attempts_exhausted` otherwise.

### The improvement loop lives in the job engine

A durable job whose request has an outcome contract runs a bounded improvement loop in `runtime/engine.ts`.
It has one decision point, `afterAttempt()`, called wherever an attempt ends: a synchronous run (`runSync`, including the mock video provider), a collected asynchronous result (`collect`), a finished external job (`finishExternal`), and the refusal paths of a submit.

At that point the attempt's evidence is appended and its cost recorded as the budget step that closes its hold settles it.
Then the loop checks, in this order, and the first that applies stops it:

1. The outcome is met: the job completes with stop reason `outcome_met`.
2. The attempt limit is reached: the contract's `attempts.max`, or the policy's `maxAttempts` when it is lower, gives `attempts_exhausted`.
   A cancel requested during the attempt stops the loop as `not_retryable`.
3. A routed job whose attempt failed with a retryable provider error falls back to the next candidate exactly as in M7 ([ADR 0008](./0008-routing-and-placement.md#fallback-inside-durable-jobs)); a fallback the budget cannot hold stops the loop as `budget_exhausted`.
4. The failure is not retryable: `not_retryable` with the kind recorded.
5. The attempt failed exactly as the one before it: `stalled`.
6. The next attempt's estimate does not fit what remains of the contract's `maxSpendUsd`: `budget_exhausted` with the estimate and the remaining amount.
7. The shared budget or the workflow run's budget cannot reserve the next attempt: `budget_exhausted`, and the job's error is `BUDGET_EXCEEDED` with the estimate and the remaining amount.

Otherwise the same request is checked and priced again (`prepareAttempt` with the next attempt's number, as a retry is), and one store commit settles this attempt's hold, reserves the next attempt's estimate (the `closeAndReserve` budget step) and moves the job to `queued`, or to `waiting_approval` when the policy holds the next attempt for approval, along the new gated `improve` edge.
Nothing is sent in that commit: the scheduler dispatches the next attempt from the store like any queued job.

A stopped loop ends the job `completed` only with a completed receipt.
Otherwise it ends `failed` with `OUTCOME_UNMET` for a partial receipt, the budget refusal for a budget stop, or the attempt's own error, and the receipt records every attempt's evidence, the stop reason and its detail.
The stop reasons are `outcome_met`, `attempts_exhausted`, `budget_exhausted`, `not_retryable`, `stalled` and `approval_rejected`.

### What is retryable

`retryableKind()` stays the only retryability source for provider errors, and the job engine branches on `error.kind` only.

- A provider error kind the taxonomy marks not retryable (`auth`, `invalid-request` and the rest) is `not_retryable`.
- An ambiguous kind (`timeout`, `network`, `provider`) after the request may have reached a remote provider is `not_retryable`: the provider may have billed it.
  A submit whose acceptance is unknown keeps its M2 handling and ends in `unknown_external_state`, which the loop never resubmits.
- A policy refusal, a local failure and every other execution error are `not_retryable`, except an output that is not whole media (`INTEGRITY_FAILED`), fails technical validation (`VALIDATION_FAILED`) or a job the provider reported failed.
- An unmet requirement is retryable, except when the request itself rules it out: the request states a parameter explicitly (`duration`, `ratio`, `width` and `height`, or an output whose extension names a type) and the artifact measures what the request asked, so another attempt of the same request cannot meet the requirement.
  A mock clip asked for `duration: 2` that measures 2 seconds against a 4 to 6 second range stops after one attempt as `not_retryable`, with a message saying so.

### The stalled rule and its precedence

An attempt's failure signature is the sorted list of its failed checks, each written as `verdict:name=actual`, across all four verdicts.
An attempt is stalled when its signature is not empty and equals the signature of the attempt immediately before it: the same checks failed with the same measured values.
An attempt whose execution failed (a provider refusal, such as two rate-limit answers in a row) is never compared: it produced no artifact to measure, and whether it is tried again is decided by its failure kind and the attempt limit.
A failed run counts too, since its execution check records the error code and kind as its actual value.
One earlier attempt is compared, not the whole history, so an alternating pattern is not detected as stalled; the attempt limit still bounds it.

The attempt limit is checked before the stalled rule.
So with `attempts.max` 2 and a provider that returns the identical failing artifact, the job stops after exactly 2 submissions with `attempts_exhausted`, and with `attempts.max` 3 or more it stops after 2 submissions with `stalled`, before the limit.
The order follows the cost of being wrong: a limit is a fact the caller set, while "stalled" is an inference from two attempts, so the fact is reported when both apply.

### Accounting for every attempt

Every additional paid attempt goes through M3 accounting as a retry does.
It is priced again (`estimateFor` and the catalog), checked by the policy (`evaluatePolicy`), and reserved in the job store ledger in the same commit that queues it, before anything is sent; when it ends, its hold is confirmed, committed or released exactly as a job without a contract settles.
The shared spend limit (`maxSpendUsd` of the policy) and a workflow run's budget are checked by the store when the reservation is made, so a loop cannot take either past its limit, and a refused reservation leaves the open hold as it was.

The contract's own `maxSpendUsd` is checked by the engine against the settled costs of the attempts so far, as decimal strings through `policy/money.ts`.
Under a contract that sets it, an earlier attempt whose cost is unknown, or a next attempt with no price, stops the loop as `budget_exhausted` rather than spending against an unknown.
After the job ends, the ledger's settled amount equals the sum of the attempt costs in the receipt and nothing is left reserved.

The loop's state (the evidence of every attempt that ended, the pending next attempt and its estimate, and the last attempt's receipt while the next one waits) is the job's optional `outcome` field, written in the same commit that moves the job.
A runtime restart between attempts finds the job `queued` with its evidence and its pending attempt, and sends that attempt once; the store stays at schema version 6, since the new field is optional.

### Approval of an additional attempt

A next attempt whose estimate is above the policy's approval threshold waits in `waiting_approval` with its reservation held and nothing sent.
`vibe job approve <id>`, or `POST /v1/jobs/{id}/approve` with the approval token, sends exactly one more attempt.
`vibe job reject <id>` ends the job `failed` with the evidence so far, the last attempt's receipt, stop reason `approval_rejected` and its hold released.
An approval over MCP is refused with `APPROVAL_NOT_ALLOWED`, as before.

### The loop never rewrites the request

Every attempt of one execution sends the prompt and the generation parameters the user gave.
The loop has no code that changes a prompt, adds words to it, or picks other parameters, and an unmet outcome never moves the job to another provider: the only provider change is M7's fallback on a retryable provider error of a routed request.
Changing the request between attempts would change the creative intent without the user, would make attempts incomparable, and would make the stalled rule meaningless.

### The output replacement rule

Steps and operations never overwrite a file, but every attempt of one job writes the same `output`.
A later attempt may therefore replace the output file an earlier attempt of the same job delivered, and only while that file still holds the bytes recorded for it (its sha256 in the job's artifacts).
Before the next attempt is queued, the earlier attempt's outputs are copied into the artifact store, so the evidence of every attempt stays retrievable by its hash.
For a synchronous attempt (the mock providers) the earlier file is set aside while the attempt runs and put back if the attempt writes nothing there; for a downloaded result it is replaced at delivery.
A file at the output path with any other content is never replaced, and the attempt fails as it always did.

### Workflow steps

A workflow step may carry the same `outcome` member.
`vibe workflow validate` checks it with `parseOutcome()` against the step's operation and refuses a malformed one with `WORKFLOW_INVALID`, naming the step and the path (`steps[i].outcome`); an `approval` step writes no artifact and has none.
The step's job runs with the contract, so the loop above decides its attempts and the step's `retry.maxAttempts` is not applied to it.
A step whose job ends `OUTCOME_UNMET` is `failed`, the steps after it do not run on its artifact, and the run does not end `completed`; the workflow receipt carries the step's execution receipt with its outcome section.
`vibe workflow estimate` reports for each contracted step `maxUsd`, every allowed attempt at its estimate capped by `maxSpendUsd`, and `maxTotalUsd` for the run; the total and the budget check stay on first attempts.

## Alternatives considered

- **A single `valid` flag or a combined score.**
  Rejected: it hides which check failed and mixes measurements with judgements.
  Four verdicts with expected and actual values let a caller act on the specific failure.
- **Letting the semantic verdict decide the status or trigger a retry.**
  Rejected: an evaluator's verdict is probabilistic, and spending money on it would make the bill depend on a guess.
  It may become an input once a model-backed evaluator is built and measured; it is not one now.
- **A retry loop in synchronous `vibe operation execute`.**
  Rejected: a process that exits cannot hold a reservation, wait for approval or survive a crash between attempts, which are the guarantees M2 and M3 give jobs.
- **Rewriting or "enhancing" the prompt between attempts.**
  Rejected: it changes the user's creative intent without asking, and makes attempts incomparable (see above).
- **Switching provider when a requirement is unmet.**
  Rejected for M8: it is quality-aware routing, which needs evidence about providers that does not exist yet.
  M7's fallback on provider errors is unchanged.
- **Comparing the whole history for the stalled rule, or a similarity threshold.**
  Rejected: an exact comparison with the attempt before is explainable and deterministic; a threshold would need tuning without data.
- **A relative duration tolerance.**
  Rejected: it grows with the range, so long clips would pass by whole seconds; a fixed 0.1 seconds covers container and frame rounding.
- **Trimming, padding or transcoding to meet a requirement.**
  Not built: a free local remedy that only changes the container could replace a paid attempt, but anything that alters content to meet a duration, resolution or aspect requirement would make the receipt lie about what the provider delivered.
- **A new job state for an unmet outcome.**
  Rejected: `failed` with `OUTCOME_UNMET` and a `partial` receipt says the same thing to every existing client, and a client that does not know `partial` still sees a failed job.

## What is not built

- A model-backed semantic evaluator, and any live or paid evaluation.
- Semantic verdicts that drive a retry or a provider switch.
- A free local transform remedy (for example remuxing to the required container) in place of a paid attempt.
- A contract-level approval point that holds every additional attempt for approval regardless of the policy threshold.
- Outcome contracts and loops in the legacy `vibe generate`, `vibe build`, `vibe remix` and `vibe run` pipeline paths.
- Content-aware requirements beyond the listed ones (black frames, motion, subtitle accuracy, reference preservation), signed receipts and provenance standards.
- Verification against a live provider or a real remote host.

## Consequences

Positive:

- A receipt says whether the artifact meets what was asked, measured, with the evidence of every attempt; a provider's "success" with a corrupt or wrong file is no longer reported as a met outcome.
- Additional attempts cost what the caller allowed and no more: the attempt limit, the contract's spend limit, the shared budget, a workflow run's budget and the approval policy all bound them, and a restart neither loses evidence nor sends an attempt twice.
- A request without a contract behaves exactly as before.

Negative:

- Every contracted attempt decodes its outputs once, which takes time for long videos.
- Only listed technical requirements are measured; whether the content matches the prompt is not judged.
- The stalled rule sees only the attempt before, and a provider that varies its failure keeps trying until the attempt limit.
- Everything here is verified with the fake provider network, the deterministic mock providers and local FFmpeg; no live provider, real evaluator or remote host was used.

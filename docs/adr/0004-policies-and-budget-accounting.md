---
type: Decision
title: "ADR 0004: Execution Policies And Budget Accounting"
description: "How VibeFrame enforces one execution policy in the execution contract, accounts for spend in decimal money through a transactional budget ledger in the job store, holds jobs for approval, and what a shared budget does and does not guarantee, as built in M3."
tags: [adr, architecture, policy, budget, jobs]
---

# ADR 0004: Execution Policies And Budget Accounting

- Status: Accepted
- Date: 2026-12-12
- Scope: execution policies and budget accounting as built in M3 (`packages/cli/src/policy/`, `execution/estimate.ts`, the policy step in `execution/execute.ts`, the budget ledger in `jobs/store.ts`, the `waiting_approval` state in `jobs/states.ts`, reservation and settlement in `runtime/engine.ts`, `vibe operation validate|estimate`, `vibe job approve|reject`, `vibe policy show|set`, `vibe budget show`, and the MCP tools `operation_validate`, `operation_estimate`, `job_reject`, `policy_show` and `budget_show`)

## Context

[ADR 0002](./0002-execution-contract.md) gave VibeFrame one execution contract, and [ADR 0003](./0003-durable-jobs-and-local-runtime.md) made its requests durable jobs run by a single-writer local runtime.
Neither said what may run or how much may be spent.
Every paid command already had its own `--max-cost` ceiling (`BuildBudget` in `commands/_shared/build-budget.ts`) and every paid generation already wrote a take, but those are per command and per process.
Two agents submitting jobs to the same runtime at the same time each saw the whole budget, and nothing stopped a job that an operator would not have allowed.

M3 adds one execution policy per runtime state directory, a shared spend limit that jobs reserve against in the job store, an approval state for requests over a threshold, and validate and estimate entry points on the contract.
This ADR records the decisions made while building it.
It describes the code at commit `9f68cbc` and later, not a plan.
[ADR 0001](./0001-typescript-core.md) still holds: everything here is TypeScript inside `packages/cli`, and M3 adds no dependency (the policy schema uses `zod`, which the CLI already depends on).

## Layout

- `packages/cli/src/policy/` holds the pure pieces: decimal money (`money.ts`), the shared accounting types (`accounting.ts`), and the policy document, its file, and the one decision function (`policy.ts`).
- `packages/cli/src/execution/estimate.ts` prices a request from the model catalog before it runs.
- `prepareOperation` in `execution/execute.ts` calls the estimate and the decision function; `validateOperation` and `estimateOperation` are built on the same steps.
- `jobs/store.ts` holds the budget ledger, and `runtime/engine.ts` reserves, approves, rejects and settles.
- `commands/policy.ts`, `commands/budget.ts`, `commands/operation.ts` and `commands/job.ts` are the Commander commands, and `tools/manifest/policy.ts`, `tools/manifest/operation.ts` and `tools/manifest/job.ts` define the MCP tools.
  Each command and its tool call the same executor or contract function.

## Decisions

### Money is bigint micro-dollars, with one float boundary

Every figure the policy and the ledger decide on (a spend limit, an approval threshold, a reservation, a settled charge) is a `bigint` count of micro-dollars (1 USD is 1,000,000) in memory and a plain decimal string on disk and in JSON (`money.ts`).
Sums are exact: `0.1 + 0.2` is `0.3`, and a thousand reservations of `0.001` are `1.000`.
No authoritative figure is computed with JavaScript number arithmetic, and `money.ts` uses neither `parseFloat` nor `toFixed`.

`parseUsd` accepts only a non-negative plain decimal with at most six decimal places.
A negative amount, exponent form (`1e-3`), a seventh decimal, a bare point (`1.` or `.5`), whitespace and non-strings are refused with a `MoneyFormatError`.
`formatUsd` writes at least two decimals and no trailing zeros beyond them (`1.00`, `0.0015`), and `parseUsd(formatUsd(x))` returns `x`.

The existing estimators and the model catalog price in JavaScript numbers.
Their figure crosses into decimal money exactly once, through `fromEstimatorUsd`.
It reads the number through its shortest round-trip decimal form (`String(n)`, so `0.04` is read as 0.04 and not as the nearest binary double) and rounds that decimal half-up at the sixth decimal place with integer arithmetic: `0.0000005` becomes one micro-dollar and `0.00000049` becomes zero.
NaN, infinities and negative numbers are refused.

These alternatives were considered and rejected:

- **Floats with rounding at each step.**
  Rounding hides drift in a single sum but not across thousands of reservations and settlements replayed from a journal, and the comparison against the limit is exactly where a drift of one micro-dollar flips a decision.
- **A decimal library.**
  It adds a dependency for addition, subtraction and comparison of one currency at a fixed scale, which `bigint` does natively.
- **Rewriting the existing estimators, `BuildBudget` and the take ledger onto decimal money.**
  They keep their float `costUsd` fields and their behavior; M3 converts at the boundary and changes no existing figure.

### Estimates come from the catalog only, and unknown stays unknown

`estimateFor` in `execution/estimate.ts` prices a request without a key and without a connection:

- A local operation (`media.resize`, `media.thumbnail`, `media.inspect`) and the mock provider are exactly zero, basis `none`.
- `image.generate` with a real provider is the catalog list price of one image (`catalogImageCostUsd`), basis `catalog`.
- `video.generate` is the catalog-priced usage the provider expects the request to bill (`expectedVideoCostUsd`), basis `catalog`.
- Anything the catalog cannot price is `unknown`, with no amount.

`catalogImageCostUsd` was split out of `estimateImageCostUsd` in `commands/_shared/image-cost.ts` so the contract can read the catalog price without its fallback; `estimateImageCostUsd` behaves exactly as before for existing commands.
The estimate never falls back to a tier upper bound (`lookupCostEstimateUpperBound` or `COST_ESTIMATES`).
A tier bound is a ceiling for a single command's `--max-cost` check, not a price, and putting it in a shared ledger would make one unpriced job hold the budget of many.
Instead the policy decides what unpriced work may do (see `unknownCost` below).

A receipt whose cost basis is a tier upper bound therefore reports its accounting cost as `unknown`, with no amount.

### The five cost states

`CostStatus` in `policy/accounting.ts` names where a cost figure is in its life:

- `estimated`: priced before the run, from the catalog (exactly zero for local work and the mock provider).
- `reserved`: held against the shared budget; the work is not settled yet.
- `committed`: settled at the estimate, because the provider did not report the charge.
- `confirmed`: settled at the charge the provider reported or that was metered (or exactly zero for work that bills nothing).
- `unknown`: no price is known, and no amount is invented for it.

A reservation has its own state: `reserved` while it is open, then `committed`, `confirmed` or `released`.

### The policy document lives in the state directory, and only the CLI writes it

The policy is one JSON document per runtime state directory, `<stateDir>/policy.json` (`policyPath` in `jobs/paths.ts`).
The state directory resolves as in ADR 0003: `--state-dir`, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`.
Its fields, all optional, are:

- `allowedOperations`, `allowedProviders`, `allowedModels`: non-empty allow lists; the mock provider counts as a provider.
- `localOnly`: only local operations and the mock provider may run.
- `maxAttempts`: the most attempts one job may make, the first included.
- `maxDurationSeconds`: the longest one attempt may run.
- `unknownCost`: `allow`, `approve` or `deny` for a request with no known price; the default is `deny` when `maxSpendUsd` is set and `allow` otherwise.
- `approvalThresholdUsd`: requests estimated strictly above it wait for approval.
- `maxSpendUsd`: the shared spend limit of the state directory.

Amounts are decimal strings.
The schema is strict (`policySchema`, `zod` with `.strict()`), so an unknown field is refused rather than ignored.

`vibe policy set` writes the whole document, from `--file`, rule flags, or both with the flags laid over the file; rules not given are removed.
It writes atomically: a temporary file at mode 0600 beside it, `fsync`, rename, `fsync` of the directory, and the directory is created at 0700 when missing.
An invalid document is refused with `POLICY_INVALID` and nothing is written.

A missing file means no restrictions, and every M2 path behaves as it did.
`loadPolicy` refuses, with `POLICY_INVALID`, a file that is a symlink, is not a regular file, belongs to another user, is writable by other users, is not JSON, or does not match the schema.
An unreadable policy fails closed for paid remote work only: local operations and the mock provider run as if there were no policy, so a broken file never blocks free local work.

The engine reads the file at each decision (submit, dispatch, retry, each tick's duration check, `budget()`), so a change applies without a restart.
The runtime never writes it, so the journal keeps exactly one writer and the policy file another, and neither has to coordinate with the other.

The policy was not put in the journal, in the config home, or behind a runtime method:

- **In the journal**, setting it would need a running runtime and a new write method on the transport, and a policy would vanish with a journal that was moved aside.
- **In the config home** (`~/.vibeframe/config.yaml`), one policy would cover every state directory, while the budget it limits is the ledger of one state directory.
- **Behind a runtime method**, an MCP client could reach the method with the same token as `submit`.

No MCP tool writes the policy or the budget.
`policy_show` and `budget_show` are read-only, the MCP tools take no state directory (as in ADR 0003), and `policy set` is mapped to no tool in the CLI sync test.
An agent therefore cannot set or loosen the rules through VibeFrame's own surfaces.
This is a boundary of the VibeFrame surfaces, not a sandbox: an agent host that also gives the agent a shell can run `vibe policy set` or edit the file, and keeping that out of reach is the host's permission system's job.

### One enforcement point: `prepareOperation`, plus the store's atomic reservation

The policy is evaluated in one place, `prepareOperation` in `execution/execute.ts`, in this order:

1. The contract checks: the version, the operation, the params against its schema.
2. The target: the provider, the catalog model and its lifecycle, and the location, with no key and no file.
3. The estimate (`estimateFor`).
4. The policy of the context's state directory (`loadPolicy`), and the one decision function, `evaluatePolicy`.
5. Only then the operation's own checks: paths, inputs, FFmpeg, and the provider key.

`evaluatePolicy` is pure: it decides on the request and its estimate alone, and returns `allowed`, `approval_required`, or a `POLICY_DENIED` failure.
A local request or the mock provider costs exactly zero whatever estimate is passed, so it is never unpriced and never over the threshold.

Because the policy runs before the key is resolved, a refused request is refused the same way with or without an API key and before any provider request.
Every surface reaches the same step: `executeOperation` (behind `vibe operation execute` and `operation_execute`), the engine's `submit` (behind `vibe job submit` and `job_submit`), the engine's dispatch and retry, and `validateOperation` and `estimateOperation`.
No command module and no manifest tool evaluates or loads the policy; they pass the refusal through.

Whether an estimate fits the remaining budget is not decided by `evaluatePolicy`, because only the store holds the ledger.
The store checks it synchronously inside the single writer, before anything is written (see below).
That is the second and last place a spend decision is made.

### The budget ledger is in the job store

The job store keeps the shared budget ledger (`jobs/store.ts`).
A `budget` journal op (`reserve`, `settle` or `release`, with the job id and a decimal-string amount) is committed in the same transaction as the job put and the event it belongs to, so the journal never holds a reservation without its job, nor settled spend without the reservation it settles.
The store folds the ops into the open reservations per job and the settled total.

`createJob` takes an optional reservation and the limit, and `transition` takes an optional budget step.
Before anything is written, the store checks `settled + open reservations + estimate <= limit` and throws `BUDGET_EXCEEDED` (with `estimate`, `remaining` and `limit`) when the reservation does not fit.
Every job write is synchronous, and the engine does not await between pricing a request and creating its job, so two concurrent submits reach the check one at a time and cannot both take the last of the budget.

A job holds at most one open reservation.
A retry that reserves again first settles a hold the previous attempt kept as `committed`, in the same commit.
Settling or releasing a job with no open reservation changes nothing in the ledger.

`STORE_SCHEMA_VERSION` is 2.
The `MIGRATIONS` step `from: 1` is the identity on ops: a version 1 journal has no `budget` op, and a version 1 job without the new optional fields (`estimate`, `reservation`, `policy`) reads as a job with no reservation.
A writable open rewrites the journal under the version 2 header as ADR 0003 describes; a read-only open migrates in memory.

`budget(limit)` returns the snapshot: `limit`, `reserved` (open reservations), `settled` (committed and confirmed), and `remaining` (`limit - settled - reserved`), all decimal strings, with `limit` and `remaining` null when no limit is set.
`vibe budget show` and `budget_show` fold it read-only from the journal, so they answer with or without a runtime.

### What reserves

The engine reserves when a job is accepted and when it is retried (`reservationFor` in `runtime/engine.ts`), only when the policy sets `maxSpendUsd` and the estimate is a known amount above zero.
A retry that only collects again from the same provider job takes no new reservation; it keeps the hold it had.
Local work, the mock provider and unpriced work reserve nothing.
Without a spend limit nothing is reserved, so the ledger counts only jobs accepted while a limit was set.

### Reservation and settlement per terminal state

Each attempt's reservation is closed in the same commit as the state that ends it:

| How the attempt ends | Budget step | Reservation ends |
| --- | --- | --- |
| `completed`, the provider reported or metered the charge | settle at that charge | `confirmed` |
| `completed`, no reported charge | settle at the estimate held | `committed` |
| `failed`, refused at dispatch (the policy or a contract check) | release | `released` |
| `failed`, no API key, nothing sent | release | `released` |
| `failed`, a definitive provider refusal at submit | release | `released` |
| `failed` or `cancelled`, a poll saw the provider end the job | settle at a reported charge above zero, else release | `confirmed` or `released` |
| `failed`, a sync paid run that may have reached the provider, or a result that failed validation | settle at a reported charge above zero, else at the estimate held | `confirmed` or `committed` |
| `failed`, a download, integrity or delivery failure after the provider finished | none: the hold stays, and `job retry` collects again under it | `reserved` |
| `cancelled` from `queued` | release | `released` |
| `cancelled` from `waiting_approval` (reject or cancel) | release | `released` |
| `cancel_requested` | none until a poll confirms the cancel | `reserved`, then as the poll decides |
| `unknown_external_state` | none: the provider may have billed, so the hold stays | `reserved` |
| `failed` with `max_duration`, a paid job the provider could not cancel | settle at the estimate held | `committed` |
| `cancel_requested` with `max_duration`, the provider accepted the cancel | none until a poll confirms it | `reserved`, then `released` |
| `failed` with `max_duration` or a runtime error, local work | release | `released` |

An `unknown_external_state` hold is never released on its own.
It counts against the budget until a person acknowledges a retry, which commits it and takes a new reservation in one commit.
After a restart every reservation comes back from the journal unchanged; recovery releases only what a local job cut off in `running` held, which is nothing.

### Approval: the `waiting_approval` state

`waiting_approval` is a new state in `jobs/states.ts`.
A request whose decision is `approval_required` (estimated above `approvalThresholdUsd`, or unpriced under `unknownCost: approve`) is created in it, with its reservation taken in the same commit, and nothing is sent.
It holds no concurrency slot and is not timed by `maxDurationSeconds`.

The new edges are:

| From | To | Gate | When |
| --- | --- | --- | --- |
| `waiting_approval` | `queued` | `approved` | `job approve` |
| `waiting_approval` | `cancelled` | | `job reject`, or `job cancel` withdrawing it |
| `waiting_approval` | `failed` | | allowed by the table; no M3 path takes it |

The decision is taken again when a queued job is dispatched.
A job the policy now holds for approval (the threshold was set or lowered after it was queued, or the runtime restarted under a new policy) and that nobody approved fails with `APPROVAL_REQUIRED` before any provider request, and its reservation is released; `job retry` submits it again, to wait for approval.
| `failed`, `cancelled` | `waiting_approval` | `retry` | a retry over the threshold |
| `unknown_external_state` | `waiting_approval` | `acknowledged_retry` | an acknowledged retry over the threshold |

`approve` moves the job to `queued` with its reservation still held and records `approvedBy` (`via` and time) on the job's policy decision; the receipt carries it.
`reject` moves it to `cancelled` with a `JOB_REJECTED` error carrying the reason, releases the reservation, and sends nothing.
Both refuse a job that is not in `waiting_approval` with `JOB_NOT_WAITING_APPROVAL`.
They are runtime methods (`approve` and `reject` in `RUNTIME_METHODS`), so the single writer applies them.

### Attempts and duration

The policy is evaluated before the request is priced where the price does not matter: when a provider's estimator refuses a request, a provider, model, operation, local-only or attempts rule that refuses it anyway answers first, with `POLICY_DENIED`.

`maxAttempts` is checked when a retry is asked for, before the request is checked, priced or written: attempt `n + 1` past the maximum is refused with `POLICY_DENIED` rule `max_attempts`, and nothing is sent.
`prepareOperation` checks it again at dispatch with the job's attempt number.

`maxDurationSeconds` is checked on each `tick()` against the engine's injectable clock, from when the current attempt left the queue.
A job past it is ended with a `POLICY_DENIED` job error whose message names `max_duration`, and a `policy_enforced` event with the rule:

- a local job in `running` fails and releases;
- a paid job in `running` fails, and its hold is committed, because the paid call may still bill;
- a sync run cannot be interrupted, so a job ended in `running` may still finish its run: the job stays failed, and what the run produced (its outputs, the take, the receipt status and cost) is recorded on the job as its artifacts and in a `late_result` event, so the record matches the files on disk, and a charge the run reported or metered above what the job's end settled is added to settled spend (`recordCharge`, a `settled` event with `late: true`); an estimate adds nothing, as for any job without a hold, and settled spend is never lowered;
- a job in `waiting_external` is cancelled at the provider where the provider can cancel (`cancel_requested`, released once a poll confirms the cancel), and otherwise fails with its hold committed.

Jobs in `submitting` or `collecting` are left to finish, and `queued` and `waiting_approval` jobs are not timed.
An unreadable policy skips the duration check for that tick, with a log line.

### Error codes

All are structured errors from `commands/output.ts` (`policyError` and `jobError`), never retryable as they are:

| Code | Exit | When |
| --- | --- | --- |
| `POLICY_DENIED` | 1 | The policy refuses the request; `data.rule` names the rule. |
| `BUDGET_EXCEEDED` | 1 | The estimate does not fit in the remaining budget at submit or retry; `data` has `estimateUsd`, `remainingUsd` and `limitUsd`. |
| `APPROVAL_REQUIRED` | 1 | A sync `operation execute` request the policy holds for approval; only a job can wait. |
| `POLICY_INVALID` | 2 | The policy file cannot be read or does not match the schema, or `policy set` was given an invalid document; `data.issues` lists the problems. |
| `JOB_NOT_WAITING_APPROVAL` | 2 | `approve` or `reject` of a job that is not in `waiting_approval`. |

The `POLICY_DENIED` rules are:

- `allowed_operations`, `allowed_providers`, `allowed_models`: the request is outside an allow list.
- `local_only`: a remote provider under `localOnly`.
- `max_attempts`: a retry past `maxAttempts`.
- `unknown_cost`: an unpriced request under `unknownCost: deny` (the default with a spend limit).
- `budget_requires_job`: paid remote work through sync `operation execute` while a spend limit is set.
- `max_duration`: named in the error of a job the runtime ended for running too long, and in its `policy_enforced` event.

### Sync `operation execute` under a budget is refused toward `job submit`

When the policy sets `maxSpendUsd`, `executeOperation` refuses paid remote work with `POLICY_DENIED` rule `budget_requires_job`, and a request over the approval threshold with `APPROVAL_REQUIRED`; both point at `vibe job submit`.
`validateOperation` returns the same refusal.
Only the runtime writes the journal, and a sync run in another process cannot reserve in it without becoming a second writer; nor can a sync run wait for an approval.
Running it unreserved would let it spend the budget the jobs were checked against.
Free local operations and the mock provider still run through `operation execute` with no runtime, with or without a policy.

### What a budget guarantees

The shared budget stops the next dispatch, not an in-flight overrun.
A job is admitted only if its estimate fits, and once the limit is reached no further job is accepted, but:

- A provider can bill more than the estimate.
  The settlement records the reported charge, and `remaining` can go negative.
- A job already accepted is not stopped when the limit is lowered; it keeps its reservation and runs.
- Unpriced work reserves nothing; it runs under a spend limit only when the policy explicitly allows or approves unknown cost.
  When the provider reports what it charged, that charge is settled spend all the same (a `charge` budget operation with a `settled` event whose `reserved` is null), so it lowers `remaining`; unpriced work whose provider reports nothing adds nothing.
- Jobs accepted while no limit was set reserved nothing and are not in the ledger.
- `vibe generate *`, `vibe edit *`, `vibe build`, `vibe run`, `vibe take extend|edit` and `vibe remix` are not gated by the policy and do not reserve against the shared budget; they keep their own `--max-cost` ceiling.
- Spend outside VibeFrame, on the same provider keys, is not seen at all.

There is no unconditional hard cap on provider spend.
The budget is a guard that refuses new work against the operator's limit using the best figure available, and the take ledger stays the record of what was billed.

### Only the user approves

An approval threshold an agent could clear itself would be no control, so approval comes only from the user at the CLI (`vibe job approve <id>`).
There is no MCP approve tool, and the engine refuses an approval that arrives with `via` other than `cli` with `APPROVAL_NOT_ALLOWED` (exit 2), whose suggestion is the CLI command to ask the user to run; the job keeps waiting and nothing is sent.
An agent can still reject with `job_reject`, since rejecting only tightens.
The policy itself and the spend limit cannot be changed through MCP either.
`approvedBy.via` stays in the decision, and in M3 it is always `cli`.

The CLI is not authenticated against an agent that can run shell commands: an agent host that lets an agent run `vibe job approve` without asking clears the threshold all the same.
The boundary is the host's confirmation of that command, as for any paid CLI command; VibeFrame no longer hands the agent a tool that skips it.

### Receipts record the policy decision, the reservation and the cost basis

A receipt gains one optional `accounting` object, under contract version 1 (`receipt.schema.json`):

- `policy`: the decision (`allowed` or `approval_required`), the rules evaluated in order, and `approvedBy` when it was approved.
- `reservation`: the amount held as a decimal string and how it ended (`reserved`, `committed`, `confirmed`, `released`), or null when nothing was reserved.
- `cost`: the cost status, the decimal-string amount (absent when `unknown`, required otherwise), and the basis.

The existing float `cost.usd`, `cost.basis` and `cost.verified` are unchanged beside it.
A receipt from `operation execute` carries a null reservation; a job's receipt carries the reservation as the budget step committed with it leaves it.
The addition is optional and additive, so receipts written before M3 still validate.

## Consequences

Positive:

- One decision function and one prepare step decide for every surface, so the CLI, MCP and direct calls return the same code and rule, before any provider request and without a key.
- Concurrent jobs cannot reserve more than the limit, because the check and the write happen in one synchronous step of the single writer.
- Budget figures are exact decimal strings and survive a restart with the journal.
- Unpriced work is never given an invented figure; the operator chooses whether it may run.
- With no `policy.json`, everything behaves as in M2, and `--max-cost` and the take ledger are unchanged.

Negative:

- The policy covers only `operation execute` and durable jobs; the legacy paid commands are outside it until they move onto the contract.
- A budget is a guard against new work, not a hard cap: overruns of a reported charge, unpriced work an operator allows, and limits lowered after acceptance can all take settled spend past the limit.
- Paid sync work cannot run through `operation execute` while a spend limit is set, so callers have to submit a job and run a runtime.
- Approval needs the user at the CLI; an agent can only reject or ask.
- One policy and one budget per state directory: there are no per-project, per-team or time-windowed budgets.

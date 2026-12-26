---
type: Decision
title: "ADR 0008: Routing And Placement"
description: "How the execution contract chooses a provider, as built in M7: the optional routing member of a request, the routing decision and its reason codes, the selection rules and tie-breaks, placement and the stricter-of rule with a local-only policy, explicit choices that are honored or refused and never replaced, a budget- and approval-gated fallback inside durable jobs and why possibly billed failures do not fall back, the local concurrency limit, the runtime's local resources, and the local image adapter and its loopback-only rule."
tags: [adr, architecture, execution-contract, routing, placement, runtime, budget, local]
---

# ADR 0008: Routing And Placement

- Status: Accepted
- Date: 2026-12-13
- Scope: the routing module `packages/cli/src/execution/routing.ts` and its one caller, `assess()` in `packages/cli/src/execution/execute.ts`; the `routing` member of the request schema and the routing decision in the receipt schema (`packages/cli/schemas/execution/`); the routing fallback and the local concurrency limit in `packages/cli/src/runtime/engine.ts`; the `fallback` edge in `packages/cli/src/jobs/states.ts` and store schema 6 in `packages/cli/src/jobs/store.ts`; local resources in `packages/cli/src/runtime/local-resources.ts` and `GET /v1/runtime/capabilities`; local endpoints in `packages/cli/src/execution/local-endpoints.ts`; the local image generator in `packages/ai-providers/src/local-image/local-image-generator.ts`; the routing flags of `vibe operation validate|estimate|execute` and `vibe job submit`, `--local-concurrency` of `vibe runtime start`, the MCP tools that take `routing`, and the SDK types

## Context

Until M7 a request either named its provider or got the resolver's default (the configured provider, else the first one with a key), and nothing said why.
A caller that wanted "the cheapest provider that can do this", "only on this machine" or "try these in this order" had to work it out itself from the capability listing, the catalog and its keys, and then name one provider.
A durable job whose provider was rate-limited failed, even when another provider could have served it within the budget.
The runtime ran local FFmpeg work and remote jobs under one concurrency limit, so a burst of local encodes could take every slot of a small machine, and nothing reported what the machine could run.

M7 adds a deterministic, explainable routing layer to the execution contract.
It is a selection among what VibeFrame already knows (the capability descriptors, the model catalog's prices, the keys present, the policy, the local tools), not a measurement of providers.
This ADR describes the code at commit `7090475` and later, not a plan.

## Decisions

### One routing step, in the shared path

Routing happens in `assess()` in `execution/execute.ts`, the step `validateOperation`, `estimateOperation`, `prepareOperation` and `executeOperation` already share, and nowhere else.
The CLI, the MCP tools, the HTTP API and the job engine (at submit, dispatch, retry and fallback) all reach it through those functions, so they get the same decision and the same refusals without code of their own.

`decideRouting()` in `execution/routing.ts` is pure: it takes what the caller found for each candidate and applies only the routing rules (who was asked for, placement, the maximum cost, the selection rule).
The checks themselves are the ones the contract already had, run once per candidate with that provider in the params:

- the target against the descriptor and the catalog (`resolveTarget`: a listed provider, parameters it takes, a catalog model that is not retired);
- the catalog estimate (`estimateFor`);
- the policy (`evaluatePolicy`);
- what the machine and the workspace lack: the workspace key (`hasWorkspaceApiKey`, which says whether a key exists without resolving its value), the FFmpeg gate for local operations and the mock video provider, and an answer from a configured local endpoint.

Default order and tie-breaks come from the resolver (`defaultProviderOrder`), prices from `estimateFor` and the catalog, and money comparisons from `policy/money.ts`.
The routing module holds no provider list, no model id and no price.

### The request's routing member

A request may carry an optional `routing` object; the contract version stays `"1"` because the member is an addition.

| Member | Values | Meaning |
| --- | --- | --- |
| `policy` | `cheapest`, `preference` | How to choose among eligible candidates. |
| `prefer` | non-empty list of provider ids, no repeats | The order for `preference`; `prefer` without `policy` means `preference`. |
| `execution` | `local_only`, `cloud_only`, `prefer_local`, `prefer_cloud`, `any` | Where the request may run. |
| `maxCostUsd` | decimal string, at most 6 decimals | The most one run may cost. |

`parseRouting()` is the one parser.
An unknown member or value, `prefer` with `cheapest`, `preference` without `prefer`, a `prefer` entry the operation does not list, and a `maxCostUsd` that is a number, a negative or an exponent are each a `USAGE_ERROR` (HTTP 400), on every surface, before any candidate is checked.
The CLI builds the member from `--routing <json>` and the field flags `--routing-policy`, `--prefer`, `--execution` and `--max-cost-usd`, which override the same field of `--routing`, and passes the result through the same parser.

### The routing decision

Every request that passes the contract checks gets a decision, whether or not it had a routing member:

```json
{
  "version": "1",
  "operation": "image.generate",
  "requested": { "provider": null, "model": null },
  "policy": "cheapest",
  "placement": { "requested": "prefer_local", "policyLocalOnly": false, "effective": "prefer_local" },
  "maxCostUsd": "0.05",
  "candidates": [
    { "provider": "openai", "model": "...", "location": "remote", "estimate": { "status": "estimated", "usd": "...", "basis": "catalog", "source": "..." }, "eligible": false, "reason": { "code": "over_max_cost", "message": "..." } }
  ],
  "winner": { "provider": "...", "model": "...", "location": "remote" },
  "rule": "cheapest: the lowest catalog estimate among eligible candidates ...",
  "placementFallback": true,
  "fallback": [{ "attempt": 1, "from": "...", "to": "...", "kind": "rate-limit", "outcome": "taken", "estimateUsd": "..." }]
}
```

- `policy` is `explicit` when the request named a provider, `default` when it named none and stated no selection policy, else the stated policy.
- `candidates` are the providers the capability descriptor lists, in its order; a local media operation (`media.*`) has one candidate with `provider: null`, whose availability is the FFmpeg gate.
- A candidate routing leaves out before its checks matter (another provider was named or preferred, or it is the mock provider and was not named) is not checked and has `estimate: null`.
- `winner` is null when no candidate is eligible.
- `rule` says in words which rule chose the winner, or why there is none.
- `placementFallback` is present only under `prefer_local` and `prefer_cloud`, and true when the other side's candidate was used.
- `fallback` is present only on a durable job that met a retryable failure (see below).

The decision carries no timestamp and no id, so the same request, policy and availability give a deep-equal decision on every run and every surface.
It is returned as `routing` by validate and estimate, stored as `job.routing`, copied to the receipt as `receipt.routing`, and carried in `data.routing` of a routing refusal.
The receipt schema declares it as an optional member (`$defs/routingDecision`), under the receipt version policy of [ADR 0007](./0007-caller-context-runtime-identity-and-remote-profiles.md#receipt-schema-evolution-and-version-policy): receipts from before M7 have no `routing` and still validate.

### Reason codes

Each candidate gets exactly one reason, the first that applies in this order:

| Code | The candidate is out because |
| --- | --- |
| `not_requested` | the request named another provider, or the `preference` order does not list it |
| `named_only` | it is the built-in mock provider, which runs only when the request or its `prefer` list names it |
| `failed_attempt` | an earlier attempt of this job failed on it |
| `not_listed` | the operation does not list it (for example `local` with no endpoint configured) |
| `unsupported_parameter` | the request sets a parameter it does not take |
| `unknown_model` | the model asked for is not in the catalog for it |
| `retired_model` | the model asked for is retired |
| `placement` | the effective placement excludes its location |
| `unsupported_request` | its estimator refuses the request (a provider that meters its submissions) |
| `missing_key` | the workspace has no key for it |
| `backend_unavailable` | FFmpeg is missing, or its local endpoint does not answer |
| `policy` | the execution policy refuses it, with the policy's `rule` |
| `unknown_cost` | `maxCostUsd` is set and it has no catalog price |
| `over_max_cost` | its estimate is above `maxCostUsd` |
| `eligible` | none of the above |

Resolution codes come before placement because a candidate that cannot serve the request as asked is out whatever the placement; placement comes before the key and the policy because it is what the request itself said.
The candidate's own checks then run in the order the contract has always run them: the estimate (where a policy rule that does not depend on a price is still reported as `policy` before an estimator's refusal), then the key or the local backend, then the policy's verdict on the priced request.
The maximum cost is checked last, because it applies only to a candidate that could otherwise run.

### Selection rules and tie-breaks

- **Explicit.** The named provider is the only candidate considered; it runs when eligible.
- **No routing member.** The provider the request names, else the resolver's provider (`params.provider ?? resolveProvider("image")?.name ?? "gemini"` for image.generate, as before), whatever its eligibility, so a request without routing gets exactly the outcome and the refusal it got before M7; the decision only explains it.
- **Default with a routing member.** A routing member without a selection policy (for example only `execution`) picks the first eligible candidate in the resolver's order (the configured default provider first).
- **Cheapest.** The lowest catalog estimate among eligible candidates, compared as decimal money, never as floats.
  A candidate without a price ranks after every priced one, and runs only when it is the only one left.
  A tie goes to the capability descriptor's order.
- **Preference.** The first eligible provider in `prefer`; ties cannot occur.

The mock provider is never chosen unless named, so routing does not make it auto-selectable and `cheapest` (which refuses `prefer`) never picks it.

### Placement and the stricter-of rule

A candidate's location is its descriptor's: `remote` for a cloud provider, `local` for local operations, the mock provider and the local image endpoint.

- `local_only` makes every remote candidate ineligible (`placement`), and `cloud_only` every local one.
- `prefer_local` and `prefer_cloud` apply the selection policy to the preferred side's eligible candidates first, and to the other side only when the preferred side has none; the decision says which happened (`placementFallback` and the rule text).
- `any` applies the selection policy across both sides.

The policy's `localOnly` and the request's `execution` combine to the stricter of the two, reported as `placement.effective`:

- with `localOnly: true` in the policy, the effective placement is `local_only` whatever the request asks;
- a request for `cloud_only` under such a policy has the effective placement `none`, so no candidate is eligible.

A request cannot loosen a local-only policy, and a local-only request or policy never reaches a cloud provider: a refused request makes no provider request at all.

### An explicit choice is honored or refused, never replaced

A request that names a provider runs on that provider or is refused; routing never substitutes another one.

- When the named provider's own checks refuse it, the refusal is the one the request always got (for example the missing key error, `USAGE_ERROR` for a parameter or model, `POLICY_DENIED` with its `data.rule`), now with the decision in `data.routing`.
- When only the request's own routing constraints exclude it (`placement`, `over_max_cost`, `unknown_cost`), the refusal is `PROVIDER_NOT_ELIGIBLE` (HTTP 422), with the reason in `data.reason`.
- A named local endpoint that does not answer is refused naming the endpoint by its origin, and no cloud provider is tried.
- In a durable job, a retryable failure of a named provider fails the job as before; it does not fall back.

The alternative, treating a named provider as a strong preference, would let a caller's explicit choice turn into spend on a provider it did not ask for.

### Refusals

| Code | HTTP | When |
| --- | --- | --- |
| `NO_ELIGIBLE_PROVIDER` | 422 | A request with a routing member and no named provider has no eligible candidate. The message names every candidate's reason code and any local backend that is down. |
| `PROVIDER_NOT_ELIGIBLE` | 422 | The request named a provider that its own routing constraints exclude. |
| `ROUTING_CHANGED` | (job error) | A routed job's dispatch would run on another provider than the one it was accepted and reserved for, because keys, the policy or availability changed since; nothing is sent, and a retry decides and reserves again. |

Each is built with `routingError()` in `commands/output.ts`, exits with the general exit code, is not retryable as is, and carries the decision in `data.routing`.
A refused request creates no job, writes no file and makes no provider request.

### Routing on durable jobs

- The job's request keeps the routing member (`job.request.routing`); it is part of the idempotency hash only when present, so the hash of a request without one is unchanged.
- The job records the decision (`job.routing`) at submit and, for a routed job (a routing member and no named provider), the provider and model routing chose.
- Dispatch and retry decide again through `prepareOperation`; dispatch excludes the providers the job already fell back from, and a retry decides afresh with every candidate available again.
- A job submitted with a routing member gets a `routing_decided` event with the policy, the winner, the rule and each candidate's eligibility and reason code; a job without one keeps the events it had.
- The receipt carries the job's decision, including its fallback steps.

Store schema 6 adds the optional request member `routing`, the optional job fields `routing` and `error.data`, and the budget step `releaseAndReserve`.
The `from: 5` migration is the identity: a version 5 job was submitted without routing.

### Fallback inside durable jobs

A routed job whose attempt fails with a provider error of a fallback kind moves to the next eligible candidate.
Synchronous `vibe operation execute` does not fall back: it has no budget reservation to move and no job to record the step on.

**Which kinds fall back.**
The fallback kinds are computed, not listed: the kinds the provider error taxonomy marks retryable (`ProviderError.retryable`), minus the engine's `AMBIGUOUS_KINDS` (`timeout`, `network`, `provider`, `unconfirmed`).
Today that leaves `rate-limit` (and, for an attempt that ran on this machine, the ambiguous kinds too; see below).
A non-retryable kind (`auth`, `invalid-request`, `moderation` and the others) never falls back: another provider would not change the request.

**Why possibly billed kinds do not fall back.**
After a timeout, a dropped connection or a provider-side error, the provider may have accepted and run the request and may bill it.
Sending the same request to a second provider on the job's own would risk paying twice for one output.
Those kinds keep their M2 and M3 handling (the hold stays committed, or the job is left in `unknown_external_state` for reconcile), and the job records a refused fallback step with reason `outcome_unknown`.
For the same reason a failed attempt whose receipt reports a charge above zero does not fall back.
A failed attempt that ran on this machine (the local image endpoint, a mock provider) is the exception: it cannot have billed, so a `timeout`, `network` or `provider` failure there falls back like `rate-limit` does, for example from the local endpoint to the cloud under `prefer_local`.
The person can still retry the job, which decides again.

**How the move is made.**
The engine re-runs `prepareOperation` for the next attempt with the tried providers excluded (they become `failed_attempt` candidates), and makes one store commit along the `fallback` edge:

- from `running` or `submitting` to `queued`, or to `waiting_approval` when the policy holds the candidate for approval;
- the failed attempt's hold is released with no spend (a fallback kind cannot have been billed) and the candidate's estimate is reserved, checked against the limits as if the released hold were already gone (`releaseAndReserve`);
- the job's provider, model, estimate, policy decision and routing decision are replaced, and a step `{attempt, from, to, kind, outcome: "taken", estimateUsd}` is appended to `routing.fallback`.

The edge is gated (`fallback` in `GATED_REASONS`) and starts a new attempt, like a retry, so the attempt limit of the policy applies to it.

**The budget gate.**
When the candidate's estimate does not fit in the remaining budget (the global limit, or a workflow run's group limit), the store writes nothing: the job and its open hold stay as they were, and the job then fails with `BUDGET_EXCEEDED` naming the failed provider and kind, the candidate and its model, the candidate's estimate, the remaining amount and the limit.
The refused step (`reason: "budget"`, `estimateUsd`, `remainingUsd`) is recorded on the job and its receipt, and the candidate receives no request.

**The approval gate.**
A candidate the policy holds for approval (its estimate is above `approvalThresholdUsd`, or it has no price under `unknownCost: "approve"`) moves the job to `waiting_approval`, not to `queued`.
Nothing is sent to it until a person approves the job, with `vibe job approve` or over HTTP with the approval token; an agent over MCP still cannot approve.

**When no candidate is left**, the job fails with the provider's own error and a refused step with reason `no_candidate`.

### The local concurrency rule

The runtime's `concurrency` bounds how many jobs hold an active state; `localConcurrency` bounds how many of those may be local jobs.

- A job is local when the location its routing decision gives its provider is `local`, else when its operation has no provider or its provider is the mock, free or local one (`ranLocally` in the engine).
- The default is derived from the machine: `min(concurrency, max(1, floor(cpus / 2)), max(1, floor(totalMemoryGiB / 2)))` (`deriveLocalConcurrency`), because an FFmpeg encode uses several cores and a local model server a lot of memory.
- `vibe runtime start --local-concurrency <n>` sets it; a value that is not a positive integer or is above `--concurrency` is a usage error before anything starts.
- `schedule()` starts queued jobs oldest first as before, but skips a local job while the local limit is reached; a later remote job may still take a free slot, so local work does not hold back provider jobs that mostly wait.
- Excess local jobs wait in `queued`; nothing is dropped.

### Local resources

`detectLocalResources()` reports what the runtime's machine can run locally:

- `ffmpeg` and `ffprobe`: whether `-version` answers within five seconds, and the version it states;
- `cpuCount` (`availableParallelism`), `memory.totalBytes` and `memory.freeBytes`;
- `disk.freeBytes` on the file system that holds the state directory;
- `localEndpoints`: each configured endpoint with its kind, source, origin, validity, reachability and the problem of an invalid one;
- `localConcurrency`: the effective limit and whether it was `derived` or given as an `option`.

It writes nothing and never throws: a probe that fails is reported as unavailable, null or unreachable.
It is served at `GET /v1/runtime/capabilities` (bearer token), returned as `capabilities` by `vibe runtime status --json` (detected by the command itself with the derived limit when no runtime runs) and by the existing `runtime_status` MCP tool.
No MCP tool was added.
No token, key or endpoint credential appears in it.
GPU and acceleration backends are not detected: nothing cheap and reliable reports them across platforms, and no routing rule would read them.

### The local image adapter

M7 builds one local generation adapter: `createLocalImageGenerator()` in `packages/ai-providers/src/local-image/`, an `ImageGenerator` for a model server on this machine that speaks the OpenAI images API (`POST <endpoint>/v1/images/generations` with `response_format: "b64_json"`).
It makes `local_only` and `prefer_local` mean something for `image.generate`, and gives the local-only rule a real down-endpoint case.

- **Configuration.** `VIBEFRAME_LOCAL_IMAGE_ENDPOINT`, else `localEndpoints.image` in the user config (`config.yaml` under `$VIBEFRAME_CONFIG_HOME`, else `~/.vibeframe`).
  A project config is never read for it, because a project directory travels with a checkout and must not point the user's machine at an endpoint of its choosing.
- **Loopback only.** The URL must be `http` or `https` on `localhost`, a `127.0.0.0/8` address or `::1`.
  Anything else is reported as invalid, with a problem that never repeats the value, and is never used or contacted.
  "Local" is a placement promise: a request or policy that says local only must not send prompts or images off the machine, and an endpoint on another host would turn the local provider into an unmetered, unkeyed remote one that the placement rules cannot see.
- **Origin only.** Credentials, path, query and fragment of the configured URL are stripped before use and never reported; the listing, the decision, the receipt and the error name the endpoint by `scheme://host:port`.
- **Listing.** image.generate lists a `local` provider (location `local`, cost `free`, no catalog model, parameters `size` and the common ones) only while a valid endpoint is configured, so `vibe capability list` shows no local generation provider otherwise.
- **Reachability.** Asked only when a request is routed or run: one `node:http` request bounded by one second, where any HTTP answer is reachable; a down endpoint makes the candidate `backend_unavailable` and the refusal names its origin.
- **Running.** One attempt with a ten-minute timeout (a CPU-bound model is slow, and retrying a refused connection only delays saying so); failures are `ProviderError`s with a kind; it cannot edit (`maxEditImages` is 0).
  The receipt says provider `local`, model null and cost zero, and no take is recorded, as for the mock provider.
- **Kept apart from the catalog.** It is not in `IMAGE_GENERATOR_PROVIDERS`, not declared with `defineProvider`, not in the model catalog or `MODELS.md`, and not reachable from `vibe generate image`, so the provider counts and the legacy commands are unchanged.

It passes the shared image contract suite (`packages/ai-providers/src/image/image-contract.test.ts`, which now runs its common cases for the catalog providers and `local`), and the CLI tests exercise it against a simulated endpoint, up and down.
Exactly one adapter was built; other local backends (video, speech, other server APIs) were not.

### What is not ranked

Routing ranks by the stated policy over facts VibeFrame already has: availability, placement, the policy, and catalog list prices.
It does not rank by quality, latency or execution history, and no rule or message claims that the chosen provider is better.
There is no provider health scoring, rate-limit tracking or circuit breaker: a provider that failed a moment ago is as eligible for the next request as before, and only the job that failed on it skips it.
Learned or adaptive routing is left for a later milestone, where it can be measured against this deterministic baseline.

## What is not built

- Quality-, latency- or history-based routing, and any use of past executions to choose a provider.
- Provider health scoring, rate-limit tracking and circuit breakers.
- GPU or acceleration-backend detection, GPU scheduling, and a new inference engine.
- More than one local generation adapter, and local adapters for operations other than image.generate.
- Routing in the legacy `vibe generate` and `vibe build` paths, which keep their provider flags.
- Fallback for synchronous `vibe operation execute`, and fallback on kinds that may have been billed.
- Routing for operations beyond those the contract lists, and outcome or quality checks that drive a retry.
- Verification against a live provider or a real local model server.

## Consequences

Positive:

- A caller can state constraints instead of a provider and get the same, explained decision from the CLI, MCP, HTTP, a job and its receipt.
- A request that names its provider, or has no routing member, runs exactly where it did before; the decision only adds an explanation.
- Local-only requests and policies cannot reach a cloud provider, and a down local backend is named instead of silently replaced.
- A rate-limited routed job can finish on another provider without spending past the budget or skipping an approval.
- A small machine is not saturated by local work, and the runtime reports what it can run.

Negative:

- Every candidate is checked on every routed request, so validate and estimate do a little more work, including one bounded probe of a configured local endpoint.
- Cheapest means cheapest by catalog list price; a provider that is cheaper in practice, or better, is not preferred.
- Only `rate-limit` falls back today; a job that times out stays where M2 and M3 left it until a person retries it.
- A routed job accepted for one provider fails with `ROUTING_CHANGED` if availability changes before it runs, rather than moving silently; the caller retries it.
- Everything here is verified with the fake provider network, deterministic mock providers, a simulated local endpoint and local FFmpeg; no live provider or real local model server was used.

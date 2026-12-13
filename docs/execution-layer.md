---
type: Guide
title: "The Execution Layer"
description: "A keyless tour of the experimental execution layer: the contract, durable jobs, policies and budgets, workflows, the HTTP API, routing and outcome contracts."
tags: [execution, experimental, jobs, workflows]
---

# The Execution Layer (experimental)

Underneath the video CLI, VibeFrame is growing an execution layer: one contract for media operations, durable jobs on a local runtime, policies and budgets, declarative workflows, an HTTP API with an SDK, routing, and outcome contracts that check the artifact instead of trusting the provider call.

Everything on this page is built in this repository and covered by tests, but it is verified only on the keyless `mock` providers, the fake provider network the tests use (`packages/cli/src/testing/fake-provider-network.ts`, which answers like a provider without contacting one), and local integration on one machine (real FFmpeg and ffprobe, the built CLI as its own process, loopback sockets).
Its core path ran once against a live provider, on Grok for $0.13 ([the live acceptance run](development/implementation-status.md#live-acceptance-run-2026-12-14)); no other provider and no real application integration were used, and a runtime on a second machine was checked once by hand, on the mock provider only.
Treat it as a preview: the shapes are versioned (contract, workflow and API version `"1"`, changed only by additions), but nothing here is production-ready.
Which test backs each claim, and with which kind of verification, is recorded in [the implementation status](development/implementation-status.md).

Every example below runs without a key on the `mock` provider.

## The execution contract

One way to discover and run a media operation from any surface: capability descriptors, strictly validated requests, and a versioned receipt with the input and output files by sha256, timing, cost and validation results.
Six operations are behind it: `image.generate`, `video.generate`, `media.resize`, `media.thumbnail`, `media.inspect` and `media.transcode`.

```bash
vibe capability list --json
vibe operation validate image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
vibe operation estimate image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
```

Verified on the mock providers, the real image and video adapters against the fake provider network with placeholder keys, and local FFmpeg only.
The JSON Schemas are in [packages/cli/schemas/execution](../packages/cli/schemas/execution).

## Durable jobs and the local runtime

A job outlives the process that submitted it.
`vibe runtime start` runs one runtime per state directory, with bounded concurrency, a journal of every job, and a content-addressed artifact store; after a crash it resumes or reconciles what was in flight, and a submit whose result is unknown is never sent again automatically.

```bash
vibe runtime start --state-dir ./vibe-state            # in its own terminal
vibe job submit image.generate --state-dir ./vibe-state \
  --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat-job.png"}' --wait --json
vibe job list --state-dir ./vibe-state --json
vibe job inspect <job id> --state-dir ./vibe-state --json
vibe job events <job id> --state-dir ./vibe-state --json
```

`vibe job cancel`, `vibe job retry`, `vibe job approve` and `vibe job reject` act on one job, and `vibe runtime status` reports the runtime and the machine's local resources.
Verified on the mock providers, the fake provider network and local processes (a runtime killed and restarted on one machine) only.

## Policies and budgets

A policy per runtime state directory says which operations, providers and models may run, which requests wait for approval, and what the shared spend limit is.
Every paid job reserves its estimate in the job store's ledger before it is sent and settles when it ends, with money kept as decimal strings.

```bash
vibe policy set --state-dir ./vibe-state --max-spend 10.00 --approval-threshold 1.00
vibe policy show --state-dir ./vibe-state --json
vibe budget show --state-dir ./vibe-state --json
```

Approval is a person's decision: `vibe job approve` at the CLI, or the HTTP approve route with a separate approval token, and never an MCP tool.
The policy gates the execution layer only; `vibe generate`, `vibe build`, `vibe run` pipelines and the other commands under Available today keep their own `--max-cost` ceilings.
Verified on the mock providers and the fake provider network only.

## Workflows

A workflow is a YAML file of steps that each run one operation as a durable job, with references between steps, retries, approval steps, a budget, parallelism and resume.

```bash
vibe workflow validate docs/examples/workflows/mock-image-to-video.yaml
vibe workflow plan docs/examples/workflows/mock-image-to-video.yaml
vibe workflow estimate docs/examples/workflows/mock-image-to-video.yaml
vibe run docs/examples/workflows/mock-image-to-video.yaml --json   # needs vibe runtime start
vibe workflow inspect <run id>
```

Verified on the mock providers, the fake provider network and local FFmpeg only.
The format and its commands are in [docs/workflows.md](workflows.md).

## The HTTP API and the SDK

The runtime serves a versioned HTTP API under `/v1` (capabilities, validate and estimate, jobs, Server-Sent Events, artifacts, receipts and workflows) next to the CLI and the MCP tools, with the same error codes.
It binds `127.0.0.1` by default and needs a bearer token on every route.

```bash
vibe runtime start --state-dir ./vibe-state --api-port 8787 --api-allow-root ./media --json
vibe job list --runtime-url http://127.0.0.1:8787 --runtime-token "$(cat ./vibe-state/api-token)" --json
```

`@vibeframe/sdk` ([packages/sdk](../packages/sdk)) is a typed client for it, used from this workspace and not published to npm.
The OpenAPI document is [packages/cli/schemas/api/openapi.json](../packages/cli/schemas/api/openapi.json), regenerated with `pnpm gen:openapi`.
Jobs carry an opaque caller context and correlation id, and named runtime profiles let `vibe job` reach a runtime on another host.
[examples/eikonexus-integration](../examples/eikonexus-integration) is an example client that uses the API the way a creative application would; the real Eikonexus application has not been integrated.
Verified on the mock providers, the fake provider network and loopback sockets, and once by hand against a runtime on a second machine over a private network (Tailscale), on the mock provider only; no live provider was used.
The guide is [docs/execution-api.md](execution-api.md), and the integration contract is [docs/integrations/eikonexus.md](integrations/eikonexus.md).

## Routing

A request that names no provider can be routed by constraints: the cheapest eligible provider or an order of preference, where it may run (`local_only`, `cloud_only`, `prefer_local`, `prefer_cloud`, `any`), and a cost limit per run.
The decision, with every candidate and why it was or was not eligible, is returned before anything runs and recorded on the job and its receipt, and a durable job may fall back to the next candidate on a retryable provider error.

```bash
vibe operation validate image.generate --prefer mock --execution prefer_local --max-cost-usd 0.05 \
  --params '{"prompt":"a paper boat","width":640,"height":360,"output":"boat-routed.png"}' --json
vibe job submit image.generate --state-dir ./vibe-state --prefer mock \
  --params '{"prompt":"a paper boat","width":640,"height":360,"output":"boat-routed.png"}' --wait --json
```

Verified with the real adapters on the fake provider network with placeholder keys, and a local image endpoint against a simulated server on loopback only; no real local model server was used.

## Outcome contracts

A request, or a workflow step, may carry an `outcome` contract: what the artifact must be (format, resolution, aspect ratio, a duration range, audio present or absent, how many artifacts), how many attempts a durable job may make, and the most they may cost together.
After an attempt, ffprobe and the existing inspection code produce four separate verdicts (execution, integrity, technical validity, requirement compliance), and the receipt records the expected and the measured value of each check.
A run whose provider call succeeded but whose artifact misses the contract ends `partial`, and a corrupt file ends `failed`.

```bash
vibe operation execute video.generate --params '{"provider":"mock","prompt":"a paper boat drifts","image":"boat.png","duration":2,"output":"clip.mp4"}' \
  --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":4,"max":6}}}' --json   # partial, exits non-zero
vibe job submit video.generate --state-dir ./vibe-state --params '{"provider":"mock","prompt":"a paper boat drifts","image":"boat.png","duration":2,"output":"clip2.mp4"}' \
  --outcome '{"requirements":{"durationSeconds":{"min":1.5,"max":2.5}},"attempts":{"max":2},"maxSpendUsd":"0.05"}' --wait --json
vibe workflow validate docs/examples/workflows/outcome-image-to-video.yaml
```

In a durable job, a bounded loop may submit the same request again, never rewritten, only within the attempt limit, the contract's spend limit, the shared budget and the approval policy, and only for retryable failures; it stops early when attempts stop improving and records why it stopped.
Semantic evaluation is off by default; the only built-in evaluator is a deterministic `mock` one whose result is marked probabilistic.
Verified on the mock providers, the fake provider network and local FFmpeg only.

## The operational benchmark

`pnpm bench:ops` measures CLI startup, job submission latency, hashing throughput and runtime restart recovery on your machine, against the built CLI and the mock providers, and prints JSON with the hardware, the versions and the commit.
It makes no network or paid call, writes only to a temporary directory, and is not part of `pnpm test`.
No benchmark result is published in this repository; run it yourself after `pnpm build`.

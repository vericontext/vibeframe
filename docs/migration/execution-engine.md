---
type: Reference
title: "Migrating To The Execution Layer"
description: "What the experimental execution layer (operations, durable jobs, policies, workflows, the HTTP API, routing and outcome contracts) means for existing VibeFrame CLI users: what stays the same, how existing commands map to operations and jobs, and how to try it without a key."
tags: [migration, execution-contract, jobs, workflows, outcome]
---

# Migrating To The Execution Layer

This guide is for people who already use the VibeFrame CLI (`vibe build`, `vibe generate`, `vibe take`, `vibe run` pipelines).
It explains what the new execution layer is, what it changes for you, and how to try it.

The short answer: nothing changes unless you opt in.
Every command, flag, JSON envelope and MCP tool you use keeps working as before, and the layer adds new commands beside them.

## Status

The execution layer is experimental.
It is built in this repository and covered by tests, but it is verified only on the keyless `mock` providers, a fake provider network that answers like a provider without contacting one, and local integration on one machine (FFmpeg, ffprobe, the built CLI, loopback sockets).
It has run once against a live provider (Grok, [the live acceptance run](../development/implementation-status.md#live-acceptance-run-2026-12-14)), never on a real remote host with a paid job, and it is not production-ready.
A released package may not include all of it yet; build from a checkout to try it (`pnpm install && pnpm build`).
What was verified, and by which test, is in [the implementation status](../development/implementation-status.md).

## What stays the same

- **Commands.**
  Every command path `vibe schema --list` printed before the execution layer is still listed, and a committed test asserts it (`packages/cli/src/commands/cli-compat.test.ts`).
- **Cost ceilings.**
  `vibe build --max-cost`, `build.maxCostUsd` in `vibe.config.json`, and the pipeline budget of `vibe run` work as before.
  The new policy and shared budget do not gate the existing commands; they apply to the new ones only.
- **The take record.**
  Every paid generation still writes a take, whichever command ran it ([docs/take-graph.md](../take-graph.md)).
  A receipt from the new layer links to its take by id; it never becomes a second spend record, so `vibe take log` still totals all your spend.
- **Async video jobs.**
  `vibe status job` keeps reading the project-local job records `vibe generate video` and `vibe build` write; it does not read the runtime's job journal.
- **Legacy pipelines.**
  YAML files whose steps name an `action:` keep running through `vibe run`, with their own budget, `--resume` checkpoint and output directory.

## What is new

| Concept | What it gives you | Commands |
| --- | --- | --- |
| Operations | One validated, priced way to run a media operation, with a versioned receipt (files by sha256, timing, cost, validation). | `vibe capability list`, `vibe operation validate`, `vibe operation estimate`, `vibe operation execute` |
| Durable jobs | Work that outlives your terminal, on a local runtime that survives a crash without sending a submit twice. | `vibe runtime start`, `vibe job submit`, `vibe job inspect`, `vibe job list`, `vibe job events`, `vibe job cancel`, `vibe job retry` |
| Policies and budgets | Which operations, providers and models may run, what needs approval, and a shared spend limit reserved before each paid job. | `vibe policy set`, `vibe policy show`, `vibe budget show`, `vibe job approve`, `vibe job reject` |
| Workflows | YAML steps that each run an operation as a durable job, with a budget, approval steps and resume. | `vibe workflow validate`, `vibe workflow plan`, `vibe workflow estimate`, `vibe run <file>`, `vibe workflow inspect` |
| HTTP API and SDK | The same jobs and receipts for an application, over a token-authenticated API. | `vibe runtime start --api-port <port>`, `packages/sdk` |
| Routing | A provider chosen by cost, preference and placement when a request names none. | `--routing-policy`, `--prefer`, `--execution`, `--max-cost-usd` on `vibe operation` and `vibe job submit` |
| Outcome contracts | Checks of the artifact itself (format, resolution, aspect ratio, duration, audio, artifact count), a `partial` status when the call succeeded but the artifact misses the contract, and a bounded retry loop in durable jobs. | `--outcome <json>` on `vibe operation` and `vibe job submit`, `outcome:` on a workflow step |

## From a one-off command to an operation

The one-off commands keep their flags.
The operation equivalent takes one JSON object of parameters, checked strictly against the operation's schema (`vibe capability list --json` prints it), and returns a receipt.

| You run today | The operation equivalent |
| --- | --- |
| `vibe generate image "a paper boat" -p openai -o boat.png` | `vibe operation execute image.generate --params '{"provider":"openai","prompt":"a paper boat","output":"boat.png"}'` |
| `vibe generate video "it drifts" -p seedance -i boat.png -o boat.mp4` | `vibe operation execute video.generate --params '{"provider":"seedance","prompt":"it drifts","image":"boat.png","output":"boat.mp4"}'` |
| the same with `--no-wait`, then `vibe status job <id>` | `vibe job submit video.generate --params '<the same json>'`, then `vibe job inspect <id>` with `vibe runtime start` running |
| `--dry-run` to see the price | `vibe operation estimate <operation> --params '<json>'` |

Both paths record the take of a paid generation the same way.
Only `image.generate`, `video.generate` and the local `media.resize`, `media.thumbnail`, `media.inspect` and `media.transcode` are operations so far; narration, music, edits, remixes and the project build have no operation yet and stay on their commands.

## From a legacy pipeline to a workflow

A legacy step moves to a workflow step only when an operation does its work, which today is true of `generate-image` and `generate-video`.
The conversion table (step syntax, references, budget, resume) is in [the migration plan](../development/migration-plan.md#from-legacy-action-pipelines-to-operation-workflows), and the workflow format is in [docs/workflows.md](../workflows.md).
A pipeline that uses any other action stays a legacy pipeline, and keeps working.

## From `--max-cost` to policies and outcome contracts

`--max-cost` on `vibe build` is a ceiling for one build.
The execution layer splits that into three places, each optional:

- `--max-cost-usd` on a routed request: the most one run may cost, so a provider priced above it is not eligible.
- `vibe policy set --max-spend <usd> --approval-threshold <usd>`: a spend limit shared by every job of a runtime state directory, and the estimate above which a job waits for your approval.
- `maxSpendUsd` in an outcome contract: the most all attempts of one execution may cost together.

Money is written as decimal strings such as `"0.05"`, never as floats.

## Try it without a key

Every command below uses the `mock` providers, needs no key and bills nothing; the video and transcode steps need FFmpeg.
Run them from an empty directory:

```sh
vibe capability list
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json

# A 2-second mock clip against a contract that asks for 4 to 6 seconds: the receipt is partial and the command exits non-zero.
vibe operation execute video.generate --params '{"provider":"mock","prompt":"a paper boat drifts","image":"boat.png","duration":2,"output":"clip.mp4"}' \
  --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":4,"max":6}}}' --json

# Durable jobs and workflows need the runtime, in a second terminal.
vibe runtime start --state-dir ./vibe-state
vibe job submit image.generate --state-dir ./vibe-state \
  --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat-job.png"}' --wait --json
vibe workflow validate <repo>/docs/examples/workflows/outcome-image-to-video.yaml
vibe run <repo>/docs/examples/workflows/outcome-image-to-video.yaml --state-dir ./vibe-state --json
```

`<repo>` is where you cloned VibeFrame.
The HTTP API, the SDK and runtime profiles are walked through in [docs/execution-api.md](../execution-api.md).

## Where to read more

- [README.md](../../README.md): what is available today, what is experimental and what is planned.
- [ARCHITECTURE.md](../architecture.md): which package and directory owns what.
- [docs/workflows.md](../workflows.md) and [docs/execution-api.md](../execution-api.md): the workflow format and the HTTP API.
- [SECURITY.md](../../SECURITY.md): the runtime's tokens, bind safety, path and URL rules, and what is not protected.

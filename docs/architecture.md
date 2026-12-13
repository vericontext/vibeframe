---
type: Reference
title: "VibeFrame Architecture"
description: "How the repository is laid out: packages, the execution layer, generated files and their generators."
tags: [architecture]
---

# VibeFrame Architecture

This page maps the repository: which package and directory owns what, how a request flows through the execution layer, and which files are generated.
Why the pieces are shaped this way is in the decision records under [docs/adr](adr), and how the existing executors move behind the execution contract is in [the migration plan](development/migration-plan.md).
What is built and how each part was verified is in [the implementation status](development/implementation-status.md).

The execution layer described here (the contract, jobs, policies, workflows, the HTTP API, routing and outcome contracts) is experimental: it is verified on mock providers, a fake provider network and local integration only.
The video CLI around it is the released part.

## Workspace

A pnpm 9 workspace driven by Turborepo, in TypeScript (strict, ESM), on Node.js 20 or later.
The workspace packages are the directories under `packages/` and `apps/` (see `pnpm-workspace.yaml`).

| Directory | Package | Published | What it owns |
| --- | --- | --- | --- |
| `packages/cli` | `@vibeframe/cli` | yes (binary `vibe`) | The CLI, the tool manifest that defines every MCP tool, the execution contract, the job store and the runtime, policies, workflows, the HTTP API, and their JSON Schemas. |
| `packages/ai-providers` | `@vibeframe/ai-providers` | no (bundled into the CLI) | Provider integrations, the per-kind generator contracts, the model catalog, the API key registry and the fake provider network for tests. |
| `packages/mcp-server` | `@vibeframe/mcp-server` | yes (binary `vibeframe-mcp`) | The MCP server over stdio and the Claude Desktop extension; it serves the CLI's tool manifest and defines no tools of its own. |
| `packages/sdk` | `@vibeframe/sdk` | no (used from the workspace) | A typed client with no dependencies for the runtime's HTTP API, with an example. |
| `apps/web` | `@vibeframe/web` | no (deployed site) | The Next.js site at vibeframe.ai. |

A checkout may also hold `packages/core` or `packages/ui` with only `dist/` or `node_modules/` left from older versions.
They are not tracked and are not workspace packages.

Outside the workspace:

| Directory | What it holds |
| --- | --- |
| `docs/` | User and design documentation; `docs/docs.json` is the navigation of the docs site. `docs/README.md` is the map of the docs and `docs/index.md` their generated OKF listing; `docs/adr/` holds the decision records, `docs/development/` the records of building the execution layer, `docs/examples/` runnable examples (including keyless workflows), `docs/migration/` guidance for existing users. |
| `examples/eikonexus-integration/` | A stand-alone example client of the HTTP API, written the way a creative application would use it. It is not the Eikonexus application. |
| `scripts/` | Repository tooling: generators, consistency checks, the pre-push gate, the release status, scaffolds and `bench-ops.mts` (`pnpm bench:ops`). |
| `tests/` | Smoke scripts outside the vitest suites. |
| `.agents/` | Canonical cross-host agent skills and provider references; `pnpm agent-sync` generates the per-host copies. |

## `packages/cli/src`

| Directory | Owns |
| --- | --- |
| `index.ts` | Builds the Commander program and registers every command group. |
| `commands/` | One module per command or group (`generate`, `edit`, `build`, `take`, `operation`, `job`, `workflow`, `runtime`, `policy`, `budget`, `schema` and the rest); `commands/output.ts` holds the envelopes and `exitWithError()`, and `commands/_shared/` holds helpers they share, such as `media-detect.ts` (ffprobe), `review-report.ts` and the option parsers for routing and outcome contracts. |
| `execution/` | The execution contract: capability descriptors, request checks (`execute.ts`), estimates, the mock image and video providers, local FFmpeg operations, artifacts and technical validation, routing (`routing.ts`), outcome contracts (`outcome.ts`), their validation (`outcome-validate.ts`) and the semantic evaluator interface (`semantic.ts`). |
| `jobs/` | The job store: an append-only journal with migrations, the state machine (`states.ts`), the budget ledger, the content-addressed artifact store, workflow run records and the state directory lock. |
| `runtime/` | The local runtime process: the job engine (`engine.ts`, including retries, fallback and the bounded outcome loop), the loopback transport and its client, executors shared by the CLI and MCP, and local resource detection. |
| `policy/` | The execution policy, cost accounting, and decimal-string money (`money.ts`). |
| `workflow/` | Declarative workflows: loading, validation, planning, estimates, the orchestrator that runs each step as a job, and workflow receipts. |
| `api/` | The HTTP API under `/v1`: the server, the route table, auth, Server-Sent Events, SSRF and path checks, the OpenAPI generator, and the CLI's HTTP client for `--runtime-url`. |
| `takes/` | The take graph: the record of every paid generation, its ledger, promotion, continuation, the contact sheet and pruning. |
| `pipeline/` | The legacy `action:` YAML pipelines run by `vibe run`. |
| `tools/` | The tool manifest (`tools/manifest/`, one file per group, each entry made with `defineTool`), the MCP adapter, and the zod to JSON Schema converter. |
| `config/` | User and project configuration and named runtime profiles. |
| `utils/` | Process execution without a shell (`exec-safe.ts`), path confinement, redaction, the provider resolver, API key helpers and other small utilities. |
| `testing/` | Test doubles: the fake provider network, the simulated video provider, an API runtime fixture, a workflow harness and a counted semantic evaluator. |

`packages/cli/schemas/` holds the committed JSON Schemas: `execution/` (capability, request, receipt), `workflow/` (workflow file, workflow receipt) and `api/openapi.json`.

## `packages/ai-providers/src`

| Directory | Owns |
| --- | --- |
| `catalog/` | The model catalog: model ids, aliases, defaults, lifecycle dates and list prices, read through `findModel()` and `defaultModel()`. |
| `image/`, `video/`, `speech/`, `transcription/`, `text/` | The per-kind generator contracts and registries (`createImageGenerator`, `createVideoGenerator` and the others). |
| `shared/` | `providerRequest`, the one HTTP path for providers, and `ProviderError` with its `kind`, the only failure taxonomy. |
| `usage/` | Metering and pricing of what a call used. |
| `interface/` | The older `AIProvider` interface still used by some providers. |
| `testing/` | The fake provider network the contract tests run against. |
| One directory per provider (`openai`, `gemini`, `grok`, `fal`, `runway`, `kling`, `elevenlabs`, `kokoro`, `whisper`, `replicate`, `claude`, `local-image` and the others) | Each integration and its `defineProvider` registration; `api-keys.ts` is the key registry. |

## How a request flows

```text
 CLI command      MCP tool        HTTP route        SDK
 (commands/)   (tools/manifest)   (api/routes.ts)   (packages/sdk)
      \              |                 |               /
       \             |                 |   (HTTP)    /
        +------------+--------+--------+------------+
                              |
                execution/execute.ts  checkRequest
                (schema, routing, outcome, policy, estimate)
                              |
          +-------------------+--------------------+
          | synchronous                            | durable
          | vibe operation execute                 | vibe job submit, workflows, HTTP jobs
          v                                        v
   handler runs once                   runtime/engine.ts (one process per state directory)
                                       reserve in the jobs/ ledger, approval, submit,
                                       collect, settle, retry, fallback, outcome loop
          \                                        /
           +--------------------+-----------------+
                                |
            provider generators (ai-providers) or local FFmpeg
                                |
              artifacts by sha256, take for paid work,
              outcome-validate.ts verdicts, receipt
```

- Every surface reaches the same request check, so a refusal has the same code and data on the CLI, MCP and HTTP.
- A paid generation writes its take through the existing executors; the receipt links to the take and never becomes a second spend record.
- The job store's ledger is the only budget ledger: a job reserves its estimate before it is sent and settles when it ends.
- An outcome contract is checked after each attempt with ffprobe and the existing inspection helpers; only a durable job may make more attempts, within the contract's limits, the shared budget and the approval policy.

## Generated and checked files

| File | Generated by | Checked by |
| --- | --- | --- |
| `docs/cli-reference.md` | `pnpm gen:reference` | `pnpm gen:reference:check` |
| `packages/cli/schemas/api/openapi.json` | `pnpm gen:openapi` | `pnpm gen:openapi:check` |
| `docs/models.md` (in part) | `pnpm gen:models` | `pnpm gen:models:check` |
| `.claude/skills/*`, the MCP blocks in `.codex/config.toml` and `.cursor/mcp.json` | `pnpm agent-sync` | `pnpm agent-sync:check` |
| `CHANGELOG.md` | `git-cliff` at release time | never edited by hand |

`bash scripts/sync-counts.sh --check` keeps counts and provider lists in the documents and the site consistent with the code, and `pnpm providers:check` keeps the provider references consistent with the catalog.

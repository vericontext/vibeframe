---
type: Reference
title: "Current State Of The Repository"
description: "An audit of the VibeFrame monorepo at commit bf7ec34: stack, layout, the build, lint and test baseline, the command and tool surface, and a classification of every major component."
tags: [architecture, audit, baseline]
---

# Current State Of The Repository

This audit describes the repository as it is at commit `bf7ec34` on `main` (`chore: trim duplicated and stale agent rules (#457)`), version `0.117.2`.
Every fact below comes from the repository itself or from a command run against it on 2026-12-12.
Nothing here describes the execution contract as built: that contract is the M1 slice planned in [the migration plan](../architecture/migration-plan.md).

## Stack

| Concern | What the repository uses | Where it is declared |
| --- | --- | --- |
| Language | TypeScript in strict mode, ESM, imports with `.js` suffixes | `tsconfig.json`, `AGENTS.md` |
| Runtime | Node.js `>=20`; `.nvmrc` pins 22; CI tests on Node 20, 22 and 24 | `package.json` `engines`, `packages/cli/package.json`, `packages/mcp-server/package.json`, `.nvmrc`, `.github/workflows/ci.yml` |
| Package manager and tasks | pnpm 9.15.4 workspaces, Turborepo 2 | `package.json` `packageManager`, `pnpm-workspace.yaml`, `turbo.json` |
| CLI framework | Commander 12 | `packages/cli/package.json` |
| Schemas | zod 3 for tool parameters, converted to JSON Schema by a local converter | `packages/cli/src/tools/define-tool.ts`, `packages/cli/src/tools/zod-to-json-schema.ts` |
| Bundling | esbuild bundles the CLI into one `dist/index.js` and the MCP server into its own bundle | `packages/cli/build.js`, `packages/mcp-server/build.js` |
| Tests | vitest 1 | `packages/*/package.json` |
| Media processing | FFmpeg and ffprobe as external processes, called through `execFile` without a shell | `packages/cli/src/utils/exec-safe.ts` |
| Scene rendering | `@hyperframes/producer` (Chrome-based) | `packages/cli/package.json` |
| Native dependencies | `kokoro-js`, `onnxruntime-node`, `sharp`, kept external to the CLI bundle | `packages/cli/build.js` |
| Public site | Next.js 14, React 18, Tailwind | `apps/web/package.json` |
| Distribution | npm, `@vibeframe/cli` and `@vibeframe/mcp-server`, published by a manual workflow with npm Trusted Publishing | `.github/workflows/publish.yml` |

There is no Rust code in the repository: no `Cargo.toml` exists outside `node_modules`, and no workflow under `.github/workflows/` installs a Rust toolchain.

## Layout

| Path | Package | Published | Role |
| --- | --- | --- | --- |
| `packages/cli` | `@vibeframe/cli` | yes, binary `vibe` | Commands, executors, takes, tool manifest, YAML pipeline |
| `packages/ai-providers` | `@vibeframe/ai-providers` | no (`private: true`), inlined into the CLI bundle | Provider classes, per-kind contracts and registries, model catalog, usage metering, fake provider network |
| `packages/mcp-server` | `@vibeframe/mcp-server` | yes, binary `vibeframe-mcp` | MCP server that bundles the CLI's tool manifest |
| `apps/web` | `@vibeframe/web` | no | Public site |
| `scripts` | none | no | Generators, drift checks, release state, scaffolding |
| `.agents` | none | no | Canonical agent skills and provider references |

The CLI package holds `packages/cli/src/index.ts` (448 lines, Commander registration), 41 non-test command modules in `packages/cli/src/commands`, and 64 non-test helper modules in `packages/cli/src/commands/_shared`.

## How a command runs today

A Commander action in `packages/cli/src/commands` parses flags and calls an exported `execute*` function.
There are 58 exported `execute*` functions in non-test files under `packages/cli/src`.
The executor opens a provider through a registry factory such as `createImageGenerator` (`packages/ai-providers/src/image/registry.ts`) or `createVideoGenerator` (`packages/ai-providers/src/video/registry.ts`), or runs FFmpeg through `execSafe`.
A paid generation runs inside `withTake` (`packages/cli/src/takes/record.ts`), which writes one take file and appends one line to the global ledger.
The command prints the result through `outputSuccess` or `exitWithError` (`packages/cli/src/commands/output.ts`).

The same executor is reached from four places.
For example, `executeImageGenerate` (`packages/cli/src/commands/ai-image.ts`) is called by `vibe generate image` (`packages/cli/src/commands/generate/image.ts`), by `vibe generate thumbnail` (`packages/cli/src/commands/generate/thumbnail.ts`), by the MCP tool `generate_image` (`packages/cli/src/tools/manifest/generate.ts`), and by the `generate-image` step of `vibe run` (`packages/cli/src/pipeline/executor.ts`).

## Baseline

These are the commands run against `bf7ec34`, with their exit codes.

| Command | Exit code | Evidence |
| --- | --- | --- |
| `pnpm install --frozen-lockfile --prefer-offline` | 0 | Run in a fresh worktree at `bf7ec34` |
| `pnpm build` | 0 | 4 of 4 Turborepo tasks succeeded, replayed from the local Turborepo cache |
| `pnpm lint` | 0 | 6 of 6 tasks succeeded; `apps/web` reports no ESLint warnings or errors |
| `pnpm test` | 0 | Measured by the areteloop baseline run on the run branch at `bf7ec34`, not re-run for this audit; totals below come from the Turborepo task logs that run left |
| `pnpm typecheck` | 0 | `tsc --noEmit` in every workspace package |
| `pnpm gen:reference:check` | 0 | `docs/cli-reference.md` matches the CLI |
| `pnpm gen:models:check` | 0 | `MODELS.md` matches the catalog |
| `pnpm agent-sync:check` | 0 | Generated host configs match their canonical sources |
| `bash scripts/sync-counts.sh --check` | 0 | Prints `All SSOT counts and provider enumeration in sync.` |
| `pnpm providers:check --offline` | 0 | Provider references are well-formed |
| `node packages/cli/dist/index.js schema --list` | 0 | Prints 81 command paths |
| `npx tsx scripts/print-counts.mts` | 0 | Prints `{"mcp":68}` |
| `node packages/cli/dist/index.js generate video-status x --json` | 2 | `USAGE_ERROR`, `unknown command 'video-status'` (used as evidence in the classification below) |

Test totals from the `pnpm test` baseline:

| Package | Test files | Tests |
| --- | --- | --- |
| `@vibeframe/cli` | 141 passed | 1439 passed, 1 skipped |
| `@vibeframe/ai-providers` | 34 passed | 388 passed (replayed from the Turborepo cache) |
| `@vibeframe/mcp-server` | 6 passed | 67 passed |

`pnpm test` skips the Chrome and CLI-spawning integration tests unless `VIBE_TEST_INTEGRATION=1` is set; CI sets it, and this baseline did not.
`apps/web` has no test script.

## Command and tool surface

`vibe schema --list` prints 81 command paths at `bf7ec34`.
By group: `generate` 9, `edit` 14, `inspect` 3, `audio` 6, `remix` 3, `storyboard` 7, `status` 2, `take` 8, `host` 3, `scene` 7, `detect` 3, `media` 2, and one each for `setup`, `init`, `design`, `plan`, `build`, `render`, `preview`, `assemble`, `doctor`, `demo`, `run`, `context`, `guide` and `completion`.
By product surface (`packages/cli/src/commands/_shared/product-surface.ts`): 38 `public`, 33 `advanced`, 8 `agent`, 2 `internal`.
By cost tier (`packages/cli/src/commands/_shared/cost-tier.ts`): 47 `free`, 19 `low`, 9 `high`, 6 `very-high`.

The tool manifest (`packages/cli/src/tools/manifest`) defines 68 MCP tools in 13 tool groups, aggregated in `packages/cli/src/tools/manifest/index.ts`.
`packages/mcp-server/src/tools/cli-sync.test.ts` keeps the CLI and the manifest in step, and `scripts/sync-counts.sh` checks the published counts.

The JSON envelopes of existing commands are pinned by `packages/cli/src/commands/envelope-snapshots.test.ts` and `packages/cli/src/commands/error-envelopes.test.ts`, with snapshots in `packages/cli/src/commands/__snapshots__`.

## Classification

The categories mean:

- **KEEP**: stays as it is; new work builds on it.
- **REFACTOR**: stays, but its inside changes so new work can use it.
- **EXTRACT**: logic that today lives inside a larger module moves into a function or module others can call.
- **REPLACE**: superseded by another mechanism that already exists in the repository.
- **DEPRECATE**: keeps working, is marked as on its way out, and gets no new callers.
- **REMOVE**: should be deleted.

A classification is a direction for the milestones, not a change made by this audit.

| Component | Path | Class | Reason |
| --- | --- | --- | --- |
| CLI entry and command registration | `packages/cli/src/index.ts` | KEEP | One place registers every command with its cost tier; new commands are added here. |
| Commander command modules | `packages/cli/src/commands` | KEEP | `define-tool.ts` documents that the Commander tree stays hand-written and calls the same executors as the manifest. |
| Shared command helpers | `packages/cli/src/commands/_shared` | KEEP | Holds the executors for edits, scenes and builds, plus the cost tier, product surface, FFmpeg gate and image helpers the contract will reuse. |
| Image generation executor | `packages/cli/src/commands/ai-image.ts` | KEEP | `executeImageGenerate` already wraps `withTake` once and is reached from the CLI, MCP and `vibe run`; the contract delegates to it instead of copying it. |
| Structured output and errors | `packages/cli/src/commands/output.ts` | KEEP | `outputSuccess`, `exitWithError` and the `StructuredError` builders define the envelopes the snapshot tests pin. |
| Command cost ranges | `COST_ESTIMATES` in `packages/cli/src/commands/output.ts` | REFACTOR | A hand-kept min and max per command, used as an upper-bound fallback from 38 sites; new capability descriptors should read cost from the catalog and the cost tiers instead of adding a third table. |
| Media info | `packages/cli/src/commands/media.ts` | EXTRACT | `readMediaInfo` is private to the Commander module and has no `execute*` export, so no MCP tool or pipeline step can call it; for images it reports `Image metadata parsing not yet supported`. |
| Direct provider class construction in commands | `packages/cli/src/commands/ai-analyze.ts`, `ai-highlights.ts`, `ai-review.ts`, `ai-image.ts`, `ai-motion.ts`, `generate/storyboard.ts`, `generate/music.ts`, `generate/music-status.ts`, `_shared/edit/grade.ts`, `_shared/edit/reframe.ts`, `_shared/edit/silence-cut.ts`, `_shared/edit/speed-ramp.ts` (all under `packages/cli/src/commands`) | REPLACE | 21 sites construct `ClaudeProvider`, `GeminiProvider` or `ReplicateProvider` directly, which bypasses the per-kind registries (`createImageGenerator` and `createVideoGenerator`, which `AGENTS.md` requires for image and video, and `packages/ai-providers/src/text/registry.ts`); a capability listing cannot describe or route an operation whose provider is hardcoded in the command, so these move to registry factories as each operation family reaches the contract. |
| Takes and the spend ledger | `packages/cli/src/takes` | KEEP | The durable record of every paid generation, written once except when a submitted job settles (`docs/take-graph.md`); receipts link to takes instead of duplicating their cost. |
| Content hashing | `hashFile` in `packages/cli/src/takes/take.ts` | KEEP | Already produces sha256 and byte size for take files; artifact records can reuse it. |
| Tool manifest | `packages/cli/src/tools/manifest` | KEEP | `defineTool` entries are the single source for MCP tools; new tools are added here. |
| Tool definition and MCP adapter | `packages/cli/src/tools/define-tool.ts`, `packages/cli/src/tools/adapters/mcp.ts` | KEEP | One DSL and one adapter serve every tool. |
| zod to JSON Schema converter | `packages/cli/src/tools/zod-to-json-schema.ts` | KEEP | Already turns tool parameter schemas into JSON Schema for MCP. |
| YAML pipeline | `packages/cli/src/pipeline` | REFACTOR | `ACTION_METADATA` in `executor.ts` keeps its own category, outputs and command per action, and `maxCostFor` prices steps from `COST_ESTIMATES`; once operations have capability descriptors, this metadata can be read from them instead of kept twice. |
| Configuration | `packages/cli/src/config` | KEEP | Owns the user config directory (`VIBEFRAME_CONFIG_HOME`) that takes and keys use. |
| Utilities | `packages/cli/src/utils` | KEEP | `exec-safe.ts`, `api-key.ts` and `provider-resolver.ts` are the required helpers for processes, keys and provider fallback. |
| CLI fake provider network | `packages/cli/src/testing` | KEEP | Extends the shared harness with build routes; tests reach real provider code without network access. |
| Model catalog | `packages/ai-providers/src/catalog` | KEEP | The one place for model ids, aliases, defaults, lifecycle and prices, read through `listModels`, `findModel` and `defaultModel`. |
| Image contract and registry | `packages/ai-providers/src/image` | KEEP | `ImageGenerator` and `createImageGenerator` are the adapter boundary the contract's `image.generate` uses. |
| Video contract and registry | `packages/ai-providers/src/video` | KEEP | `VideoGenerator`, `createVideoGenerator`, continuations and usage estimates are the boundary a later video operation will use. |
| Speech, text and transcription contracts | `packages/ai-providers/src/speech`, `packages/ai-providers/src/text`, `packages/ai-providers/src/transcription` | KEEP | Same per-kind contract pattern as image and video. |
| Shared HTTP and errors | `packages/ai-providers/src/shared` | KEEP | `providerRequest` and `ProviderError` with a `kind` are how callers branch on failures without naming providers. |
| Usage metering | `packages/ai-providers/src/usage` | KEEP | Meters billed units and prices them from the catalog for takes. |
| Shared fake provider network | `packages/ai-providers/src/testing` | KEEP | Replaces only `fetch`, so real provider classes run in tests and an unmatched request throws. |
| Legacy provider interface | `packages/ai-providers/src/interface` | DEPRECATE | `AIProvider` and `AICapability` are implemented by 14 provider classes, but neither `packages/cli/src` nor `packages/mcp-server/src` imports them; the per-kind contracts carry the behavior callers use, and capability discovery should not grow on this enum. |
| MCP server | `packages/mcp-server` | KEEP | An esbuild bundle that aliases the CLI's `tools/manifest` and `tools/adapters/mcp` sources, so new manifest entries reach MCP without server code changes. |
| Public site | `apps/web` | KEEP | Unaffected by the execution contract. |
| Scripts | `scripts` | KEEP | Generators and drift checks (`gen-cli-reference.mts`, `gen-models.mts`, `sync-counts.sh`, `print-counts.mts`) and the single release-state script (`release-status.sh`) that new commands and tools must keep green. |
| `vibe walkthrough` alias | `packages/cli/src/commands/walkthrough.ts` | DEPRECATE | Registered hidden as `legacyGuideAliasCommand` and already labeled `Deprecated alias. Use vibe guide instead.`; it keeps working until a breaking release. |
| `edit_animated_caption` MCP tool name | `packages/cli/src/tools/manifest/edit.ts` | DEPRECATE | The tool serves `vibe remix animated-caption`, and `product-surface.ts` marks `edit.animated-caption` as `legacy` with that replacement; MCP tool names are a compatibility surface, so the name stays. |
| Committed local job records | `.vibeframe/jobs` | REMOVE | The two job files were committed by accident in `d948fbe` (#339) alongside a Runway fix; no test or fixture refers to them, they carry a developer machine's absolute path and a stale `running` status, and their `retryWith` names `vibe generate video-status`, a command that no longer exists (exit code 2 above). |

## Gaps the migration plan addresses

- Discovery is per command (`vibe schema`), not per media operation: no listing says which providers and models an operation accepts, whether it runs locally, or what it costs.
- A local FFmpeg operation leaves no record of its inputs and outputs; only paid generations leave takes.
- No result names its output files by content hash, media type and dimensions in one versioned structure.
- `vibe media info` cannot report image dimensions.
- Cost metadata lives in three places (the catalog, cost tiers, `COST_ESTIMATES`), so a new descriptor must pick its source deliberately.

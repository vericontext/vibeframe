# Contributing to VibeFrame

Thank you for your interest in contributing to VibeFrame! This document provides guidelines and instructions for contributing.

## Code of Conduct

Please be respectful and considerate of others. We want to foster an inclusive and welcoming community.

## Prerequisites

- **Node.js** >= 20
- **pnpm** 9.15.4 (`corepack enable && corepack prepare pnpm@9.15.4 --activate`)
- **FFmpeg** (required for video/audio commands): `brew install ffmpeg` (macOS) or see [ffmpeg.org](https://ffmpeg.org/download.html)
- **API keys** (optional, only for AI features you're working on): Copy `.env.example` to `.env` and fill in relevant keys. See [docs/models.md](docs/models.md) for which commands need which keys.

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/YOUR_USERNAME/vibeframe.git`
3. Install dependencies: `pnpm install`
4. Build all packages: `pnpm build`
5. Run tests to verify: `pnpm -F @vibeframe/cli exec vitest run`
6. Create a new branch: `git checkout -b feature/your-feature-name`

## Package Structure

| Package                   | Path                    | Description                                                                                                   |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `@vibeframe/cli`          | `packages/cli`          | The CLI (Commander.js), the MCP tool manifest, and the execution layer: contract, jobs, runtime, policies, workflows, HTTP API |
| `@vibeframe/ai-providers` | `packages/ai-providers` | Pluggable AI provider integrations, the generator contracts and the model catalog                            |
| `@vibeframe/mcp-server`   | `packages/mcp-server`   | MCP server for Claude Desktop/Cursor, serving the CLI's tool manifest                                         |
| `@vibeframe/sdk`          | `packages/sdk`          | Typed client for the runtime's HTTP API (used from the workspace, not published)                              |
| `@vibeframe/web`          | `apps/web`              | Next.js site at vibeframe.ai                                                                                  |

[docs/architecture.md](docs/architecture.md) maps the directories inside each package and how a request flows through them.

## Running Tests

```bash
# CLI tests, once
pnpm -F @vibeframe/cli exec vitest run

# With coverage
pnpm -F @vibeframe/cli exec vitest run --coverage

# Specific test file
pnpm -F @vibeframe/cli exec vitest run src/commands/init.test.ts

# All packages via turbo, once (skips the Chrome and CLI-spawning integration tests)
pnpm test
pnpm -F @vibeframe/cli test:integration
```

### Test file names

A test file's suffix says what it needs, so you can tell from the name what a failure depends on:

| Suffix | What the test uses |
| --- | --- |
| `*.test.ts` | Pure logic in process, with no external tool and no faked network. |
| `*.network.test.ts` | The fake provider network (`packages/cli/src/testing/fake-provider-network.ts`) or loopback sockets; no real host is contacted. |
| `*.ffmpeg.test.ts` | Real FFmpeg and ffprobe, gated on `ffmpegToolsAvailable()` (usually `describe.skipIf(!ffmpegToolsAvailable())`) so it skips where they are missing. |
| `*.process.test.ts` | The built CLI or runtime spawned as its own process; run `pnpm build` first. |
| `*.integration.test.ts` | Chrome or Hyperframes renders; excluded from `pnpm test` and run by `test:integration` and CI. |

Every test runs under the hermetic setup in `scripts/vitest-hermetic-env.mts`, and no test may call a paid provider.
Use the fake provider network, the keyless `mock` providers and local FFmpeg instead.

### Operational benchmark

```bash
pnpm build
pnpm bench:ops                          # JSON on stdout: CLI startup, job submit, hashing, restart recovery
pnpm bench:ops --out results.json       # also write the JSON to a file
```

`scripts/bench-ops.mts` measures the built CLI on your machine with the mock providers only.
It makes no network or paid call, writes only to a temporary directory unless given `--out`, and is not part of `pnpm test` or CI.
Its output records the hardware, the operating system, the versions and the commit; a metric it could not measure is reported as `not_measured` with a reason.
Do not quote a figure from it in a document unless a committed results file produced by it, with that record, holds the figure.

## Development Workflow

1. Make your changes in a feature branch off `main`, named `feat/<topic>`,
   `fix/<topic>`, or `chore/<topic>`. Keep **one PR to one coherent scope**:
   don't stack unrelated commits onto an open PR branch.
2. Write tests for new functionality
3. Ensure all tests pass: `pnpm -F @vibeframe/cli exec vitest run`
4. Ensure code is properly formatted: `pnpm format`
5. Ensure linting passes: `pnpm lint`
6. Build to check TypeScript: `pnpm build`
7. Commit your changes with a conventional commit message
8. Push to your fork and submit a Pull Request

Version bumps default to `patch`; `minor`/`major` are rare and gated (see the
"Conventions" and versioning notes in `AGENTS.md`).

## Adding a New AI Provider

### What a new provider needs

The built-in provider list is small on purpose.
Each provider needs its prices, model lifecycle and live behavior kept current, and spend limits are only right while its prices are.

Open an issue before writing a provider, and wait for a maintainer to agree to it.
A new provider needs:

1. **A reason to be built in.** It does something the current providers cannot, or users have asked for it.
2. **A live run.** Include the command, its output and what the provider billed, with any keys removed. Tests stay on the fake provider network, but mocked tests alone do not show that an integration works.
3. **Disclosure.** Say so if you work for the provider, or are paid or sponsored by it.

Fixes and new models for providers already in the list do not need an issue first.

### How the registry works

Post-v0.68 (Plan G Phase 1) the provider plugin pattern collapses what used to be **8 file edits** into **1–2 declarations**. The CLI's provider-resolver, config schema, doctor, setup wizard, and `.env.example` all derive from a single registry, so adding a provider auto-propagates.

### Quickest path: scaffold

```bash
pnpm scaffold:provider <name>      # e.g. pnpm scaffold:provider stability
```

This creates `packages/ai-providers/src/<name>/` with a stub `<Name>Provider.ts` (implements `AIProvider` interface) + `index.ts` (calls `defineProvider({...})`), and adds the re-export line to `packages/ai-providers/src/index.ts`.

### Then fill in the metadata

1. **`packages/ai-providers/src/<name>/<Name>Provider.ts`**: implement the methods you need from the `AIProvider` interface. The base contract is in `packages/ai-providers/src/interface/types.ts`. Common methods: `initialize`, `isConfigured`, `generateImage`, `generateVideo`, `transcribe`.

2. **`packages/ai-providers/src/<name>/index.ts`**: fill in the `defineProvider({...})` block:
   - `apiKey`: reference an existing configKey from `api-keys.ts` (e.g. `"openai"`, `"google"`), or set to `null` if your provider runs locally.
   - `kinds`: array of `"image" | "video" | "speech" | "llm" | "transcription" | "music"`.
   - `commandsUnlocked`: list of CLI command strings shown in `vibe doctor`.
   - `resolverPriority` (optional): `{ image: 4 }`; lower = higher priority.

3. **(If new credential)** Add a `defineApiKey({...})` block to `packages/ai-providers/src/api-keys.ts` with the configKey, envVar, label, setup wizard description, and `.env.example` comment/URL. Skip this step if your provider shares an existing apiKey (e.g. another OpenAI service uses the existing `"openai"` configKey).

### Verify

```bash
pnpm -F @vibeframe/ai-providers build   # compile the new provider class
pnpm -r exec tsc --noEmit               # 0 errors
pnpm -F @vibeframe/cli test             # snapshot tests catch resolver drift
bash scripts/sync-counts.sh --check     # verifies .env.example regen
```

`vibe doctor --json` should show your new provider under `result.providers`. The setup wizard (`vibe setup --full`) prompts for the apiKey if `showInSetup: true`.

That's it. No need to edit `provider-resolver.ts`, `schema.ts`, `doctor.ts`, `setup.ts`, or `.env.example`; the registry derives them all.

## Adding a New CLI Subcommand

Each `vibe <group> <name>` command is a self-contained file. Post-v0.69 (Plan G Phase 2/3), `generate.ts` and `ai-edit.ts` are barrels that call register functions from per-subcommand files.

### Quickest path: scaffold

```bash
pnpm scaffold:command <group> <name>        # e.g. pnpm scaffold:command generate my-feature
```

Supported groups: `generate`, `edit`.

For `generate`: creates `packages/cli/src/commands/generate/<name>.ts` and adds the `register*Command(generateCommand)` call to `commands/generate.ts`.

For `edit`: creates `packages/cli/src/commands/_shared/edit/<name>.ts` and adds re-exports to the `ai-edit.ts` barrel.

### Then fill in the logic

Each scaffolded file contains:

- `XxxOptions` and `XxxResult` interfaces: define the shape of inputs/outputs.
- `executeXxx(options)`: pure function returning `{ success, ... }`. Used by the manifest layer (MCP/Agent) and the CLI handler.
- `registerXxxCommand(parent)`: wraps `executeXxx` in a Commander chain with options, action handler, JSON-mode output, etc.

The split makes new contributions a single file edit. The CLI surface auto-updates because the parent group file already registers the new command.

### Optional: expose to MCP/Agent

If the command should be available as an MCP tool or agent tool, add a `defineTool({...})` entry to the appropriate `packages/cli/src/tools/manifest/<group>.ts`. The manifest is the single source of truth for both surfaces; see `packages/cli/src/tools/define-tool.ts` for the schema.

### Verify

```bash
pnpm -F @vibeframe/cli build
node packages/cli/dist/index.js <group> <name> --help
pnpm -F @vibeframe/cli test
```

### 5. Update documentation (when changing user-visible surface)

- `AGENTS.md` - agent rules and the CLI shape (`CLAUDE.md` only imports it)
- `packages/mcp-server/README.md` - the tool tables, when an MCP tool changes
- `docs/roadmap.md`: only when public product direction changes
- `docs/models.md`: if adding a new AI model/provider

## Commit Message Guidelines

We follow [conventional commits](https://www.conventionalcommits.org/):

- `feat:` New feature
- `fix:` Bug fix
- `docs:` Documentation changes
- `style:` Code style changes (formatting, etc.)
- `refactor:` Code refactoring
- `test:` Adding or updating tests
- `chore:` Maintenance tasks

Example: `feat: add --duration to vibe edit fade`

## Pull Request Guidelines

- Provide a clear description of the changes
- Reference any related issues
- Include screenshots for UI changes
- Ensure CI passes
- Request review from maintainers

## Architecture Notes

- **Monorepo**: Turborepo + pnpm workspaces. Use `workspace:*` for internal deps.
- **ESM**: All packages use ES modules.
- **TypeScript**: Strict mode. Run `pnpm build` to compile.
- **Time units**: All times in seconds (floats allowed).
- **Project files**: a video project is a directory with `STORYBOARD.md`,
  `DESIGN.md`, and `vibe.config.json`.

## Questions?

Feel free to open an issue for any questions or discussions.

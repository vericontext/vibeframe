# AGENTS.md

VibeFrame is the media execution engine for humans and agents: it runs media
operations on the user's own provider keys with a price before any spend, a
ceiling a run cannot cross, a record of every paid run, and checked results.

- Video is the first workload and the part used with live providers: a
  CLI-first, MCP-ready project flow that generates assets (Seedance, Grok,
  Runway, Kling, Gemini Omni), hands scene composition to Hyperframes, and
  reviews the render.
- The execution layer under it (operations, durable jobs, policies and
  budgets, workflows, the HTTP API and SDK, routing, outcome contracts) is
  experimental, verified on mock providers only. Say so wherever it comes up.
- Layout: `docs/architecture.md`. Direction: `docs/vision.md`.

## CLI Shape

Use `vibe schema --list` and `vibe schema <command>` as the source of truth for
CLI command availability and parameters.

Canonical user-facing workflows:

- Project video flow: `init`, `plan`, `build`, `preview`, `render` (edit beats
  with `storyboard`, poll async work with `status`)
- One-shot media: `generate`, `edit`, `inspect`, `audio`, `remix`
- Automation: `run`, `schema`, `context`, `guide`
- Spend and provenance: `take` (the record of every paid generation; see
  `docs/take-graph.md`)
- Setup & hosts: `setup`, `doctor`, `host`
- Lower-level operations: `scene`, `design`, `detect`, `media`, `assemble`
- Execution layer (experimental): `capability`, `operation`, `job`, `runtime`,
  `workflow`, `policy`, `budget` (see `docs/execution-api.md`)

Do not introduce docs, examples, or agent instructions that use removed
namespaces such as `vibe ai`, `vibe project`, `vibe export`, `vibe pipeline`,
`vibe timeline`, or `vibe batch`.

## Agent Workflow Rules

When invoking VibeFrame commands from an agent context:

- Treat your host's agent loop (Claude Code, Codex, Cursor, or another
  coding-agent host) as the outer loop for long-running video work.
  VibeFrame should provide video-specific commands, JSON reports, cost gates,
  deterministic repair, render inspection, and `nextActions`/`fixOwner`
  recovery contracts, not a competing primary agent loop.
- Prefer `--json` for structured output.
- Run `--dry-run` before paid or mutating operations when the command supports it.
- When a review report includes `nextActions`, prefer it over inventing
  commands: run only `safeToAutoRun:true` actions automatically, ask before
  `requiresConfirmation:true`, and treat `retryWith` as the compatibility
  fallback.
- Use `vibe schema <command>` before constructing non-trivial arguments.
- Confirm with the user before high/very-high cost operations such as
  `generate video` and provider-backed `remix` workflows.
- Use `--stdin` for complex option payloads instead of fragile shell quoting.

Provider assets are inputs, not always the final product. For factual,
data-heavy, or typography-heavy videos, prefer deterministic HTML/CSS/JS
composition for text, layout, motion, timing, and reviewability.

## CLI And Tool Sync

When adding CLI commands, expose them as MCP tools only when natural-language
invocation is useful.

Naming: `vibe <group> <action>` maps to `<group>_<action>` in snake_case.

Pattern:

1. Extract a testable `execute*()` function from the command module.
2. Reuse the same executor from the CLI, the YAML pipeline, and the MCP tool where practical.
3. Add a manifest entry (`packages/cli/src/tools/manifest/`) with a schema that matches the CLI behavior.
4. Add focused tests for the executor and wrapper.

## Cost Awareness

Every command carries a cost tier (`vibe schema --list --filter free`); do not
keep a separate cost table in docs or prompts. Free and local: schema, setup,
detect, media, most FFmpeg edits. Very high: video generation and
provider-backed transforms.

## Execution Layer Rules

- An agent never approves spend: approval exists on the CLI (`vibe job
  approve`) and over HTTP with the separate approval token, never as an MCP
  tool.
- Money is a decimal string, and every paid job reserves its estimate in the
  ledger before it is sent.
- Tests never make paid calls: use the `mock` providers or the fake provider
  network, and keep `VIBE_NO_DOTENV=1` so the repository `.env` is not read.

## Code Quality

- Do not suppress lint with `// eslint-disable` or `@ts-ignore`; fix the root cause.
- Use `exitWithError()` from `commands/output.ts` for structured errors.
- Use `requireApiKey()` from `utils/api-key.ts` for required API keys.
- Use `hasApiKey()` for side-effect-free key detection.
- Use `resolveProvider()` / provider registry helpers instead of duplicating fallback logic.
- Before changing a provider integration, read its
  `.agents/references/providers/<provider>.md` (models, rejected params,
  deprecation dates) and run `pnpm providers:check`.
- Model IDs, CLI aliases, defaults, lifecycle dates, and list prices live in
  the model catalog (`packages/ai-providers/src/catalog/catalog.ts`). Read
  them through `findModel()` / `defaultModel()`; do not hardcode model IDs.
  After editing the catalog, run `pnpm gen:models` (docs/models.md is partly
  generated).
- Video providers implement `VideoGenerator`
  (`packages/ai-providers/src/video/`) and image providers implement
  `ImageGenerator` (`src/image/`): HTTP goes through `providerRequest`,
  failures are `ProviderError`s with a `kind`, and each provider passes its
  contract suite. The CLI opens providers through `createVideoGenerator` /
  `createImageGenerator` and branches on `error.kind`, never on provider
  names or wording.

## Conventions

- Conventional commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`,
  `ci:`) on a `<type>/<topic>` branch; one PR is one coherent scope.
- Every commit reaches `main` through a PR with green CI, release bumps
  included. Two rulesets on `main` enforce it: the required checks bind
  everyone, admins included, and only an admin may skip the review, and only
  by merging a PR. Check `gh pr checks` passes before merging.
- No agent attribution anywhere: no co-author lines, and no session links or
  `Claude-Session:` trailers in commit messages or PR bodies.
- Versions change only through `/release`, once per release, `patch` by
  default. A `minor` or `major` bump needs a `Release-Type: minor: <reason>`
  trailer, or the push gate blocks it. CI creates the tag; publishing to npm
  is `/publish`, run by the user. Release state is computed only in
  `scripts/release-status.sh`.
- `CHANGELOG.md` is generated by `git-cliff` during `/release`; never edit it.
- API keys live in local config or `.env` files, never in commits.

## Verification

Match verification to the change:

- TypeScript or command behavior: run `pnpm build`, `pnpm lint`, and focused tests.
- CLI schema/reference changes: run `pnpm gen:reference:check` when relevant.
- Scene/video work: run `vibe scene lint`, `vibe render`, and `vibe inspect render --cheap`.
- `pnpm test` skips the Chrome/CLI-spawning integration tests for speed;
  run `pnpm -F @vibeframe/cli test:integration` when touching rendering
  or scene code (CI runs them in its `integration` jobs).
- Docs: `pnpm docs:check` checks every link and anchor; `docs/README.md` is
  the map every page under `docs/` must be reachable from.
- Provider or build-pipeline changes: extend the fake provider network
  (`packages/cli/src/testing/fake-provider-network.ts`) so the real request
  and file-write path is tested without paid calls.

Before pushing from any host, run the shared pre-push gate or enable the repo
Git hook:

```bash
pnpm hooks:install
bash scripts/pre-push-validate.sh
```

Claude Code's `.claude/hooks/pre-push-validate.sh` and Git's
`.githooks/pre-push` both delegate to `scripts/pre-push-validate.sh`, so Codex,
Claude Code, and direct terminal pushes use the same version/SSOT checks.

## Agent Hosts & Sync

- Canonical for every host: this file and `.agents/skills/<name>/SKILL.md`.
  `CLAUDE.md` only imports this file.
- Generated by `pnpm agent-sync`, never edited: `.claude/skills/*`, the MCP
  block in `.codex/config.toml`, and `mcpServers.vibeframe` in
  `.cursor/mcp.json`. `pnpm agent-sync:check` runs in the gate and CI.
- Claude-only ergonomics (rules, hooks, agents) go in `.claude/`. Keep this
  file lean: it loads into every session on every host.
- User projects are different: `vibe init` writes one `AGENTS.md` and a
  `CLAUDE.md` that imports it. Details: `docs/agent-hosts.md`.

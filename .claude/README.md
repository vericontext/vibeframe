# VibeFrame Claude Code Harness

Shared instructions for every agent host live in `AGENTS.md`; the root `CLAUDE.md` only imports it (`@AGENTS.md`).
This directory holds what is specific to Claude Code.
How `.claude/`, `.codex/`, `.cursor/`, and `.agents/` relate is in `docs/agent-hosts.md`.

## Layout

```
.claude/
├── settings.json        # permissions, hooks, plugins
├── hooks/
│   ├── pre-push-validate.sh   # on `git push`: runs scripts/pre-push-validate.sh in the pushed checkout
│   ├── post-edit-lint.sh      # after Edit/Write of a .ts/.tsx file: ESLint, errors go back to Claude
│   └── stop-lint.sh           # before Claude stops: ESLint on changed .ts/.tsx files (catches Bash edits)
├── rules/               # path-scoped, loaded only when matching files are read
├── agents/              # e2e-tester, feature-tester, project-auditor, readme-writer; *.local.md is gitignored
└── skills/              # generated, do not edit
```

## Skills

`.claude/skills` is generated from the canonical `.agents/skills` by `pnpm agent-sync`; `pnpm agent-sync:check` fails on drift and on a generated skill whose canonical source is gone.

| Skill | Use |
| --- | --- |
| `/release` | Bump the version once per release, regenerate the changelog, open the release PR. User-invoked only. |
| `/publish` | Dispatch the npm publish workflow for a tag and verify npm and the GitHub Release. User-invoked only. |
| `/vibe-scene`, `/vibe-pipeline` | Authoring guides for scene projects and YAML workflows; the same guides `vibe guide` prints and `vibe scene install-skill` installs. |

Running tests, checking generated files, and reviewing code are plain commands in `AGENTS.md` (Verification) and built-in skills (`/code-review`, `/simplify`), so they have no project skill.

## Hooks

- `pre-push-validate.sh` fires only on `git push` and runs the shared gate (`scripts/pre-push-validate.sh`, the same one `.githooks/pre-push` runs) in the checkout being pushed: the directory of `git -C <dir>`, else the shell's working directory, so pushing from a worktree checks that worktree.
- `post-edit-lint.sh` lints one edited `.ts`/`.tsx` file under `packages/*/src` or `apps/web` and exits 2 on an error, which hands the message back to Claude.
- `stop-lint.sh` lints every changed `.ts`/`.tsx` file in the working tree when Claude is about to stop, so an edit made through Bash is checked too; it runs once per stop.

## Local-only agents

`.claude/agents/*.local.md` are gitignored and discovered the same way.
Use them for maintainer-private tooling whose outputs belong in private memory, not in the repository.

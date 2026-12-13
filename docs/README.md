---
type: Reference
title: "VibeFrame Docs"
description: "Index of VibeFrame documentation - project flow, CLI reference, AI-video prompting, and agent hosts."
tags: [docs, index]
---

# VibeFrame Docs

This directory is intentionally small. Exact CLI behavior should come from the
live schema, not handwritten docs:

```bash
vibe schema --list --surface public --json
vibe schema --list --json
vibe schema <command.path> --json
```

For Codex, Claude, and Cursor app setup, use:

```bash
vibe host setup all
vibe host doctor all --json
```

For long-running project builds, use your host's agent loop as the outer
loop. The host agent (Claude Code, Codex, Cursor, or another coding-agent host)
tracks the objective and stop conditions; VibeFrame provides `--json` commands, dry runs, budget caps,
`build-report.json`, `review-report.json`, `retryWith`, `fixOwner`, repair
commands, and render inspection.

For Claude Desktop, provide the workspace directory when writing config so
relative project names resolve under that directory. VibeFrame writes a shell
wrapper because Claude Desktop may not preserve a raw `cwd` field:

```bash
vibe host setup claude-desktop ~/dev/videos --write
```

## Public Docs

- [CLI reference](cli-reference.md) - generated command catalog from the live
  CLI surface.
- [Recipes](recipes.md) - practical copy-paste workflows.
- [Projects](projects.md) - project files, profiles, and backend metadata.
- [Composition engine boundary](hyperframes.md) - how VibeFrame relates to
  Remotion and Hyperframes.
- [Migrating to the execution layer](migration/execution-engine.md) - what the
  experimental execution layer means for existing CLI users.
- [The execution layer](execution-layer.md) - a keyless tour of the experimental
  execution layer.
- [Media workflows](workflows.md) and [HTTP execution API and SDK](execution-api.md) -
  the experimental workflow format, runtime API and SDK.

Historical plans, audit notes, and one-off launch drafts are not kept here
because they age quickly and confuse new contributors.

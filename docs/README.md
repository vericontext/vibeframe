---
type: Reference
title: "VibeFrame Docs"
description: "The map of VibeFrame's documentation: which page answers which question."
tags: [docs, index]
---

# VibeFrame Docs

VibeFrame is the media execution engine for humans and agents.
Start with the [README](../README.md) for what runs today and the five commands from install to MP4; this page is the map of everything else.

## Why and where

| You want to | Read |
| --- | --- |
| Understand what VibeFrame is for, who reaches it, and what it will not become | [Vision](vision.md) |
| See what is being worked on now, next, and later | [Roadmap](roadmap.md) |

## Make videos

| You want to | Read |
| --- | --- |
| Understand the project files, cues, characters, draft and final tiers, the cost cap, and the agent loop | [Projects](projects.md) |
| Copy a worked example end to end | [Recipes](recipes.md), the project behind the launch film in [examples/launch-receipt](examples/launch-receipt/README.md), and an earlier film in [examples/paper-boat](examples/paper-boat/README.md) |
| See what every paid call cost, compare takes, and put a better one back | [Takes and the spend ledger](take-graph.md) |
| Write prompts that keep a character the same across shots | [AI video prompting](ai-video-prompting.md) |
| Render HTML scenes with no key, or know where Hyperframes takes over | [Composition engine boundary](hyperframes.md) |

## Look things up

| You want to | Read |
| --- | --- |
| Every command, argument, and option (generated from the CLI) | [CLI reference](cli-reference.md), or `vibe schema --list` |
| Which models each provider offers, their aliases, defaults, and prices (generated from the catalog) | [Models](models.md) |
| Connect Claude Code, Codex, Cursor, or Claude Desktop, and the MCP tool list | [MCP server](../packages/mcp-server/README.md#quick-setup) |

## The execution layer (experimental)

Verified on mock providers and local integration only; see [the execution layer](execution-layer.md) for what that means.

| You want to | Read |
| --- | --- |
| A keyless tour of jobs, policies, workflows, routing, and outcome contracts | [The execution layer](execution-layer.md) |
| Write a YAML workflow | [Media workflows](workflows.md) |
| Call the runtime over HTTP or from the SDK | [HTTP execution API and SDK](execution-api.md) |
| Back a creative application with it | [Eikonexus integration contract](integrations/eikonexus.md) |
| Know what changes for existing CLI users (nothing unless you opt in) | [Migration guide](migration/execution-engine.md) |

## Contribute

| You want to | Read |
| --- | --- |
| Set up, test, and use the generators | [CONTRIBUTING](../CONTRIBUTING.md) |
| How the repository is laid out | [Architecture](architecture.md), and the decisions in [docs/adr](adr) |
| How this repository keeps its own Claude Code, Codex, and Cursor config in sync | [Agent hosts and sync](agent-hosts.md) |
| What was verified for each execution-layer milestone | [Development records](development/README.md) |
| How these files map to the Open Knowledge Format, and the generated listing | [OKF](okf.md), [index.md](index.md) |
| Third-party code and media VibeFrame depends on | [Credits](credits.md) |
| What VibeFrame stores and sends | [Privacy policy](privacy.md) |
| Submit the desktop extension to Claude's directory | [Extension directory submission](extension-directory-submission.md) |

Exact CLI behavior comes from the live schema, not from these pages: `vibe schema <command> --json`.

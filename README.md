# VibeFrame

**Let your coding agent make real video, on your own provider keys, under a spend ceiling it cannot cross.**

VibeFrame is a CLI and MCP server for Claude Code, Codex, Cursor, or any agent that can run a shell.
The agent turns a brief into a storyboard, generates the shots with Seedance, Grok, Runway, Kling, or Gemini Omni, and renders an MP4.
Calling a provider API directly gives you none of the following:

- **A price before you pay.** `--dry-run` prices the whole build without a key, and `--max-cost` is a limit the build cannot pass.
- **A record of every paid call.** Each generation is saved with its prompt, its files, and what it cost.
- **Next steps as JSON.** A failed step returns the commands to run next, so the agent can recover without you.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/vericontext/vibeframe/actions/workflows/ci.yml/badge.svg)](https://github.com/vericontext/vibeframe/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/vericontext/vibeframe)](https://github.com/vericontext/vibeframe/stargazers)

![The same paper boat drifting down a sunlit forest stream, then a wide river at sunset under a stone bridge](docs/media/showcase-paper-boat.gif)

*The Paper Boat*: 36 seconds, eight shots, $8.57 by the record.
[Watch it with sound](https://vibeframe.ai/media/vibeframe-paper-boat.mp4), or rebuild it from [docs/examples/paper-boat](docs/examples/paper-boat).

## Quick start

```bash
curl -fsSL https://vibeframe.ai/install.sh | bash
vibe doctor
```

You need Node.js 20+, FFmpeg, and Chrome or Chromium; `vibe doctor` checks all three.
The package is [`@vibeframe/cli`](https://www.npmjs.com/package/@vibeframe/cli) on npm (the bare `vibeframe` package is an unrelated project).

Then give your agent one instruction:

> Read `vibe context`, then make a 30-second launch video in `launch/` from `brief.md`. Stay under `--max-cost 5`.

Or run the same steps yourself:

```bash
vibe init launch --from brief.md            # a storyboard you can edit
vibe build launch --dry-run --max-cost 5    # the price, with no key and no spend
vibe build launch --max-cost 5              # generate
vibe render launch -o renders/final.mp4     # render
vibe inspect render launch --cheap          # check the result
```

Only generation needs a key.
Set the ones you use (`OPENAI_API_KEY`, `FAL_API_KEY`, `XAI_API_KEY`, `GOOGLE_API_KEY`, `RUNWAY_API_SECRET`, `KLING_API_KEY`) with `vibe setup` or in the environment.
With no key at all, the pipeline still runs for $0 on local narration and HTML scenes: see [the zero-key render](docs/hyperframes.md#the-zero-key-render-start-to-finish).

## Available today

This is the video CLI and its MCP server, the part that has been run against live providers.
`vibe schema --list` prints every command and is the source of truth for what exists.

### The price comes first

```bash
vibe build film --dry-run --max-cost 3 --json
```

```json
{
  "success": false,
  "error": "Estimated cost $10.93 exceeds --max-cost $3.00.",
  "code": "COST_CAP_EXCEEDED",
  "retryWith": [
    "vibe build . --stage all --skip-backdrop --json",
    "vibe build . --stage all --max-cost 10.93 --json"
  ]
}
```

The command exits 1, so an agent loop stops there, and `retryWith` lists the commands it can try next.
The limit also holds while the build runs: each paid call reserves its estimate first, and the build stops submitting when the next call would go over.

### Every paid call is on record

```bash
vibe take list --beat dawn       # every take made for one scene
vibe take log --since 2026-11-01 # spend, split into billed amounts and estimates
vibe take promote <take id>      # put an earlier, better take back into the build
```

A take holds the prompt, the input and output files by hash, the provider job, and the cost with where that figure came from.
The format is in [docs/take-graph.md](docs/take-graph.md).

### Draft cheap, finish the shots you keep

Most clips in a longer film get thrown away, so make them at a cheap tier first.

```bash
vibe build film --dry-run                                   # 24 clips at the draft tier: $2.40
vibe take sheet --project film                              # every take on one contact sheet
vibe build film --tier final --beat b3,b7..b9 --max-cost 3  # four clips at the final tier: $2.80
```

The two tiers are set in `vibe.config.json`; see [docs/projects.md](docs/projects.md#draft-and-final-clips).

### Also in the CLI

- **One character across many scenes.**
  Declare a character once and every scene's still is made from the same sheet: [docs/projects.md](docs/projects.md#characters-consistent-ai-video).
- **One-off commands**, with no project: `vibe generate image`, `vibe generate video`, `vibe edit caption`, `vibe edit silence-cut`, `vibe remix highlights`, `vibe audio duck`.
  Worked examples are in [docs/recipes.md](docs/recipes.md).
- **Review and repair.**
  `vibe inspect render` returns `nextActions` marked safe to run or needing confirmation, and `vibe scene repair` applies the deterministic fixes: [the host agent loop](docs/projects.md#host-agent-loop).
- **MCP.**
  `vibe host setup all` prints config for Claude Code, Codex, and Cursor.
  For Claude Desktop, download [vibeframe.mcpb](https://github.com/vericontext/vibeframe/releases/latest/download/vibeframe.mcpb) and drop it into **Settings → Extensions**.
  The tool list is in [packages/mcp-server/README.md](packages/mcp-server/README.md).

Scene composition and browser capture run on [Hyperframes](https://github.com/heygen-com/hyperframes); VibeFrame adds the generation, the cost control, and the record around it.
VibeFrame is not affiliated with HeyGen ([CREDITS.md](CREDITS.md)).

## Experimental

Underneath the video CLI, this repository is growing an execution layer for media operations: durable jobs on a local runtime, policies and shared budgets, YAML workflows, an HTTP API, routing between providers, and outcome contracts that check the file a provider returned.
It is built and tested, but verified only on keyless mock providers and local integration.
None of it has been run against a live paid provider.
Nothing under Available today changes unless you opt in.

```bash
vibe capability list --json
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
```

The keyless tour is [docs/execution-layer.md](docs/execution-layer.md), and [the migration guide](docs/migration/execution-engine.md) says what it means for existing CLI users.

## Planned

These are not built.
They are directions, not commitments.

- A model-backed evaluator for outcome contracts.
- Routing that learns from the latency, reliability, and quality of past runs.
- A hosted runtime, so a team does not have to run one on its own machine.
- A real Eikonexus integration, beyond the example client.

The wider roadmap is in [ROADMAP.md](ROADMAP.md).

## Docs

- [docs/projects.md](docs/projects.md): project files, cues, characters, tiers, the cost cap, and the agent loop.
- [docs/recipes.md](docs/recipes.md): worked examples, end to end.
- [docs/take-graph.md](docs/take-graph.md): the take record.
- [docs/ai-video-prompting.md](docs/ai-video-prompting.md): prompt craft for image and video models.
- [docs/execution-layer.md](docs/execution-layer.md), [docs/execution-api.md](docs/execution-api.md), and [docs/workflows.md](docs/workflows.md): the experimental execution layer.
- [MODELS.md](MODELS.md): providers and models.
- [VISION.md](VISION.md), [ARCHITECTURE.md](ARCHITECTURE.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md).

Contributions are welcome: bug fixes, provider integrations, CLI UX, docs, and tests.

## License

MIT. See [LICENSE](LICENSE).

# VibeFrame

**The media execution engine for humans and agents.**
Any media. Any model. Any agent. One execution layer.

Media models keep getting better and more interchangeable; running them is still fragmented.
Every application and agent that generates media rebuilds the same things around the provider call: authentication, asynchronous jobs, polling, retries, cost limits, downloads, conversions, and checking what came back.
VibeFrame does that once, on your own provider keys:

- **A price before you pay.** Every paid run can be estimated without a key, and a ceiling it cannot cross is enforced before the request is sent.
- **A record of every run.** The prompt, the files by hash, the provider job, and what it cost, with where that figure came from.
- **Results that are checked.** The file that came back is measured against what was asked, and a failure returns the next steps as JSON.

People reach it from a terminal, coding agents (Claude Code, Codex, Cursor) through the CLI or MCP, applications through an HTTP API and SDK, and automation through YAML workflows: one set of executors behind all of them.

What runs today: **video is the first workload**, used with live providers (Seedance, Grok, Runway, Kling, Gemini Omni) through the CLI and MCP server.
The general execution layer under it is built and tested, but verified on mock providers only; see [Experimental](#experimental).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/kiyeonjeon21/vibeframe/actions/workflows/ci.yml/badge.svg)](https://github.com/kiyeonjeon21/vibeframe/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/kiyeonjeon21/vibeframe)](https://github.com/kiyeonjeon21/vibeframe/stargazers)

![A refused dry run, then a tin robot director on a miniature set with each shot labeled by model, take, and price over a budget bar, then the receipt: $4.043 against a $5.00 ceiling](docs/media/showcase-receipt.gif)

*The Receipt*: a 34-second launch film an agent made under `--max-cost 5`, for $4.043 by the take record; every number on screen comes from that record.
[Watch it with sound](https://vibeframe.ai/media/vibeframe-receipt.mp4), or rebuild it from [docs/examples/launch-receipt](docs/examples/launch-receipt).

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

The video workload: the CLI and its MCP server, the part that has been run against live providers.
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
vibe build film --dry-run                                   # 24 clips at the draft tier: $2.64
vibe take sheet --project film                              # every take on one contact sheet
vibe build film --tier final --beat b3,b7..b9 --max-cost 3  # four clips at the final tier: $2.84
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
  For Claude Desktop, download [vibeframe.mcpb](https://github.com/kiyeonjeon21/vibeframe/releases/latest/download/vibeframe.mcpb) and drop it into **Settings → Extensions**.
  The tool list is in [packages/mcp-server/README.md](packages/mcp-server/README.md).

Scene composition and browser capture run on [Hyperframes](https://github.com/heygen-com/hyperframes); VibeFrame adds the generation, the cost control, and the record around it.
VibeFrame is not affiliated with HeyGen ([credits](docs/credits.md)).

## Experimental

The execution layer: one contract for any media operation, whichever surface calls it.

- **Operations** with capability descriptors, strictly validated requests, and versioned receipts (`vibe capability`, `vibe operation`).
- **Durable jobs** on a local runtime that survive a crash without sending a paid request twice (`vibe runtime`, `vibe job`).
- **Policies and budgets** shared by every job, with approval that only a person can give (`vibe policy`, `vibe budget`).
- **Workflows** as YAML files of operations with references, retries, and resume (`vibe workflow`).
- **An HTTP API and a TypeScript SDK**, so an application can submit jobs and follow their events.
- **Routing** by cost, preference, and placement, and **outcome contracts** that check the artifact and retry within limits.

It is built and tested on keyless mock providers and local integration, and its core path has run once against a live provider: a routed image job, an image-to-video workflow under outcome contracts, and the receipts and artifacts read over the HTTP API, on Grok for $0.13 ([the record](docs/development/implementation-status.md#live-acceptance-run-2026-12-14)).
One run on one machine is not production use; treat it as a preview.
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

Where this is going and why is in [the vision](docs/vision.md) and [the roadmap](docs/roadmap.md).

## Docs

[docs/README.md](docs/README.md) is the map: which page answers which question.
The pages most people want first:

- [Projects](docs/projects.md): project files, cues, characters, draft and final tiers, the cost cap, and the agent loop.
- [Recipes](docs/recipes.md): worked examples, end to end.
- [Models](docs/models.md): every provider's models, aliases, defaults, and prices.
- [CLI reference](docs/cli-reference.md): every command and option.

Also: [vision](docs/vision.md), [roadmap](docs/roadmap.md), [architecture](docs/architecture.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md).

Contributions are welcome: bug fixes, CLI UX, docs, and tests.
For a new provider, open an issue first; [what a new provider needs](CONTRIBUTING.md#what-a-new-provider-needs) says what we look for.

## License

MIT. See [LICENSE](LICENSE).

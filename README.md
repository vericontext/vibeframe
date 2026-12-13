# VibeFrame

**A media execution engine for coding agents: generate real video on your own provider keys, under a spend ceiling it cannot cross, with a record of every paid call.**

VibeFrame is a CLI and MCP server for Claude Code, Codex, Cursor, or any bash-capable agent.
It turns a written brief into a plan, generates the assets with frontier models (Seedance, Grok, Runway, Kling, Gemini Omni), and renders a finished MP4.
Every paid step has a dry run and a hard `--max-cost` ceiling.
When a step fails, the agent gets JSON recovery actions it can run next.

Underneath the video CLI, this repository is growing an execution layer: one contract for media operations, durable jobs on a local runtime, policies and budgets, declarative workflows, an HTTP API with an SDK, routing, and outcome contracts that check the artifact instead of trusting the provider call.
This README keeps the three apart.
[Available today](#available-today) is the video CLI, the only part that has been run against live providers.
[Experimental](#experimental) is the execution layer, which is built and tested but verified only on mock providers, a fake provider network and local integration.
[Planned](#planned) is what is not built.
If you already use the CLI, [the migration guide](docs/migration/execution-engine.md) says what changes for you (nothing, unless you opt in).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/vericontext/vibeframe/actions/workflows/ci.yml/badge.svg)](https://github.com/vericontext/vibeframe/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/vericontext/vibeframe)](https://github.com/vericontext/vibeframe/stargazers)

![The same paper boat drifting down a sunlit forest stream, then a wide river at sunset under a stone bridge](docs/media/showcase-paper-boat.gif)

*The Paper Boat*, 36 seconds, made with the CLI: a paper boat leaves a rainy window sill and rides the water to the open sea.
A character sheet keeps the boat the same across eight stills; each shot was drafted twice at Grok's cheapest tier, made once at the final tier, and one was made again after review.
It cost $8.57 by the take record: $6.39 for the final clips, $1.76 for sixteen drafts, $0.31 for the stills, $0.11 for the score, and half a cent for the two narrated lines.
[Watch it with sound](https://vibeframe.ai/media/vibeframe-paper-boat.mp4), or rebuild it from [docs/examples/paper-boat](docs/examples/paper-boat).

## Where VibeFrame fits

It wraps lower-level composition engines rather than replacing them:

| Layer                                                    | Owns                                                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Remotion](https://github.com/remotion-dev/remotion)     | React-based programmatic video and component-driven motion graphics.              |
| [Hyperframes](https://github.com/heygen-com/hyperframes) | HTML/CSS/JS scene composition and deterministic browser capture.                  |
| VibeFrame                                                | Frontier-model generation on your own keys, dry runs and the hard `--max-cost` ceiling, the take record, storyboard/design files, build reports, render inspection, edit/remix commands, host-agent guidance, and (experimental) the execution layer around them. |

VibeFrame hands scene composition to Hyperframes and does the generation itself.
If you only need HTML scenes rendered to video, use Hyperframes directly; `vibe scene install-skill` installs its skill either way.
Use VibeFrame when the job includes paid generation: frontier image and video models, one character across many scenes, narration, cost ceilings, build reports, or edits around the composition.

Without a provider key the pipeline still runs locally for $0, using Kokoro narration, HTML/CSS scenes your agent writes, and headless Chrome with FFmpeg.
That is the cheapest way to check whether the workflow suits you, and [docs/hyperframes.md](docs/hyperframes.md#the-zero-key-render-start-to-finish) walks through it.

VibeFrame is not affiliated with HeyGen.
See [CREDITS.md](CREDITS.md) for dependency and provenance notes.
How the pieces fit together is in [VISION.md](VISION.md) and [ARCHITECTURE.md](ARCHITECTURE.md).

## Install

```bash
curl -fsSL https://vibeframe.ai/install.sh | bash
vibe doctor
```

It needs Node.js 20+, FFmpeg, and Chrome (or Chromium).
`vibe doctor` verifies all three and lists which commands each provider key unlocks.

Only generation needs a key.
FFmpeg edits, Kokoro narration, scene composition, detection, and rendering all run locally.
Add `OPENAI_API_KEY`, `FAL_API_KEY`, `XAI_API_KEY`, `GOOGLE_API_KEY`, `RUNWAY_API_SECRET`, or `KLING_API_KEY` for the providers you use, with `vibe setup` or in the environment.

<details>
<summary>Package names, config locations, and building from source</summary>

The CLI is published as [`@vibeframe/cli`](https://www.npmjs.com/package/@vibeframe/cli) (binary `vibe`) and the MCP server as [`@vibeframe/mcp-server`](https://www.npmjs.com/package/@vibeframe/mcp-server).
The bare `vibeframe` npm package belongs to an unrelated project, so `npx vibeframe` will not run this tool.

The installer places the CLI under the XDG data directory (`~/.local/share/vibeframe` by default).
User-scope keys live in `~/.vibeframe/config.yaml`; `vibe setup --scope project` writes `./.vibeframe/config.yaml`.
When a project config exists at or above your current directory, VibeFrame uses it in isolation and does not merge user-scope keys.

The experimental execution layer below is built from this repository; a released package may not include all of it yet.

```bash
git clone https://github.com/vericontext/vibeframe.git
cd vibeframe && pnpm install && pnpm build
pnpm vibe --help
```

</details>

## Available today

This is the video CLI and its MCP server, the part of VibeFrame that has been used with live providers.
Every command below is listed by `vibe schema --list`, which is the source of truth for what exists.

### Know the price before anything is spent

`--dry-run` prices the whole build without calling a provider or needing a single key.
Pair it with `--max-cost` and the build refuses to start when the estimate is over your ceiling:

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
  ],
  "data": { "plan": { "estimatedCostUsd": 10.93, "...": "the full priced plan" } }
}
```

The envelope goes to stderr and the command exits 1, so an agent loop stops there.
`retryWith` lists two cheaper commands the agent can run without asking you, and `data.plan` holds the priced plan behind the refusal, so the agent does not have to re-run anything to learn the estimate.

The ceiling holds while the build runs as well.
Each paid call reserves its estimate before the request and is settled at what the provider billed, and the build stops submitting once the next call would go over.
Without `--max-cost`, the build uses `build.maxCostUsd` from `vibe.config.json`.

The same dry run names the keys each stage would need, so you can price a video before you sign up with any provider:

```text
Keyframe generation will need openai (OPENAI_API_KEY), but no key/config is available.
Video generation will need seedance (FAL_API_KEY), but no key/config is available.
```

### Every paid call is on record

Each generation is saved as a take: the prompt and parameters, the input and output files by hash, the provider job, and what it cost.
The cost says where the figure came from, so you can tell a provider's bill from an estimate.

![One Grok clip as three takes: generated, extended by two seconds through the same provider session, then edited into a snowy night, each labeled with what it billed](docs/media/take-graph.gif)

```bash
vibe take list --beat dawn          # every take made for one scene
vibe take log --since 2026-11-01    # spend, split into billing and estimates
vibe take promote <take id>         # put an earlier, better take back into the build
vibe take edit <take id> --prompt "make it dusk" --dry-run   # revise a Grok or Omni video in place
```

Review reports name the take behind each problem, so a fix can be a free promote or one edit instead of a whole new scene.
The format is in [docs/take-graph.md](docs/take-graph.md).

### Draft every shot cheap, finish the ones you keep

A longer film goes through many drafts, and most of its clips are thrown away.
Name two video tiers in `vibe.config.json`, and a build makes every clip at the draft tier until you ask for the final one:

```json
"build": {
  "video": {
    "tier": "draft",
    "draft": { "provider": "grok", "model": "lite", "resolution": "480p" },
    "final": { "provider": "grok", "model": "1.5", "resolution": "720p" }
  }
}
```

```bash
vibe build film --dry-run                                   # 24 five-second clips at the draft tier: $2.40
vibe take sheet --project film                              # every take on one contact sheet
vibe take promote <take id>                                 # keep the draft you like for a beat
vibe build film --tier final --beat b3,b7..b9 --max-cost 3  # four clips at the final tier: $2.80
```

`vibe take sheet` puts a project's video takes on one PNG, three frames a take, with the take in each beat's slot outlined in green; the result lists every row's take id, model, and cost.
`--beat` takes ids and `first..last` ranges.
Each clip is cached under its settings, so switching a beat back to its draft costs nothing.

The build checks every clip it receives, for free: a clip that is mostly black, barely moves, or runs well short of what was asked shows up on its beat with a next action.
On a film with many clips, `--video-wait 0` submits them all and returns; running the same build later collects the finished clips without paying again.
Tiers, beat-level `videoModel:` and `resolution:` cues, and clip concurrency are in [docs/projects.md](docs/projects.md#draft-and-final-clips).
The film at the top was made this way; [docs/examples/paper-boat](docs/examples/paper-boat) has its project and every command.

### Build a video from a brief

```bash
vibe init launch --from brief.md            # or --from "30-second launch video for VibeFrame"
vibe build launch --dry-run --max-cost 5    # price it
vibe build launch --max-cost 5              # generate
vibe render launch -o renders/final.mp4     # render
vibe inspect render launch --cheap          # check the result
```

`brief.md` can be messy notes, links, or a single line.
What `init` produces is a project you then own:

```text
launch/
  STORYBOARD.md     title, duration, aspect, providers, cast, and the direction prose
  DESIGN.md         palette, typography, layout, motion, transitions
  scenes/
    01-hook.md      one scene per file, in play order
    02-proof.md
    03-close.md
```

Each scene is a markdown file.
The frontmatter holds the cues and the body holds the direction:

```markdown
---
type: Scene
duration: 5
narration: "Start with a storyboard. VibeFrame turns each beat into a render plan."
backdrop: "Clean developer terminal beside structured storyboard cues"
video: "media/broll.mp4"
voice: "alloy"
---

Open on the terminal. Let the storyboard cues land before the camera moves.
```

A cue's value is either a prompt to generate from or a project-relative path to a file you already have.
`video: "media/broll.mp4"` above reuses your footage, so nothing is generated for it.

Scenes play in filename order, and `vibe storyboard move` reorders them by renumbering.
Edit the files yourself, or ask a coding agent to research and revise them.
By convention `media/` holds footage you supply, `assets/` holds generated files, `renders/` holds output, and `vibe.config.json` sets the provider, model, and quality.

Add `--json` to any command for structured output.
`vibe plan` and `vibe build` take `--beat` with ids and ranges (`hook,b3..b5`) to work on part of the storyboard instead of all of it; `vibe preview`, `vibe render`, and both inspect commands take one beat id.
`vibe storyboard`, `vibe status`, and `vibe scene repair` cover editing beats, polling async work, and deterministic fixes.

Those five are the common cues.
There are eighteen in all, and `vibe storyboard validate` warns about anything else.
Profiles (`--profile minimal | agent | full`), [the full cue vocabulary](docs/projects.md#the-cue-vocabulary), and the whole project flow are in [docs/projects.md](docs/projects.md).

### One character across many scenes

The hard part of generated video is making four shots look like the same film.
Declare a character pool in `STORYBOARD.md` and name characters in individual scenes.
VibeFrame generates each character sheet once and edits every scene's keyframe still from it, so the character looks the same in every scene.
Pin the video provider with `providers.video` or a scene's `provider:` cue: Seedance refuses stills with a realistic face, while Grok, Kling, and Runway animate them.

`STORYBOARD.md` declares who exists:

```markdown
---
characters:
  mira: "arctic aurora photographer, deep-red fur-lined parka, dark hair under a charcoal beanie, vintage 35mm camera"
  rival: { image: "media/rival-ref.png" }
---
```

`scenes/01-hook.md` says who is in this shot:

```markdown
---
type: Scene
duration: 5
characters: [mira]
keyframe: "MIRA stands on the frozen ice, camera lowered, looking up as the aurora fills the sky"
video: "slow tilt up as the aurora ripples and pulses overhead"
---
```

Each scene pairs a `keyframe` still with a `video` motion prompt.
Generate the stills first, review them, then animate only the ones you approve.
Stills cost a fraction of the video, so this also keeps a run under its ceiling.

```bash
vibe build my-film --skip-video   # keyframe stills only (cheap) - review them first
vibe build my-film --beat wonder --stage assets --force --skip-video  # redo one beat
vibe build my-film --max-cost 12  # animate the approved stills (image-to-video)
```

Prompt craft for both models lives in the [AI video prompting playbook](docs/ai-video-prompting.md).

### One-off assets and edits

These need no project and no storyboard:

```bash
vibe generate image "cinematic product demo frame" -p openai -o frame.png
vibe generate video "interface animates into a polished demo" -p seedance -i frame.png -o motion.mp4
vibe generate narration "Start with a storyboard." -o narration.mp3

vibe edit silence-cut interview.mp4 -o clean.mp4
vibe edit caption video.mp4 -o captioned.mp4
vibe detect scenes video.mp4

vibe remix highlights demo-process.mp4 -d 60 -o highlight.mp4
vibe audio duck bgm.mp3 --voice highlight.mp4 -o bgm-ducked.mp3
```

For repeatable multi-step work, `vibe run pipeline.yaml` runs a YAML pipeline with a budget, `--dry-run`, and `--resume`.
Worked examples of all of the above are in [docs/recipes.md](docs/recipes.md).

### Drive it from an agent

Your host's agent loop is the outer loop.
It drives the CLI with `--json` and keeps `build-report.json` and `review-report.json` as its state.
The build flow above is the forward pass.
The recovery pass looks like this:

```text
"fix quality issues from the render review"
-> read review-report.json
-> vibe scene repair launch --json
-> edit STORYBOARD.md or composition artifacts only where needed
-> vibe render launch --json
-> vibe inspect render launch --cheap --json
```

`vibe inspect render` returns classified `nextActions`: run the `safeToAutoRun:true` ones automatically, ask before `requiresConfirmation:true`, and use `retryWith` only as a fallback.
`vibe build` returns them too when a clip it received fails its check; looking at the beat's takes is safe to run, and replacing the clip asks first because it is paid.
`fixOwner` says who acts.
`"vibe"` means the CLI can repair it deterministically; `"host-agent"` means the outer loop or a person edits the source files.

You do not have to put any of this in your prompt.
`vibe context` prints it, so "read `vibe context`, then build `launch/` from `brief.md` under `--max-cost 5`" is enough to start a host agent.
The full contract with a worked report is in [docs/projects.md](docs/projects.md#host-agent-loop).

To explore the surface:

```bash
vibe schema --list                  # full command catalog, the source of truth
vibe schema --list --surface public # first-run product path only
vibe schema --list --filter free    # narrow to a cost tier
vibe guide                          # workflow guides (motion | scene | pipeline)
```

### Connect your host

`vibe init` writes one `AGENTS.md`, plus a `CLAUDE.md` that imports it.
Codex, Cursor, Aider, Gemini CLI, OpenCode, and any other bash-capable agent read that same file, so there is no per-host setup.

The CLI is the primary runtime; MCP is for hosts that prefer typed tool calls.
`vibe host` prints config by default, and `--write` applies it:

```bash
vibe host setup all                                   # print snippets for every host
vibe host setup cursor --write                        # write .cursor/mcp.json
vibe host setup claude-desktop ~/dev/videos --write   # pass the workspace dir
vibe host doctor all --json                           # verify what landed
```

In Claude Desktop, install the prebuilt extension instead of editing JSON.
Download [vibeframe.mcpb](https://github.com/vericontext/vibeframe/releases/latest/download/vibeframe.mcpb), drop it into **Settings → Extensions**, then pick a workspace folder.

To wire `@vibeframe/mcp-server` (binary `vibeframe-mcp`) by hand, add:

```json
{
  "mcpServers": {
    "vibeframe": {
      "command": "npx",
      "args": ["-y", "@vibeframe/mcp-server"]
    }
  }
}
```

The tool list is in [packages/mcp-server/README.md](packages/mcp-server/README.md).

## Experimental

Everything in this section is built in this repository and covered by tests, but it is verified only on the keyless `mock` providers, the fake provider network the tests use (`packages/cli/src/testing/fake-provider-network.ts`, which answers like a provider without contacting one), and local integration on one machine (real FFmpeg and ffprobe, the built CLI as its own process, loopback sockets).
None of it has been run against a live paid provider or a real application integration; a runtime on a second machine was checked once by hand, on the mock provider only.
Treat it as a preview: the shapes are versioned (contract, workflow and API version `"1"`, changed only by additions), but nothing here is production-ready.
Which test backs each claim, and with which kind of verification, is recorded in [the implementation status](docs/development/implementation-status.md).

Every example below runs without a key on the `mock` provider.

### The execution contract

One way to discover and run a media operation from any surface: capability descriptors, strictly validated requests, and a versioned receipt with the input and output files by sha256, timing, cost and validation results.
Six operations are behind it: `image.generate`, `video.generate`, `media.resize`, `media.thumbnail`, `media.inspect` and `media.transcode`.

```bash
vibe capability list --json
vibe operation validate image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
vibe operation estimate image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
vibe operation execute image.generate --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat.png"}' --json
```

Verified on the mock providers, the real image and video adapters against the fake provider network with placeholder keys, and local FFmpeg only.
The JSON Schemas are in [packages/cli/schemas/execution](packages/cli/schemas/execution).

### Durable jobs and the local runtime

A job outlives the process that submitted it.
`vibe runtime start` runs one runtime per state directory, with bounded concurrency, a journal of every job, and a content-addressed artifact store; after a crash it resumes or reconciles what was in flight, and a submit whose result is unknown is never sent again automatically.

```bash
vibe runtime start --state-dir ./vibe-state            # in its own terminal
vibe job submit image.generate --state-dir ./vibe-state \
  --params '{"provider":"mock","prompt":"a paper boat","width":640,"height":360,"output":"boat-job.png"}' --wait --json
vibe job list --state-dir ./vibe-state --json
vibe job inspect <job id> --state-dir ./vibe-state --json
vibe job events <job id> --state-dir ./vibe-state --json
```

`vibe job cancel`, `vibe job retry`, `vibe job approve` and `vibe job reject` act on one job, and `vibe runtime status` reports the runtime and the machine's local resources.
Verified on the mock providers, the fake provider network and local processes (a runtime killed and restarted on one machine) only.

### Policies and budgets

A policy per runtime state directory says which operations, providers and models may run, which requests wait for approval, and what the shared spend limit is.
Every paid job reserves its estimate in the job store's ledger before it is sent and settles when it ends, with money kept as decimal strings.

```bash
vibe policy set --state-dir ./vibe-state --max-spend 10.00 --approval-threshold 1.00
vibe policy show --state-dir ./vibe-state --json
vibe budget show --state-dir ./vibe-state --json
```

Approval is a person's decision: `vibe job approve` at the CLI, or the HTTP approve route with a separate approval token, and never an MCP tool.
The policy gates the execution layer only; `vibe generate`, `vibe build`, `vibe run` pipelines and the other commands under Available today keep their own `--max-cost` ceilings.
Verified on the mock providers and the fake provider network only.

### Workflows

A workflow is a YAML file of steps that each run one operation as a durable job, with references between steps, retries, approval steps, a budget, parallelism and resume.

```bash
vibe workflow validate docs/examples/workflows/mock-image-to-video.yaml
vibe workflow plan docs/examples/workflows/mock-image-to-video.yaml
vibe workflow estimate docs/examples/workflows/mock-image-to-video.yaml
vibe run docs/examples/workflows/mock-image-to-video.yaml --json   # needs vibe runtime start
vibe workflow inspect <run id>
```

Verified on the mock providers, the fake provider network and local FFmpeg only.
The format and its commands are in [docs/workflows.md](docs/workflows.md).

### The HTTP API and the SDK

The runtime serves a versioned HTTP API under `/v1` (capabilities, validate and estimate, jobs, Server-Sent Events, artifacts, receipts and workflows) next to the CLI and the MCP tools, with the same error codes.
It binds `127.0.0.1` by default and needs a bearer token on every route.

```bash
vibe runtime start --state-dir ./vibe-state --api-port 8787 --api-allow-root ./media --json
vibe job list --runtime-url http://127.0.0.1:8787 --runtime-token "$(cat ./vibe-state/api-token)" --json
```

`@vibeframe/sdk` ([packages/sdk](packages/sdk)) is a typed client for it, used from this workspace and not published to npm.
The OpenAPI document is [packages/cli/schemas/api/openapi.json](packages/cli/schemas/api/openapi.json), regenerated with `pnpm gen:openapi`.
Jobs carry an opaque caller context and correlation id, and named runtime profiles let `vibe job` reach a runtime on another host.
[examples/eikonexus-integration](examples/eikonexus-integration) is an example client that uses the API the way a creative application would; the real Eikonexus application has not been integrated.
Verified on the mock providers, the fake provider network and loopback sockets, and once by hand against a runtime on a second machine over a private network (Tailscale), on the mock provider only; no live provider was used.
The guide is [docs/execution-api.md](docs/execution-api.md), and the integration contract is [docs/integrations/eikonexus.md](docs/integrations/eikonexus.md).

### Routing

A request that names no provider can be routed by constraints: the cheapest eligible provider or an order of preference, where it may run (`local_only`, `cloud_only`, `prefer_local`, `prefer_cloud`, `any`), and a cost limit per run.
The decision, with every candidate and why it was or was not eligible, is returned before anything runs and recorded on the job and its receipt, and a durable job may fall back to the next candidate on a retryable provider error.

```bash
vibe operation validate image.generate --prefer mock --execution prefer_local --max-cost-usd 0.05 \
  --params '{"prompt":"a paper boat","width":640,"height":360,"output":"boat-routed.png"}' --json
vibe job submit image.generate --state-dir ./vibe-state --prefer mock \
  --params '{"prompt":"a paper boat","width":640,"height":360,"output":"boat-routed.png"}' --wait --json
```

Verified with the real adapters on the fake provider network with placeholder keys, and a local image endpoint against a simulated server on loopback only; no real local model server was used.

### Outcome contracts

A request, or a workflow step, may carry an `outcome` contract: what the artifact must be (format, resolution, aspect ratio, a duration range, audio present or absent, how many artifacts), how many attempts a durable job may make, and the most they may cost together.
After an attempt, ffprobe and the existing inspection code produce four separate verdicts (execution, integrity, technical validity, requirement compliance), and the receipt records the expected and the measured value of each check.
A run whose provider call succeeded but whose artifact misses the contract ends `partial`, and a corrupt file ends `failed`.

```bash
vibe operation execute video.generate --params '{"provider":"mock","prompt":"a paper boat drifts","image":"boat.png","duration":2,"output":"clip.mp4"}' \
  --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":4,"max":6}}}' --json   # partial, exits non-zero
vibe job submit video.generate --state-dir ./vibe-state --params '{"provider":"mock","prompt":"a paper boat drifts","image":"boat.png","duration":2,"output":"clip2.mp4"}' \
  --outcome '{"requirements":{"durationSeconds":{"min":1.5,"max":2.5}},"attempts":{"max":2},"maxSpendUsd":"0.05"}' --wait --json
vibe workflow validate docs/examples/workflows/outcome-image-to-video.yaml
```

In a durable job, a bounded loop may submit the same request again, never rewritten, only within the attempt limit, the contract's spend limit, the shared budget and the approval policy, and only for retryable failures; it stops early when attempts stop improving and records why it stopped.
Semantic evaluation is off by default; the only built-in evaluator is a deterministic `mock` one whose result is marked probabilistic.
Verified on the mock providers, the fake provider network and local FFmpeg only.

### The operational benchmark

`pnpm bench:ops` measures CLI startup, job submission latency, hashing throughput and runtime restart recovery on your machine, against the built CLI and the mock providers, and prints JSON with the hardware, the versions and the commit.
It makes no network or paid call, writes only to a temporary directory, and is not part of `pnpm test`.
No benchmark result is published in this repository; run it yourself after `pnpm build`.

## Planned

These are not built.
They are directions, not commitments, and nothing above depends on them.

- A model-backed semantic evaluator for outcome contracts, beyond the deterministic `mock` one.
- Adaptive or history-based routing: choosing a provider from latency, reliability or quality measured on past runs.
- Operational intelligence: provider health, reliability estimates and learned rankings built from the receipts the runtime keeps.
- A hosted runtime, so a team does not have to run `vibe runtime start` on its own machine.
- A real Eikonexus integration, beyond the example client and the integration contract.

The wider roadmap is in [ROADMAP.md](ROADMAP.md).

## Reference

- [docs/projects.md](docs/projects.md): project files, profiles, characters, keyframes, draft and final tiers, the cost cap, and the host agent loop.
- [docs/recipes.md](docs/recipes.md): worked end-to-end examples.
- [docs/take-graph.md](docs/take-graph.md): the take record, spend by basis, the contact sheet, promote, extend, edit, and prune.
- [docs/hyperframes.md](docs/hyperframes.md): where VibeFrame ends and the composition engine begins, plus the zero-key render.
- [docs/ai-video-prompting.md](docs/ai-video-prompting.md): prompt craft for image and video models.
- [docs/migration/execution-engine.md](docs/migration/execution-engine.md): what the execution layer means for existing CLI users.
- [docs/execution-api.md](docs/execution-api.md) and [docs/workflows.md](docs/workflows.md): the experimental HTTP API, SDK and workflows.
- [VISION.md](VISION.md) and [ARCHITECTURE.md](ARCHITECTURE.md): where VibeFrame is going and how the repository is laid out.
- [MODELS.md](MODELS.md): provider and model reference.
- [CONTRIBUTING.md](CONTRIBUTING.md): package map, dev setup, tests, and the `pnpm scaffold:*` generators.
- [SECURITY.md](SECURITY.md): reporting a vulnerability, keys, and the runtime's security model.
- [ROADMAP.md](ROADMAP.md) and [CHANGELOG.md](CHANGELOG.md).

Contributions are welcome: bug fixes, provider integrations, CLI UX improvements, docs, and tests.

## License

MIT. See [LICENSE](LICENSE).

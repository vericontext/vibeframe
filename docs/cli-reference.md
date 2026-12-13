---
type: Reference
title: "VibeFrame CLI Reference"
description: "Auto-generated reference for every VibeFrame CLI command, argument, and option."
tags: [cli, reference, generated]
---

# VibeFrame CLI Reference

> **Auto-generated** from `vibe schema --list`. Do not edit by hand -
> run `pnpm gen:reference` after any flag/command change.

VibeFrame is CLI-first: every operation is a shell command. This file
lists every command, its arguments, and its options. For agentic /
machine-readable access use `vibe schema --list` and
`vibe schema <command>` directly; both return JSON.

> CLI version: `0.117.2`

## Mental model

The **storyboard project** is the primary product lane. `STORYBOARD.md`
and `DESIGN.md` are the source of truth; generated files under
`compositions/` are artifacts. Use `vibe storyboard revise --dry-run`
for project-aware STORYBOARD.md rewrites, `vibe storyboard *` for narrow
cue edits, and direct Markdown edits for larger DESIGN.md rewrites.
Your host's agent loop (Claude Code, Codex, Cursor, or another coding-agent
host) is the outer loop for
long-running work. VibeFrame provides the video-specific command surface,
machine reports, cost gates, deterministic repair, render inspection, and
`retryWith` hints those hosts use to decide the next step and when to stop.

```
init --from → storyboard revise → storyboard validate → plan → build → inspect → render
generate / edit / inspect / remix                          ← one-shot media tools
scene / timeline                                            ← lower-level authoring
run / agent / schema / context                              ← automation + agents
```

Canonical outer-loop:

```
host agent loop → vibe context/schema → plan dry-run → build with budget
→ status polling → inspect project → render → inspect render
→ repair/edit using nextActions/fixOwner → repeat until stop rules pass
```

`vibe plan --json` emits `data.kind:"build-plan"`,
`schemaVersion:"1"`, `status:"ready"|"invalid"`, `summary`,
`providerResolution`, cache-aware per-asset plans, asset reference metadata
(`sourcePath`, `referenceError`), `validation`, `retryWith`, and
`nextCommands`. Existing project-local media referenced by `backdrop`,
`video`, `music`, `narration`, or generic `asset` cues is planned as
`reason:"referenced-asset"` with no provider spend; invalid/out-of-project
paths are surfaced before provider dispatch. `vibe plan`,
`vibe build --dry-run`, and `vibe build` validate `STORYBOARD.md` before
cost caps or provider dispatch. Invalid storyboards return
`code:"STORYBOARD_VALIDATION_FAILED"` with validate/revise recovery commands.

Real `vibe build` runs deterministic scene repair after compose
(sub-compositions only) and after sync (including root `index.html`) before
render. Repair failures return `code:"SCENE_REPAIR_FAILED"` with
`sceneRepair.retryWith`, and `build-report.json` includes `sceneRepair`.
`vibe scene repair` also fixes deterministic root timeline drift: clip refs,
root duration, and root narration audio wiring.
Asset-stage failures stop the full build before compose/render and return
`currentStage:"assets"` with `code:"ASSET_REFERENCE_INVALID"`,
`code:"MISSING_API_KEY"`, or `code:"ASSET_GENERATION_FAILED"` plus
`suggestion`, `recoverable:true`, and `retryWith`.
Compose failures return `code:"COMPOSE_FAILED"`; render failures return the
render code or `code:"RENDER_FAILED"`. Both include `currentStage`,
`suggestion`, `recoverable:true`, and `retryWith`.

`vibe inspect project` and `vibe inspect render` write
`review-report.json` by default. The file uses `kind:"review"`,
`mode:"project"|"render"`, `status`, `score`, `issues[]`,
`summary:{issueCount,errorCount,warningCount,infoCount,fixOwners}`,
`sourceReports`, `nextActions`, and `retryWith`. `nextActions` is the
preferred agent contract: run only `safeToAutoRun:true` actions automatically,
ask before `requiresConfirmation:true`, and use `retryWith` only as the
compatibility fallback. Issue-level `fixOwner:"vibe"` means deterministic CLI
recovery; `fixOwner:"host-agent"` means storyboard/design/composition edits
should be handled by the host agent. The outer loop should stop only after
the final MP4 exists, duration and aspect ratio match the brief, render
inspection has no errors, any AI review score meets the review threshold when AI
review is requested, and every host-agent issue is fixed, accepted with
rationale, or reported as blocked.

## Global flags

Defined on the root `vibe` program and available across commands:

| Flag              | Effect                                                     |
| ----------------- | ---------------------------------------------------------- |
| `-V, --version`   | Print version and exit                                     |
| `-h, --help`      | Print help for the command and exit                        |
| `--json`          | Output JSON (auto-enabled when stdout is piped)            |
| `--fields <list>` | Limit JSON output fields (e.g. `--fields "path,duration"`) |
| `-q, --quiet`     | Output only the result value (path / URL / ID)             |
| `--stdin`         | Read options from stdin as JSON (agent / script use)       |
| `--describe`      | Print the command's JSON Schema and exit (no execution)    |

## Option discovery

Short aliases are command-local. Use `vibe <command> --help` for the
exact CLI spelling, and use `vibe schema <command>` for stable
machine-readable parameter names. Scripts and agents should prefer long
flags, `--stdin`, or schema fields over one-letter aliases.

`--dry-run` is also command-specific: most paid or mutating commands
support it, but it is not a root/global flag. Check the command schema or
`--help` page before assuming it exists.

## Product surfaces

Generated from the live `surface` field in `vibe schema --list`. Use
`vibe schema --list --surface public` for the small first-run command
surface, and inspect `replacement` on legacy commands before using them.

| Surface      | Count | Examples                                                                                                                                                                                                                |
| ------------ | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Public**   |    38 | `generate.image` · `generate.video` · `generate.narration` · `generate.sound-effect` · `generate.music` · `generate.thumbnail` · `edit.silence-cut` · `edit.caption` · `edit.noise-reduce` · `edit.jump-cut` · +28 more |
| **Agent**    |    32 | `storyboard.list` · `storyboard.get` · `storyboard.set` · `storyboard.move` · `run` · `capability.list` · `operation.execute` · `operation.validate` · `operation.estimate` · `job.submit` · +22 more                   |
| **Advanced** |    33 | `generate.motion` · `generate.video-cancel` · `generate.video-extend` · `edit.fade` · `edit.translate-srt` · `edit.motion-overlay` · `edit.grade` · `edit.text-overlay` · `edit.speed-ramp` · `edit.image` · +23 more   |
| **Legacy**   |     0 | -                                                                                                                                                                                                                       |
| **Internal** |     2 | `scene.install-skill` · `scene.compose-prompts`                                                                                                                                                                         |

## Cost tiers

Generated from the live `cost` field in `vibe schema --list`. Examples
prefer public and agent-facing commands; legacy/internal commands remain
listed in their command sections for compatibility.

| Tier          | Count | Examples                                                                                                                                                           | Per-call cost                                   |
| ------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| **Free**      |    67 | `audio.duck` · `design.validate` · `detect.beats` · `detect.scenes` · `detect.silence` · `doctor` · `edit.noise-reduce` · `edit.upscale` · +59 more                | local, no API call                              |
| **Low**       |    19 | `audio.transcribe` · `edit.caption` · `edit.jump-cut` · `edit.silence-cut` · `generate.music` · `generate.narration` · `generate.sound-effect` · `init` · +11 more | about $0.01-$0.50 per call                      |
| **High**      |    13 | `audio.dub` · `edit.reframe` · `generate.image` · `generate.thumbnail` · `remix.auto-shorts` · `remix.highlights` · `job.approve` · `job.retry` · +5 more          | about $0.01-$2 per call                         |
| **Very High** |     6 | `build` · `generate.video` · `run` · `generate.video-extend` · `take.edit` · `take.extend`                                                                         | about $0.50-$5 per clip, more for a whole build |

> **Tip:** Run `<paid command> --dry-run --json` first - the response
> includes a `costUsd` estimate when the command supports dry-run.

## JSON envelope

### Success

```jsonc
{
  "command": "<group> <leaf>",
  "elapsedMs": 12345,
  "costUsd": 0.07,
  "costEstimated": true, // present only when costUsd is an estimate
  "warnings": [],
  "data": {
    /* command-specific */
  },
  "dryRun": true, // present only when --dry-run was passed
}
```

`costUsd` on a real run is what the provider calls consumed (tokens,
characters, seconds of audio) times the model catalog's list price, or 0
when nothing paid ran. When a call cannot be priced that way (no list price
for the model, an inferred amount, image and video providers) it is an
upper-bound estimate, `costEstimated` is `true`, and a warning says why.
On a dry run `costUsd` is always the upper-bound estimate. MCP tool results
carry the same `costUsd` / `costEstimated` in their data.

### Error (written to stderr)

```json
{
  "success": false,
  "error": "<message>",
  "message": "<message>",
  "code": "USAGE_ERROR | NOT_FOUND | API_ERROR | NETWORK_ERROR | AUTH_ERROR | ERROR",
  "exitCode": 0 | 1 | 2 | 3 | 4 | 5 | 6,
  "suggestion": "<actionable next step>",
  "retryWith": ["<command or action>"],
  "recoverable": true,
  "retryable": true | false
}
```

| Exit code | Meaning               |
| --------- | --------------------- |
| 0         | success               |
| 1         | generic error         |
| 2         | usage error (bad arg) |
| 3         | not found             |
| 4         | auth failure          |
| 5         | API error             |
| 6         | network error         |

## CLI ↔ MCP tool name mapping

`@vibeframe/mcp-server` is generated from the CLI/tool manifest, not
from this markdown file. The common naming convention is:

```
Rule 1.  vibe <group> <leaf>   →  <group>_<leaf>      (snake_case)
         e.g. vibe edit silence-cut → edit_silence_cut

Rule 2.  Manifest-only helpers may expose filesystem/project/media
         operations that do not have a 1:1 top-level CLI command.

Rule 3.  Interactive diagnostics and local setup commands may remain
         CLI-only. Use MCP tools/list or the manifest as the source of
         truth for exact availability.
```

## Commands

### Top-level commands

#### `vibe assemble`

Mux a scene project's audio onto a rendered video, or crossfade-cut its generated clips (--footage)

Product surface: `advanced`
Note: Standalone audio-mux stage; `render` does this automatically.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Video project directory
- `video` _(string)_ _(default: `"preview.mp4"`)_ - Rendered video to add audio to (default: preview.mp4)
- `root` _(string)_ _(default: `"index.html"`)_ - Root composition file
- `format` _(string)_ _(default: `"mp4"`)_ - Output container: mp4|webm|mov
- `footage` _(boolean)_ - Assemble assets/video-<beat>.mp4 clips into one cinematic cut (no HTML render)
- `output` _(string)_ - Footage-cut output path (default: renders/footage.mp4)
- `transition` _(number)_ _(default: `0.5`)_ - Footage crossfade length in seconds
- `fade` _(number)_ _(default: `0.6`)_ - Footage fade-from/to-black length in seconds
- `music` _(string)_ - Footage music bed: a file path or "none" (default: auto-detect assets/music\*)
- `musicVolume` _(string)_ _(default: `"0.35"`)_ - Footage music-bed volume before ducking (0-1)
- `finish` _(boolean)_ - Footage cinematic finish: vignette + film grain before the fades
- `dryRun` _(boolean)_ - Preview parameters without muxing

#### `vibe build`

Build a VibeFrame video project from STORYBOARD.md

Product surface: `public`
Note: Primary storyboard-to-video build engine.

Cost tier: `very-high`

**Parameters:**

- `project-dir` _(string)_ - Video project directory
- `stage` _(string)_ _(default: `"all"`)_ - Build stage: assets|transcript|compose|sync|render|all
- `beat` _(string)_ - Beats to work on: ids separated by commas, or a range first..last in storyboard order (e.g. hook,b3..b5)
- `mode` _(string)_ _(default: `"auto"`)_ - Retained for compatibility; scene HTML is always authored by your host agent unless --composer template is set
- `composer` _(string)_ - Set to `template` for the deterministic AI-video composer (concat bg + lower-thirds, no model) or `footage` for the crossfade footage cut (clips + narration + music, no HTML render). Omit to let the host agent author each scene.
- `maxCost` _(number)_ - USD cap: refuse when the estimate is over it, and stop submitting once the next paid call would cross it (default: build.maxCostUsd in vibe.config.json)
- `skipNarration` _(boolean)_ - Don't dispatch TTS even when beats declare narration cues
- `skipBackdrop` _(boolean)_ - Don't dispatch image-gen even when beats declare backdrop cues
- `skipVideo` _(boolean)_ - Don't dispatch video generation even when beats declare video cues
- `skipKeyframe` _(boolean)_ - Don't generate keyframe stills (review keyframes first with --skip-video, then build)
- `skipMusic` _(boolean)_ - Don't dispatch music generation even when beats declare music cues
- `skipTranscript` _(boolean)_ - Don't transcribe narration for word-sync (default: transcribe when narration + OpenAI key exist)
- `skipRender` _(boolean)_ - Compose only - don't render to MP4
- `tts` _(string)_ - TTS provider: auto|elevenlabs|gemini|openai|kokoro
- `voice` _(string)_ - Voice id
- `imageProvider` _(string)_ - Image provider: openai|gemini|grok
- `imageModel` _(string)_ - Image model for keyframes/backdrops/character sheets (gemini: flash|lite|pro, openai: gpt-image-2.5-sunburst|gpt-image-2.5-flare|gpt-image-2). Provider default when omitted.
- `videoProvider` _(string)_ - Video provider: seedance|grok|kling|runway|omni
- `tier` _(string)_ - Video tier from build.video in vibe.config.json: draft|final
- `videoModel` _(string)_ - Video model for every beat (catalog ID or alias, e.g. lite); a beat's videoModel cue wins
- `resolution` _(string)_ - Video resolution for every beat (e.g. 480p, 720p); a beat's resolution cue wins
- `videoConcurrency` _(number)_ - Clips to run at once (default build.video.concurrency, else 4)
- `videoWait` _(string)_ - Minutes to wait for each clip before reporting it pending (default 15; 0 submits and returns)
- `musicProvider` _(string)_ - Music provider: elevenlabs|replicate
- `quality` _(string)_ _(default: `"hd"`)_ - Image quality: standard|hd
- `imageSize` _(string)_ _(default: `"1536x1024"`)_ - Image size: 1024x1024|1536x1024|1024x1536
- `force` _(boolean)_ - Remake assets that already exist: alone for all of them, or a list such as video or keyframe,video
- `dryRun` _(boolean)_ - Preview parameters without dispatching

`--dry-run --json` returns `data.plan.kind:"build-plan"`. `build --dry-run` and real `build` validate `STORYBOARD.md` before cost caps or provider dispatch, and invalid storyboards fail with `code:"STORYBOARD_VALIDATION_FAILED"` plus validate/revise `retryWith` commands.
Real `build` runs deterministic scene repair after compose and sync before render. JSON/build-report payloads include `providerResolution`, nested asset `sourcePath`, nested `composition` status/cache metadata, and `sceneRepair`; repair failures use `code:"SCENE_REPAIR_FAILED"` and `sceneRepair.retryWith`. `scene repair` also fixes root clip refs, root duration, and root narration audio wiring.
Asset-stage failures stop before compose/render and return `currentStage:"assets"` with `code:"ASSET_REFERENCE_INVALID"|"MISSING_API_KEY"|"ASSET_GENERATION_FAILED"`, `suggestion`, `recoverable:true`, and `retryWith`.
Compose failures return `code:"COMPOSE_FAILED"`; render failures return the render code or `code:"RENDER_FAILED"`. Both include `currentStage`, `suggestion`, `recoverable:true`, and `retryWith`.

#### `vibe completion`

Print a shell completion script for `vibe`

Product surface: `advanced`
Note: Shell ergonomics helper.

Cost tier: `free`

**Parameters:**

- `shell` _(string)_ **required** - Target shell: zsh | bash | fish

#### `vibe context`

Print CLI context/guidelines for AI agent integration

Product surface: `agent`
Note: Host-agent integration contract.

Cost tier: `free`

**Parameters:**

- `format` _(string)_ _(default: `"markdown"`)_ - Output format: markdown | json

#### `vibe demo`

Run sample edits on a test video (no API keys needed)

Product surface: `advanced`
Note: Smoke-test/demo helper, not a core workflow.

Cost tier: `free`

**Parameters:**

- `keep` _(boolean)_ - Keep demo output files after completion
- `json` _(boolean)_ - Output results as JSON

#### `vibe doctor`

Check system health and available commands

Product surface: `public`
Note: System and provider health check.

Cost tier: `free`

**Parameters:**

- `json` _(boolean)_ - Output in JSON format
- `verbose` _(boolean)_ - Show full report (every provider row, scene composer block, free-command list)
- `testKeys` _(boolean)_ - Make a lightweight authenticated request to each provider (validates configured keys; skips providers without a cheap test endpoint)

#### `vibe guide`

Step-by-step guide for a vibe workflow (universal /vibe-\* slash-command equivalent)

Product surface: `public`
Note: Workflow chooser and first-run guidance.

Cost tier: `free`

**Parameters:**

- `topic` _(string)_ - Guide topic: motion | scene | pipeline | architecture. Omit to list all.
- `list` _(boolean)_ - List available guides and exit

#### `vibe init`

Scaffold a VibeFrame project (video scene project or project-scope agent files)

Product surface: `public`
Note: Storyboard-to-video cold-start entrypoint.

Cost tier: `low`

**Parameters:**

- `project-dir` _(string)_ - Project directory (defaults to cwd)
- `type` _(string)_ _(default: `"scene"`)_ - Project type: scene (video project) | agent (agent files only)
- `profile` _(string)_ _(minimal \| agent \| full)_ _(default: `"agent"`)_ - Scene profile: minimal (storyboard/design only), agent (recommended), full (render scaffold upfront)
- `from` _(string)_ - Draft STORYBOARD.md and DESIGN.md from a brief string or text/markdown file. Uses the composer model when ANTHROPIC/GOOGLE/OPENAI_API_KEY is set (low cost); otherwise writes an offline skeleton
- `offline` _(boolean)_ - With --from, write the offline skeleton only (no model call)
- `ratio` _(string)_ _(16:9 \| 9:16 \| 1:1 \| 4:5)_ _(default: `"16:9"`)_ - Scene aspect ratio: 16:9, 9:16, 1:1, 4:5
- `duration` _(number)_ _(default: `10`)_ - Default scene/root duration in seconds
- `visualStyle` _(string)_ - Seed scene DESIGN.md from a named style
- `kind` _(string)_ _(default: `"cinema"`)_ - Project kind: cinema | story | aivideo | product | motion (drives pipeline stages + default composer)
- `agent` _(string)_ _(default: `"auto"`)_ - Agent target: claude-code | codex | cursor | aider | gemini-cli | opencode | all | auto
- `mcp` _(boolean)_ - Also write project-scoped MCP config for Codex/Claude Code/Cursor
- `force` _(boolean)_ - Overwrite existing files instead of skipping
- `dryRun` _(boolean)_ - Print the file list without writing anything

#### `vibe plan`

Read STORYBOARD.md and show build plan, costs, missing cues, and provider needs

Product surface: `public`
Note: Storyboard-to-video planning contract.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Video project directory
- `stage` _(string)_ _(default: `"all"`)_ - Stage to plan: assets|transcript|compose|sync|render|all
- `beat` _(string)_ - Beats to work on: ids separated by commas, or a range first..last in storyboard order (e.g. hook,b3..b5)
- `mode` _(string)_ _(default: `"auto"`)_ - Build mode: agent|batch|auto
- `skipNarration` _(boolean)_ - Don't include narration generation in the plan
- `skipBackdrop` _(boolean)_ - Don't include backdrop image generation in the plan
- `skipVideo` _(boolean)_ - Don't include video generation in the plan
- `skipMusic` _(boolean)_ - Don't include music generation in the plan
- `tts` _(string)_ - TTS provider: auto|elevenlabs|gemini|openai|kokoro
- `voice` _(string)_ - Voice id
- `imageProvider` _(string)_ - Image provider: openai|gemini|grok
- `videoProvider` _(string)_ - Video provider: seedance|grok|kling|runway|omni
- `tier` _(string)_ - Video tier from build.video in vibe.config.json: draft|final
- `videoModel` _(string)_ - Video model for every beat (catalog ID or alias, e.g. lite); a beat's videoModel cue wins
- `resolution` _(string)_ - Video resolution for every beat (e.g. 480p, 720p); a beat's resolution cue wins
- `musicProvider` _(string)_ - Music provider: elevenlabs|replicate
- `quality` _(string)_ - Image quality: standard|hd
- `imageSize` _(string)_ - Image size: 1024x1024|1536x1024|1024x1536
- `composer` _(string)_ - Deterministic composer the build will run: template|footage. Omit it when your host agent authors each scene.
- `force` _(boolean)_ - Remake assets that already exist: alone for all of them, or a list such as video or keyframe,video
- `maxCost` _(number)_ - Fail if estimated cost exceeds this USD cap

JSON payload: `data.kind` is `"build-plan"` and includes `schemaVersion:"1"`, `status:"ready"|"invalid"`, `summary`, `providerResolution`, cache-aware asset plans, asset reference metadata, `validation`, `retryWith`, and `nextCommands`. Invalid storyboards exit non-zero with `code:"STORYBOARD_VALIDATION_FAILED"`.

#### `vibe preview`

Cheap draft render for a quick visual check before the full `vibe render`

Product surface: `public`
Note: Cheap draft pre-render check.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Video project directory
- `output` _(string)_ - Output file (default: preview.mp4 in the project dir)
- `root` _(string)_ _(default: `"index.html"`)_ - Root composition file
- `beat` _(string)_ - Preview only one storyboard beat using a temporary root
- `fps` _(number)_ _(default: `24`)_ - Frames per second: 24|30|60
- `quality` _(string)_ _(default: `"draft"`)_ - Quality preset: draft|standard|high
- `format` _(string)_ _(default: `"mp4"`)_ - Output container: mp4|webm|mov
- `workers` _(number)_ _(default: `1`)_ - Capture workers (1-16, default 1)
- `open` _(boolean)_ - Open the preview in the OS default app after render
- `reveal` _(boolean)_ - Reveal the preview in Finder/file manager after render
- `dryRun` _(boolean)_ - Preview parameters without rendering

#### `vibe render`

Render a VibeFrame video project to MP4/WebM/MOV

Product surface: `public`
Note: Project render entrypoint.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Video project directory
- `output` _(string)_ - Output file (default: renders/<name>-<timestamp>.<format>)
- `out` _(string)_ - (deprecated) alias for --output
- `root` _(string)_ _(default: `"index.html"`)_ - Root composition file
- `beat` _(string)_ - Render only one storyboard beat using a temporary root
- `fps` _(number)_ _(default: `30`)_ - Frames per second: 24|30|60
- `quality` _(string)_ _(default: `"standard"`)_ - Quality preset: draft|standard|high
- `format` _(string)_ _(default: `"mp4"`)_ - Output container: mp4|webm|mov
- `workers` _(number)_ _(default: `1`)_ - Capture workers (1-16, default 1)
- `open` _(boolean)_ - Open the rendered video in the OS default app after render
- `reveal` _(boolean)_ - Reveal the rendered video in Finder/file manager after render
- `silent` _(boolean)_ - Emit silent video (skip audio mux); add audio later with `vibe assemble`
- `dryRun` _(boolean)_ - Preview parameters without rendering

#### `vibe run`

Execute a YAML video pipeline (Video as Code)

Product surface: `agent`
Note: Automation surface for YAML pipelines.

Cost tier: `very-high`

**Parameters:**

- `pipeline` _(string)_ **required** - Path to pipeline YAML file
- `output` _(string)_ - Output directory for step results
- `dryRun` _(boolean)_ - Validate and show execution plan without running
- `resume` _(boolean)_ - Resume from last checkpoint (skip completed steps)
- `failFast` _(boolean)_ - Stop on first failed step (default: continue)
- `budgetUsd` _(number)_ - Abort if upper-bound cost estimate exceeds this USD amount
- `budgetTokens` _(number)_ - Abort if provider token usage exceeds this count
- `maxErrors` _(number)_ - Abort if failed step count exceeds this
- `effort` _(string)_ - LLM effort level: low|medium|high|xhigh (Opus 4.7)
- `input` _(string)_ - Workflow files: an input as name=value (repeatable), coerced to its declared type
- `runId` _(string)_ - Workflow files: the run --resume continues (default: the newest run of the file in this directory)
- `stateDir` _(string)_ - Workflow files: Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `json` _(boolean)_ - Output results as JSON

#### `vibe setup`

Configure VibeFrame provider keys

Product surface: `public`
Note: Initial configuration helper.

Cost tier: `free`

**Parameters:**

- `reset` _(boolean)_ - Reset configuration to defaults
- `full` _(boolean)_ - Run full setup with all optional providers
- `show` _(boolean)_ - Show current configuration (for debugging)
- `verbose` _(boolean)_ - With --show: include unset providers + Resolution order + Defaults block
- `claudeCode` _(boolean)_ - Show Claude Code integration guide
- `yes` _(boolean)_ - Non-interactive: write config without prompting (CI / devcontainer)
- `importEnv` _(boolean)_ - Promote API keys from .env / shell env into config.yaml
- `test` _(boolean)_ - After save, live-test each configured key (exits 7 if any FAIL)
- `scope` _(string)_ _(default: `"user"`)_ - Where to save: 'user' (~/.vibeframe/config.yaml, shared) or 'project' (./.vibeframe/config.yaml, gitignored, this project only)

### `generate`

#### `vibe generate image`

Generate image using AI (OpenAI GPT Image, Gemini, or Grok)

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `prompt` _(string)_ - Image description prompt (interactive if omitted)
- `provider` _(string)_ _(openai \| gemini \| grok)_ - Provider: openai (default when OPENAI_API_KEY set), gemini, grok
- `apiKey` _(string)_ - API key (or set env: OPENAI_API_KEY, GOOGLE_API_KEY, XAI_API_KEY)
- `output` _(string)_ - Output file path (default: image.png, or the next free image-N.png)
- `ratio` _(string)_ _(default: `"1:1"`)_ - Aspect ratio: 1:1, 16:9, 9:16, 4:3, 3:4, ... (OpenAI maps it to its nearest size)
- `size` _(string)_ - Explicit OpenAI size: 1024x1024, 1536x1024, 1024x1536 (overrides --ratio)
- `quality` _(string)_ _(low \| medium \| high)_ - Quality: low, medium, high (OpenAI and Grok; standard/hd still accepted)
- `resolution` _(string)_ - Gemini 1K/2K/4K (512px on 3.1 Flash, Lite 1K only) or Grok 1k/2k
- `count` _(number)_ _(default: `1`)_ - Number of images to generate
- `model` _(string)_ - Model. OpenAI: 2.5 (default), flare, 2. Gemini: flash (default), lite, pro. Grok: pro
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate motion`

Advanced: generate standalone motion graphics using Claude + Remotion

Product surface: `advanced`
Replacement: `vibe edit motion-overlay or vibe build --stage compose`
Note: Standalone motion generation is a power primitive.

Cost tier: `high`

**Parameters:**

- `description` _(string)_ **required** - Natural language description of the motion graphic
- `apiKey` _(string)_ - Anthropic API key (or set ANTHROPIC_API_KEY env)
- `output` _(string)_ _(default: `"motion.tsx"`)_ - Output file path
- `duration` _(number)_ _(default: `5`)_ - Duration in seconds
- `width` _(number)_ _(default: `1920`)_ - Width in pixels
- `height` _(number)_ _(default: `1080`)_ - Height in pixels
- `fps` _(number)_ _(default: `30`)_ - Frame rate
- `style` _(string)_ _(minimal \| corporate \| playful \| cinematic)_ - Style preset: minimal, corporate, playful, cinematic
- `render` _(boolean)_ - Render the generated code with Remotion (output .webm)
- `video` _(string)_ - Base video to composite the motion graphic onto
- `image` _(string)_ - Image to analyze with Gemini - color/mood fed into Claude prompt
- `understand` _(string)_ _(default: `"auto"`)_ - Analyze --video with Gemini before generating motion: auto, off, required
- `understandingPrompt` _(string)_ - Custom prompt for --video understanding
- `fromTsx` _(string)_ - Refine an existing TSX file instead of generating from scratch
- `model` _(string)_ _(default: `"sonnet"`)_ - LLM model: sonnet (default), opus, gemini, gemini-3.1-pro, or another Claude or Gemini model alias
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate music`

Generate background music from a text prompt (ElevenLabs or Replicate MusicGen)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `prompt` _(string)_ **required** - Description of the music to generate
- `provider` _(string)_ _(elevenlabs \| replicate)_ _(default: `"elevenlabs"`)_ - Provider: elevenlabs (default, up to 10min), replicate (MusicGen, max 30s)
- `apiKey` _(string)_ - API key (or set ELEVENLABS_API_KEY / REPLICATE_API_TOKEN env)
- `duration` _(number)_ _(default: `8`)_ - Duration in seconds (elevenlabs: 3-600, replicate: 1-30)
- `instrumental` _(boolean)_ - Force instrumental music, no vocals (ElevenLabs only)
- `melody` _(string)_ - Reference melody audio file for conditioning (Replicate only)
- `model` _(string)_ _(large \| stereo-large \| melody-large \| stereo-melody-large)_ _(default: `"stereo-large"`)_ - Model variant (Replicate only): large, stereo-large, melody-large, stereo-melody-large
- `output` _(string)_ _(default: `"music.mp3"`)_ - Output audio file path
- `noWait` _(boolean)_ - Don't wait for generation to complete (Replicate async mode)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate narration`

Generate narration from text (ElevenLabs, Gemini, OpenAI, or local Kokoro)

Product surface: `public`
Note: Product-facing TTS command.

Cost tier: `low`

**Parameters:**

- `text` _(string)_ - Narration text (interactive if omitted)
- `provider` _(string)_ _(default: `"auto"`)_ - auto (default: the first of ElevenLabs, Gemini, OpenAI with a key, else local Kokoro), elevenlabs, gemini, openai, kokoro
- `apiKey` _(string)_ - API key for the chosen provider
- `output` _(string)_ - Output audio file path (default: narration.mp3, or .wav for Gemini and Kokoro)
- `voice` _(string)_ - Voice: ElevenLabs name or ID (default Rachel), Gemini voice (default Kore), OpenAI voice (default marin), Kokoro voice (default af_heart)
- `model` _(string)_ - Model: ElevenLabs v3 (default), multilingual, flash; Gemini flash (default), lite; OpenAI gpt-4o-mini-tts, tts-1
- `speed` _(number)_ - Speaking speed multiplier
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate sound-effect`

Generate sound effect using ElevenLabs

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `prompt` _(string)_ **required** - Description of the sound effect
- `apiKey` _(string)_ - ElevenLabs API key (or set ELEVENLABS_API_KEY env)
- `output` _(string)_ _(default: `"sound-effect.mp3"`)_ - Output audio file path
- `duration` _(number)_ - Duration in seconds (0.5-30, default: auto)
- `promptInfluence` _(string)_ - Prompt influence (0-1, default: 0.3)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate thumbnail`

Generate video thumbnail (OpenAI image) or extract best frame from video (Gemini)

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `description` _(string)_ - Thumbnail description (for image generation)
- `apiKey` _(string)_ - API key (OpenAI for generation, Google for best-frame)
- `output` _(string)_ - Output file path (default: thumbnail.png or the next free thumbnail-N.png; <video>-thumbnail.png with --best-frame)
- `style` _(string)_ _(youtube \| instagram \| tiktok \| twitter)_ - Platform style: youtube, instagram, tiktok, twitter
- `bestFrame` _(string)_ - Extract best thumbnail frame from video using Gemini AI
- `prompt` _(string)_ - Custom prompt for best-frame analysis
- `model` _(string)_ _(default: `"flash"`)_ - Gemini model: flash/latest/flash-3.8/gemini: Gemini 3.8 Flash (default); flash-3.6: Gemini 3.6 Flash; flash-3: Gemini 3 Flash (preview); argon: Gemini 4 Argon; pro/pro-3.1/3.1-pro/gemini-3.1-pro: Gemini 3.1 Pro (preview); or a full gemini-\* model ID

#### `vibe generate video`

Generate video using AI (Seedance, Grok, Kling, Runway, or Gemini Omni)

Product surface: `public`

Cost tier: `very-high`

**Parameters:**

- `prompt` _(string)_ - Text prompt describing the video (interactive if omitted)
- `provider` _(string)_ _(seedance \| grok \| kling \| runway \| omni)_ - Provider: seedance (ByteDance Seedance 2.0 via fal.ai), grok, kling, runway, omni (Gemini Omni 1.1 Flash)
- `apiKey` _(string)_ - API key (or set FAL_API_KEY / XAI_API_KEY / RUNWAY_API_SECRET / KLING_API_KEY / GOOGLE_API_KEY env)
- `output` _(string)_ - Output file path (default: video.mp4, or the next free video-N.mp4)
- `image` _(string)_ - Reference image for image-to-video
- `duration` _(number)_ _(default: `5`)_ - Duration in seconds. Seedance accepts 4-15; Kling: v3 3-15 s, 4.0 3-30 s, 3.0-turbo 3-15 s, v2.6 5 or 10 s, v2.5-turbo 5 or 10 s.
- `ratio` _(string)_ _(16:9 \| 9:16 \| 1:1)_ - Aspect ratio: 16:9, 9:16, or 1:1 (auto-detected from image if omitted)
- `seed` _(number)_ - Random seed for reproducibility (Runway only)
- `mode` _(string)_ _(default: `"std"`)_ - Generation mode: std (720p) or pro (1080p) (Kling only; --resolution wins)
- `seedanceModel` _(string)_ _(default: `"quality"`)_ - Seedance variant: quality (2.0), fast, or 2.5 (fal.ai only)
- `grokModel` _(string)_ _(default: `"1.5"`)_ - Grok video model: 1.5 (default), lite, classic
- `klingModel` _(string)_ _(default: `"v3"`)_ - Kling model: v3 (default), 4.0, 3.0-turbo, v2.6, v2.5-turbo
- `negative` _(string)_ - Negative prompt - what to avoid (Seedance/Kling)
- `resolution` _(string)_ - Video resolution: 480p, 720p, 1080p, or 4k depending on provider
- `lastFrame` _(string)_ - Ending frame image for Seedance or Kling 4.0 (same as --end-image)
- `endImage` _(string)_ - Ending frame image for image-to-video (Seedance, Kling 4.0)
- `refImages` _(string)_ - Reference images for Seedance reference-to-video
- `refVideos` _(string)_ - Reference videos for Seedance reference-to-video
- `refAudio` _(string)_ - Reference audio for Seedance reference-to-video
- `noGenerateAudio` _(boolean)_ - Disable native audio when the provider supports it
- `runwayModel` _(string)_ _(default: `"gen4.5"`)_ - Runway model: gen4.5 (default, text+image-to-video), gen4_turbo (image-to-video only)
- `noWait` _(boolean)_ - Start generation and return task ID without waiting
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe generate video-cancel`

Cancel video generation (Runway, Seedance, Gemini Omni)

Product surface: `advanced`
Note: Provider lifecycle control.

Cost tier: `free`

**Parameters:**

- `task-id` _(string)_ **required** - Task ID to cancel
- `provider` _(string)_ _(runway \| seedance \| omni)_ _(default: `"runway"`)_ - Provider: runway, seedance, omni
- `apiKey` _(string)_ - API key for the provider

#### `vibe generate video-extend`

Extend a generated video from its last frame (Kling, Grok, Gemini Omni)

Product surface: `advanced`
Note: Provider lifecycle control.

Cost tier: `very-high`

**Parameters:**

- `task-id` _(string)_ **required** - Task ID the generation returned
- `provider` _(string)_ _(kling \| grok \| omni)_ _(default: `"kling"`)_ - Provider: kling, grok, omni
- `apiKey` _(string)_ - API key for the provider
- `output` _(string)_ - Output file path (default: video-extended.mp4, or the next free video-extended-N.mp4)
- `prompt` _(string)_ - Continuation prompt
- `duration` _(number)_ _(default: `5`)_ - Seconds to add: 5 or 10 (Kling), 2-10 (Grok); Omni picks its own
- `negative` _(string)_ - Negative prompt (what to avoid, Kling only)
- `noWait` _(boolean)_ - Start extension and return task ID without waiting
- `dryRun` _(boolean)_ - Preview parameters without executing

### `edit`

#### `vibe edit caption`

Transcribe and burn styled captions onto video (Scribe or Whisper + FFmpeg)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path (default: <name>-captioned.<ext>)
- `style` _(string)_ _(minimal \| bold \| outline \| karaoke)_ _(default: `"bold"`)_ - Caption style: minimal, bold, outline, karaoke (default: bold)
- `fontSize` _(number)_ - Override auto-calculated font size
- `color` _(string)_ _(default: `"white"`)_ - Font color (default: white)
- `language` _(string)_ - Language code for transcription (e.g., en, ko)
- `position` _(string)_ _(top \| center \| bottom)_ _(default: `"bottom"`)_ - Caption position: top, center, bottom (default: bottom)
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `apiKey` _(string)_ - API key for --stt (with auto, an OpenAI key); or set ELEVENLABS_API_KEY / OPENAI_API_KEY
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit fade`

Apply fade in/out effects to video (FFmpeg only, no API key needed)

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path (default: <name>-faded.<ext>)
- `fadeIn` _(number)_ _(default: `1`)_ - Fade-in duration in seconds (default: 1)
- `fadeOut` _(number)_ _(default: `1`)_ - Fade-out duration in seconds (default: 1)
- `audioOnly` _(boolean)_ - Apply fade to audio only (video stream copied)
- `videoOnly` _(boolean)_ - Apply fade to video only (audio stream copied)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit grade`

Apply AI-generated color grading (Claude + FFmpeg)

Product surface: `advanced`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `style` _(string)_ - Style description (e.g., 'cinematic warm')
- `preset` _(string)_ - Built-in preset: film-noir, vintage, cinematic-warm, cool-tones, high-contrast, pastel, cyberpunk, horror
- `output` _(string)_ - Output video file path
- `analyzeOnly` _(boolean)_ - Show filter without applying
- `apiKey` _(string)_ - Anthropic API key (or set ANTHROPIC_API_KEY env)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit image`

Edit image(s) using AI (Gemini, OpenAI, or Grok)

Product surface: `advanced`

Cost tier: `high`

**Parameters:**

- `images` _(array)_ **required** - Input image file(s) followed by edit prompt
- `provider` _(string)_ _(gemini \| openai \| grok)_ _(default: `"gemini"`)_ - Provider: gemini (default), openai, grok
- `apiKey` _(string)_ - API key (or set env variable)
- `output` _(string)_ _(default: `"edited.png"`)_ - Output file path
- `model` _(string)_ - Model: flash (default), lite, pro (Gemini); 2.5, flare, 2 (OpenAI); pro (Grok)
- `ratio` _(string)_ - Output aspect ratio
- `size` _(string)_ - Resolution: 1K, 2K, 4K (Gemini; lite renders 1K only)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit interpolate`

Create slow motion with frame interpolation (FFmpeg)

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path
- `factor` _(number)_ _(2 \| 4 \| 8)_ _(default: `2`)_ - Slow motion factor: 2, 4, or 8
- `fps` _(number)_ - Target output FPS
- `mode` _(string)_ _(default: `"quality"`)_ - Speed/quality tradeoff: fast or quality
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit jump-cut`

Remove filler words (um, uh, like, etc.) from video using word-level timestamps (Scribe or Whisper)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path (default: <name>-jumpcut.<ext>)
- `fillers` _(string)_ - Comma-separated filler words to detect
- `padding` _(number)_ _(default: `0.05`)_ - Padding around cuts in seconds (default: 0.05)
- `language` _(string)_ - Language code for transcription (e.g., en, ko)
- `analyzeOnly` _(boolean)_ - Only detect fillers, don't cut
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `apiKey` _(string)_ - API key for --stt (with auto, an OpenAI key); or set ELEVENLABS_API_KEY / OPENAI_API_KEY
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit motion-overlay`

Apply designed motion graphics overlays to an existing video

Product surface: `advanced`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `description` _(string)_ - Motion overlay description (omit when using --asset)
- `asset` _(string)_ - User-provided .json/.lottie animation to overlay
- `output` _(string)_ - Output video file path
- `duration` _(number)_ - Overlay/render duration in seconds
- `start` _(number)_ _(default: `0`)_ - Overlay start time in seconds
- `style` _(string)_ - Style preset for generated overlays: minimal, corporate, playful, cinematic
- `model` _(string)_ _(default: `"sonnet"`)_ - LLM model for generated overlays: sonnet (default), opus, gemini, gemini-3.1-pro, or another Claude or Gemini model alias
- `understand` _(string)_ _(default: `"auto"`)_ - Analyze video before generated overlay: auto, off, required
- `understandingPrompt` _(string)_ - Custom prompt for video understanding
- `position` _(string)_ _(full \| center \| top-left \| top-right \| bottom-left \| bottom-right)_ _(default: `"full"`)_ - Lottie position: full, center, top-left, top-right, bottom-left, bottom-right
- `scale` _(number)_ - Lottie overlay scale (0.01-2)
- `opacity` _(number)_ _(default: `1`)_ - Lottie overlay opacity (0-1)
- `loop` _(boolean)_ _(default: `true`)_ - Loop Lottie overlay
- `noLoop` _(boolean)_ - Do not loop Lottie overlay
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit noise-reduce`

Remove background noise from audio/video using FFmpeg (no API key needed)

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `input` _(string)_ **required** - Audio or video file path
- `output` _(string)_ - Output file path (default: <name>-denoised.<ext>)
- `strength` _(string)_ _(low \| medium \| high)_ _(default: `"medium"`)_ - Noise reduction strength: low, medium, high (default: medium)
- `noiseFloor` _(number)_ - Custom noise floor in dB (overrides strength preset)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit reframe`

Reframe video to a different aspect ratio (Claude Vision + FFmpeg; --focus center is free)

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `aspect` _(string)_ _(9:16 \| 1:1 \| 4:5)_ _(default: `"9:16"`)_ - Target aspect ratio: 9:16, 1:1, 4:5
- `focus` _(string)_ _(auto \| face \| center \| action)_ _(default: `"auto"`)_ - Focus mode: auto, face, center, action (center is a free FFmpeg crop; the others use Claude Vision)
- `output` _(string)_ - Output video file path
- `analyzeOnly` _(boolean)_ - Show crop regions without applying
- `keyframes` _(string)_ - Export keyframes to JSON file
- `apiKey` _(string)_ - Anthropic API key (or set ANTHROPIC_API_KEY env)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit silence-cut`

Remove silent segments from video (FFmpeg default, or Gemini for smart detection)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path (default: <name>-cut.<ext>)
- `noise` _(number)_ _(default: `-30`)_ - Silence threshold in dB (default: -30)
- `minDuration` _(number)_ _(default: `0.5`)_ - Minimum silence duration to cut (default: 0.5)
- `padding` _(number)_ _(default: `0.1`)_ - Padding around non-silent segments (default: 0.1)
- `analyzeOnly` _(boolean)_ - (deprecated - use `vibe detect silence`) Only detect silence, don't cut
- `useGemini` _(boolean)_ - Use Gemini Video Understanding for context-aware silence detection
- `model` _(string)_ - Gemini model (default: flash)
- `lowRes` _(boolean)_ - Low resolution mode for longer videos (Gemini only)
- `apiKey` _(string)_ - Google API key override (or set GOOGLE_API_KEY env)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit speed-ramp`

Apply content-aware speed ramping (Scribe or Whisper + Claude + FFmpeg)

Product surface: `advanced`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output video file path
- `style` _(string)_ _(dramatic \| smooth \| action)_ _(default: `"dramatic"`)_ - Style: dramatic, smooth, action
- `minSpeed` _(string)_ _(default: `"0.25"`)_ - Minimum speed factor
- `maxSpeed` _(string)_ _(default: `"4.0"`)_ - Maximum speed factor
- `analyzeOnly` _(boolean)_ - Show keyframes without applying
- `language` _(string)_ - Language code for transcription
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `apiKey` _(string)_ - Anthropic API key (or set ANTHROPIC_API_KEY env)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit text-overlay`

Apply simple static text burn-in to video (FFmpeg drawtext)

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `text` _(string)_ - Text lines to overlay (repeat for multiple)
- `style` _(string)_ _(lower-third \| center-bold \| subtitle \| minimal)_ _(default: `"lower-third"`)_ - Overlay style: lower-third, center-bold, subtitle, minimal
- `fontSize` _(string)_ - Font size in pixels (auto-calculated if omitted)
- `fontColor` _(string)_ _(default: `"white"`)_ - Font color (default: white)
- `fade` _(number)_ _(default: `0.3`)_ - Fade in/out duration in seconds
- `start` _(number)_ _(default: `0`)_ - Start time in seconds
- `end` _(number)_ - End time in seconds (default: video duration)
- `output` _(string)_ - Output video file path
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit translate-srt`

Translate SRT subtitle file to another language (Claude or OpenAI)

Product surface: `advanced`

Cost tier: `low`

**Parameters:**

- `srt` _(string)_ **required** - SRT file path
- `target` _(string)_ - Target language (e.g., ko, es, fr, ja, zh)
- `output` _(string)_ - Output file path (default: <name>-<target>.srt)
- `provider` _(string)_ _(claude \| openai)_ _(default: `"claude"`)_ - Translation provider: claude, openai (default: claude)
- `source` _(string)_ - Source language (auto-detected if omitted)
- `apiKey` _(string)_ - API key (or set ANTHROPIC_API_KEY / OPENAI_API_KEY env)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe edit upscale`

Upscale video resolution (FFmpeg Lanczos, free)

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file path
- `scale` _(string)_ _(default: `"2"`)_ - Scale factor: 2 or 4
- `ffmpeg` _(boolean)_ - (deprecated) no-op: FFmpeg is the only upscale engine
- `dryRun` _(boolean)_ - Preview parameters without executing

### `inspect`

#### `vibe inspect media`

Analyze any media: images, videos, or YouTube URLs using Gemini

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `source` _(string)_ **required** - Image/video file path, image URL, or YouTube URL
- `prompt` _(string)_ **required** - Analysis prompt (e.g., 'Describe this image', 'Summarize this video')
- `apiKey` _(string)_ - Google API key (or set GOOGLE_API_KEY env)
- `model` _(string)_ _(default: `"flash"`)_ - Model: flash/latest/flash-3.8/gemini: Gemini 3.8 Flash (default); flash-3.6: Gemini 3.6 Flash; flash-3: Gemini 3 Flash (preview); argon: Gemini 4 Argon; pro/pro-3.1/3.1-pro/gemini-3.1-pro: Gemini 3.1 Pro (preview); or a full gemini-\* model ID
- `fps` _(number)_ - Frames per second for video (default: 1)
- `start` _(number)_ - Start offset in seconds (video only)
- `end` _(number)_ - End offset in seconds (video only)
- `lowRes` _(boolean)_ - Use low resolution mode (fewer tokens)
- `verbose` _(boolean)_ - Show token usage
- `fields` _(string)_ - Comma-separated fields to include in output (e.g., response,model)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe inspect project`

Inspect project completeness, storyboard validity, scene lint, and asset references

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - VibeFrame project directory
- `beat` _(string)_ - Inspect only one storyboard beat where beat-scoped checks apply
- `output` _(string)_ - Write review report to this path (default: <project>/review-report.json)
- `noReport` _(boolean)_ - Do not write review-report.json

`review-report.json` payload uses `kind:"review"`, `mode:"project"`, `summary`, `sourceReports`, `nextActions`, `retryWith`, and issue-level `fixOwner:"vibe"|"host-agent"`. Command output keeps `data.kind:"project"`.

#### `vibe inspect render`

Inspect a rendered project video with local checks and optional Gemini review

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `project-dir` _(string)_ - VibeFrame project directory
- `cheap` _(boolean)_ - Run local checks only (default; no AI/API calls)
- `ai` _(boolean)_ - Also run Gemini video review and merge findings into review-report.json
- `model` _(string)_ _(default: `"flash"`)_ - Gemini model for --ai: flash/latest/flash-3.8/gemini: Gemini 3.8 Flash (default); flash-3.6: Gemini 3.6 Flash; flash-3: Gemini 3 Flash (preview); argon: Gemini 4 Argon; pro/pro-3.1/3.1-pro/gemini-3.1-pro: Gemini 3.1 Pro (preview); or a full gemini-\* model ID
- `beat` _(string)_ - Inspect a render for one storyboard beat
- `video` _(string)_ - Rendered video path. Defaults to build-report outputPath or latest renders/\* video.
- `output` _(string)_ - Write review report to this path (default: <project>/review-report.json)
- `noReport` _(boolean)_ - Do not write review-report.json
- `dryRun` _(boolean)_ - Preview parameters without probing video or calling Gemini

`review-report.json` payload uses `kind:"review"`, `mode:"render"`, `summary`, `sourceReports`, `nextActions`, `retryWith`, and issue-level `fixOwner:"vibe"|"host-agent"`. `--ai` maps Gemini findings to host-agent-owned issues.

### `audio`

#### `vibe audio clone-voice`

Clone a voice from audio samples using ElevenLabs (requires explicit consent)

Product surface: `advanced`
Note: Requires explicit user consent for voice cloning.

Cost tier: `low`

**Parameters:**

- `samples` _(array)_ - Audio sample files (1-25 files)
- `apiKey` _(string)_ - ElevenLabs API key (or set ELEVENLABS_API_KEY env)
- `name` _(string)_ - Voice name (required)
- `description` _(string)_ - Voice description
- `labels` _(string)_ - Labels as JSON (e.g., '{"accent": "american"}')
- `removeNoise` _(boolean)_ - Remove background noise from samples
- `list` _(boolean)_ - List all available voices
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe audio dub`

Dub audio/video to another language (transcribe, translate, TTS)

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `media` _(string)_ **required** - Input media file (video or audio)
- `language` _(string)_ - Target language code (e.g., es, ko, ja) (required)
- `source` _(string)_ - Source language code (default: auto-detect)
- `voice` _(string)_ - Voice for the TTS provider (ElevenLabs name/ID, Gemini voice, OpenAI voice, Kokoro voice)
- `tts` _(string)_ _(auto \| elevenlabs \| gemini \| openai \| kokoro)_ _(default: `"auto"`)_ - TTS provider: auto (default), elevenlabs, gemini, openai, kokoro
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `analyzeOnly` _(boolean)_ - Only analyze and show timing, don't generate audio
- `output` _(string)_ - Output file path
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe audio duck`

Auto-duck background music when voice is present (FFmpeg)

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `music` _(string)_ **required** - Background music file path
- `voice` _(string)_ - Voice/narration track (required)
- `output` _(string)_ - Output audio file path
- `threshold` _(number)_ _(default: `-30`)_ - Sidechain threshold in dB
- `ratio` _(string)_ _(default: `"3"`)_ - Compression ratio
- `attack` _(number)_ _(default: `20`)_ - Attack time in ms
- `release` _(number)_ _(default: `200`)_ - Release time in ms
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe audio isolate`

Isolate vocals from audio using ElevenLabs

Product surface: `advanced`

Cost tier: `low`

**Parameters:**

- `audio` _(string)_ **required** - Input audio file path
- `apiKey` _(string)_ - ElevenLabs API key (or set ELEVENLABS_API_KEY env)
- `output` _(string)_ _(default: `"vocals.mp3"`)_ - Output audio file path
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe audio list-voices`

List available ElevenLabs voices

Product surface: `advanced`
Note: Provider discovery helper.

Cost tier: `low`

**Parameters:**

- `apiKey` _(string)_ - ElevenLabs API key (or set ELEVENLABS_API_KEY env)

#### `vibe audio transcribe`

Transcribe audio (ElevenLabs Scribe or OpenAI Whisper)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `audio` _(string)_ **required** - Audio file path
- `provider` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `apiKey` _(string)_ - API key for --provider (with auto, an OpenAI key); or set ELEVENLABS_API_KEY / OPENAI_API_KEY
- `language` _(string)_ - Language code (e.g., en, ko)
- `output` _(string)_ - Output file path
- `format` _(string)_ _(json \| srt \| vtt)_ - Output format: json, srt, vtt (auto-detected from extension)
- `dryRun` _(boolean)_ - Show the provider and estimated cost without transcribing

### `remix`

#### `vibe remix animated-caption`

Add animated captions with word-by-word effects (Scribe or Whisper + Remotion/ASS)

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `style` _(string)_ _(default: `"highlight"`)_ - Style preset (default: highlight)
- `highlightColor` _(string)_ _(default: `"#FFFF00"`)_ - Active word highlight color
- `fontSize` _(string)_ - Font size (default: auto based on resolution)
- `position` _(string)_ _(top \| center \| bottom)_ _(default: `"bottom"`)_ - Caption position: top, center, bottom
- `wordsPerGroup` _(number)_ - Words shown at once (default: auto 3-5)
- `maxChars` _(number)_ - Max characters per group
- `language` _(string)_ - Transcription language hint
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `fast` _(boolean)_ - Use ASS/FFmpeg only (no Remotion, forces ASS tier styles)
- `output` _(string)_ - Output file path
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe remix auto-shorts`

Auto-generate shorts from long-form video

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `output` _(string)_ - Output file (single) or directory (multiple)
- `duration` _(number)_ _(default: `60`)_ - Target duration in seconds (15-60)
- `count` _(number)_ _(default: `1`)_ - Number of shorts to generate
- `aspect` _(string)_ _(9:16 \| 1:1)_ _(default: `"9:16"`)_ - Aspect ratio: 9:16, 1:1
- `outputDir` _(string)_ - Output directory for multiple shorts
- `addCaptions` _(boolean)_ - Add auto-generated captions (not implemented yet: ignored with a warning)
- `captionStyle` _(string)_ _(minimal \| bold \| animated)_ _(default: `"bold"`)_ - Caption style: minimal, bold, animated (not implemented yet)
- `analyzeOnly` _(boolean)_ - Show segments without generating
- `language` _(string)_ - Language code for transcription
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `useGemini` _(boolean)_ - Use Gemini Video Understanding for enhanced visual+audio analysis
- `lowRes` _(boolean)_ - Use low resolution mode for longer videos (Gemini only)
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe remix highlights`

Extract highlights from long-form video/audio content

Product surface: `public`

Cost tier: `high`

**Parameters:**

- `media` _(string)_ **required** - Video or audio file path
- `output` _(string)_ - Output JSON file with highlights
- `duration` _(number)_ _(default: `60`)_ - Target highlight reel duration
- `count` _(number)_ - Maximum number of highlights
- `threshold` _(number)_ _(default: `0.7`)_ - Confidence threshold (0-1)
- `criteria` _(string)_ _(default: `"all"`)_ - Selection criteria: emotional | informative | funny | all
- `language` _(string)_ - Language code for transcription (e.g., en, ko)
- `stt` _(string)_ _(auto \| elevenlabs \| openai)_ _(default: `"auto"`)_ - Transcription provider: auto (default: ElevenLabs Scribe if ELEVENLABS_API_KEY is set, else OpenAI Whisper), elevenlabs, openai
- `useGemini` _(boolean)_ - Use Gemini Video Understanding for enhanced visual+audio analysis
- `lowRes` _(boolean)_ - Use low resolution mode for longer videos (Gemini only)
- `dryRun` _(boolean)_ - Preview parameters without executing

### `scene`

#### `vibe scene add`

Add a new scene to a project: AI narration + image + per-scene HTML

Product surface: `advanced`

Cost tier: `high`

**Parameters:**

- `name` _(string)_ **required** - Scene name (slugified into the composition id)
- `style` _(string)_ _(simple \| announcement \| explainer \| kinetic-type \| product-shot)_ _(default: `"simple"`)_ - Style preset: simple, announcement, explainer, kinetic-type, product-shot
- `narration` _(string)_ - Narration text (or path to a .txt file). Drives TTS + scene duration.
- `narrationFile` _(string)_ - Existing narration audio file (.wav/.mp3). Skips TTS - useful with hyperframes tts, Mac say, or other external tools.
- `duration` _(number)_ - Explicit scene duration in seconds (overrides narration audio)
- `visuals` _(string)_ - Image prompt - generates assets/scene-<id>.png via the configured image provider
- `headline` _(string)_ - Visible headline (defaults to the humanised scene name)
- `kicker` _(string)_ - Small label above the headline (explainer / product-shot)
- `insertInto` _(string)_ _(default: `"index.html"`)_ - Root composition file to update
- `project` _(string)_ _(default: `"."`)_ - Project directory
- `noStoryboard` _(boolean)_ - Do not sync STORYBOARD.md; insert this scene directly into the root composition only
- `imageProvider` _(string)_ _(gemini \| openai \| grok)_ _(default: `"gemini"`)_ - Image provider: gemini, openai, grok
- `tts` _(string)_ _(auto \| elevenlabs \| gemini \| openai \| kokoro)_ _(default: `"auto"`)_ - TTS provider: auto, elevenlabs, gemini, openai, kokoro (default auto - ElevenLabs key > Google key > OpenAI key > Kokoro local)
- `voice` _(string)_ - Voice id (ElevenLabs name/id, Gemini voice like Kore, OpenAI voice like marin, or Kokoro id like af_heart)
- `noAudio` _(boolean)_ - Skip TTS even when --narration is provided (useful for tests/agent dry runs)
- `noImage` _(boolean)_ - Skip image generation even when --visuals is provided
- `noTranscribe` _(boolean)_ - Skip the word-level transcribe step (no transcript-<id>.json emitted)
- `transcribeLanguage` _(string)_ - BCP-47 language code passed to transcription (e.g. en, ko)
- `force` _(boolean)_ - Overwrite an existing compositions/scene-<id>.html
- `lottie` _(string)_ - Lottie animation file (.json/.lottie) to overlay on the scene
- `lottiePosition` _(string)_ _(full \| center \| top-left \| top-right \| bottom-left \| bottom-right)_ _(default: `"full"`)_ - Lottie position: full, center, top-left, top-right, bottom-left, bottom-right
- `lottieScale` _(number)_ - Lottie overlay scale (0.01-2)
- `lottieOpacity` _(number)_ _(default: `1`)_ - Lottie overlay opacity (0-1)
- `lottieNoLoop` _(boolean)_ - Do not loop the Lottie animation
- `dryRun` _(boolean)_ - Preview parameters without writing files or calling APIs

#### `vibe scene compose-prompts`

Emit the per-beat compose plan for the host agent to author HTML itself (no LLM call)

Product surface: `internal`
Note: Agent-mode build primitive; prefer vibe build --mode agent.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory containing STORYBOARD.md / DESIGN.md
- `beat` _(string)_ - Beats to work on: ids separated by commas, or a range first..last in storyboard order (e.g. hook,b3..b5)

#### `vibe scene install-skill`

Install the Hyperframes composition rules into a scene project by running upstream's installer (npx skills add heygen-com/hyperframes)

Product surface: `internal`
Note: Build/init installs the host-agent composition skill when needed.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory containing STORYBOARD.md / DESIGN.md
- `global` _(boolean)_ - Install at user level (~/.claude/skills) instead of into the project
- `force` _(boolean)_ - Reinstall even when the skill is already available
- `dryRun` _(boolean)_ - Print the command that would run without running it

#### `vibe scene lint`

Validate scene HTML against composition rules (in-process, no Chrome required)

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `root` _(string)_ - Project directory, or root composition file relative to --project
- `project` _(string)_ _(default: `"."`)_ - Project directory
- `fix` _(boolean)_ - Apply mechanical auto-fixes (currently: missing class="clip")

#### `vibe scene list-styles`

List vendored visual styles (or show one) for DESIGN.md seeding

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `name` _(string)_ - Style name to inspect (omit to list all)

#### `vibe scene repair`

Apply deterministic mechanical repairs to scene HTML

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `root` _(string)_ - Project directory, or root composition file relative to --project
- `project` _(string)_ _(default: `"."`)_ - Project directory
- `dryRun` _(boolean)_ - Preview repairs without writing files

#### `vibe scene submit`

Submit host-authored scene HTML for one beat: validates with the Hyperframes lint and writes compositions/scene-<id>.html on pass

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory containing STORYBOARD.md
- `beat` _(string)_ - Beat id from STORYBOARD.md (e.g. 'hook')
- `file` _(string)_ - Read the scene HTML from a file ('-' reads raw HTML from stdin)
- `html` _(string)_ - Scene HTML inline (mainly for the global --stdin JSON payload: {"html": "..."})
- `validateOnly` _(boolean)_ - Lint without writing the file

### `detect`

#### `vibe detect beats`

Detect beats in audio (for music sync)

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `audio` _(string)_ **required** - Audio file path
- `output` _(string)_ - Output JSON file with timestamps
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe detect scenes`

Detect scene changes in video

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `video` _(string)_ **required** - Video file path
- `threshold` _(number)_ _(default: `0.3`)_ - Scene change threshold (0-1)
- `output` _(string)_ - Output JSON file with timestamps
- `dryRun` _(boolean)_ - Preview parameters without executing

#### `vibe detect silence`

Detect silence in audio/video

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `media` _(string)_ **required** - Media file path
- `noise` _(number)_ _(default: `-30`)_ - Noise threshold in dB
- `duration` _(number)_ _(default: `0.5`)_ - Minimum silence duration
- `output` _(string)_ - Output JSON file with timestamps
- `dryRun` _(boolean)_ - Preview parameters without executing

### `media`

#### `vibe media duration`

Get media duration in seconds (for scripting)

Product surface: `advanced`
Note: Script utility for media metadata.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ **required** - Media file path

#### `vibe media info`

Get media file information

Product surface: `advanced`
Note: Script utility for media metadata.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ **required** - Media file path

### `storyboard`

#### `vibe storyboard get`

Print one beat as structured JSON

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ **required** - Project directory
- `beat` _(string)_ **required** - Beat id

#### `vibe storyboard list`

List beats, ids, cues, and durations from STORYBOARD.md

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory

#### `vibe storyboard migrate`

Convert a single STORYBOARD.md into a scenes/ bundle (one file per scene)

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory
- `dryRun` _(boolean)_ - Show the files that would be written without touching disk

#### `vibe storyboard move`

Reorder beats safely

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ **required** - Project directory
- `beat` _(string)_ **required** - Beat id to move
- `after` _(string)_ - Place the beat after this beat id

#### `vibe storyboard revise`

Revise STORYBOARD.md from a request or source file

Product surface: `public`

Cost tier: `low`

**Parameters:**

- `project-dir` _(string)_ **required** - Project directory
- `from` _(string)_ - Revision request or path to a text/markdown file
- `duration` _(number)_ - Target total duration in seconds
- `composer` _(string)_ - Revision LLM provider: claude|openai|gemini
- `dryRun` _(boolean)_ - Preview the revised storyboard without writing

JSON payload: `data.kind` is `"storyboard-revision"` and includes `provider`, `summary`, `changedBeats`, `validation`, `wrote`, `warnings`, and `retryWith`. Use `--dry-run` before writing.

#### `vibe storyboard set`

Update one cue in one beat without raw Markdown editing

Product surface: `agent`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ **required** - Project directory
- `beat` _(string)_ **required** - Beat id
- `key` _(string)_ **required** - Cue key: duration | narration | backdrop | video | keyframe | provider | videoModel | resolution | motion | voice | music | asset | characters | eyebrow | title | caption | kicker | sub
- `value` _(array)_ - Cue value. Use --json-value to pass a JSON scalar/object.
- `jsonValue` _(boolean)_ - Parse value as JSON instead of a string
- `unset` _(boolean)_ - Remove the cue key from the beat

#### `vibe storyboard validate`

Validate cue blocks and beat ids

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory

### `design`

#### `vibe design validate`

Validate DESIGN.md front-matter tokens and sections

Product surface: `public`
Note: Validate the DESIGN.md visual contract.

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - Project directory

### `status`

#### `vibe status job`

Show one async job status

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `job-id` _(string)_ **required** - Local job id from a no-wait command
- `project` _(string)_ - Project directory containing .vibeframe/jobs
- `noRefresh` _(boolean)_ - Read local job record only; do not call provider APIs
- `wait` _(boolean)_ - Wait for completion when the provider status helper supports it
- `output` _(string)_ - Download result media when complete

JSON payload: `data.kind` is `"job"` and includes flat job fields (`id`, `jobType`, `provider`, `status`, timestamps), `progress`, `result`, `retryWith`, and the raw `job` record for compatibility.

#### `vibe status project`

Summarize build, review, and async job status for a project

Product surface: `public`

Cost tier: `free`

**Parameters:**

- `project-dir` _(string)_ - VibeFrame project directory
- `refresh` _(boolean)_ - Refresh active supported jobs before summarizing

JSON payload: `data.kind` is `"project"` and includes `status`, `currentStage`, `beats` readiness counts, `jobs.latest`, `build`, `review`, `warnings`, `nextActions`, and `retryWith`. `review` includes `mode`, issue/error/warning/info counts, `fixOwners`, `sourceReports`, `nextActions`, and `retryWith`; top-level `nextActions` is the preferred resume contract, while `retryWith` remains the compatibility fallback.

### `take`

#### `vibe take edit`

Revise a video take with a prompt, through its provider session

Product surface: `advanced`

Cost tier: `very-high`

**Parameters:**

- `take-id` _(string)_ **required** - Video take id, e.g. take_mh2k1x0a_1f2e3d4c
- `project` _(string)_ - Look for the take in this project first
- `prompt` _(string)_ - What to change (required)
- `output` _(string)_ - Output file (default: beside the take's output, as <name>-edited.mp4)
- `maxCost` _(number)_ - Refuse before any provider request when the estimate is above this USD cap
- `apiKey` _(string)_ - API key for the take's provider
- `noWait` _(boolean)_ - Return once the provider accepted the job; check it with 'vibe status job'
- `dryRun` _(boolean)_ - Show the provider, output, and estimate without calling the provider

#### `vibe take extend`

Extend a video take from its last frame, through its provider session

Product surface: `advanced`

Cost tier: `very-high`

**Parameters:**

- `take-id` _(string)_ **required** - Video take id, e.g. take_mh2k1x0a_1f2e3d4c
- `project` _(string)_ - Look for the take in this project first
- `prompt` _(string)_ - How the video carries on
- `output` _(string)_ - Output file (default: beside the take's output, as <name>-extended.mp4)
- `maxCost` _(number)_ - Refuse before any provider request when the estimate is above this USD cap
- `apiKey` _(string)_ - API key for the take's provider
- `noWait` _(boolean)_ - Return once the provider accepted the job; check it with 'vibe status job'
- `dryRun` _(boolean)_ - Show the provider, output, and estimate without calling the provider
- `duration` _(number)_ - Seconds to add (provider's default when omitted)
- `negative` _(string)_ - What to avoid (Kling only)

#### `vibe take list`

List takes, newest first

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project` _(string)_ - Read this project's takes instead of the one around the current directory
- `global` _(boolean)_ - Read the global ledger: every take on this machine, in any project
- `kind` _(string)_ _(video \| image \| audio)_ - Only this kind: video, image, audio
- `beat` _(string)_ - Only takes a build made for this storyboard beat
- `since` _(string)_ - Only takes made on or after this date (e.g. 2026-11-01)
- `limit` _(number)_ - Most takes to show (default 50)

#### `vibe take log`

Total the spend on takes, and how much of it is provider billing

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project` _(string)_ - Total this project's takes instead of the one around the current directory
- `global` _(boolean)_ - Total the global ledger: every take on this machine, in any project
- `kind` _(string)_ _(video \| image \| audio)_ - Only this kind: video, image, audio
- `beat` _(string)_ - Only takes a build made for this storyboard beat
- `since` _(string)_ - Only takes made on or after this date (e.g. 2026-11-01)

#### `vibe take promote`

Put a take's output into its beat slot; later builds keep it until the cue changes

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `take-id` _(string)_ **required** - Take id, e.g. take_mh2k1x0a_1f2e3d4c
- `project` _(string)_ - Project to promote into (default: the one around the current directory)
- `beat` _(string)_ - Beat to fill (default: the beat the take was made for)
- `asset` _(string)_ _(narration \| backdrop \| keyframe \| video \| music)_ - Slot to fill: narration, backdrop, keyframe, video, music (default: the slot the take was made for)
- `dryRun` _(boolean)_ - Show what would change without writing

#### `vibe take prune`

Remove take media copies no take refers to (--slots-only: keep only the copies of takes in a slot)

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project` _(string)_ - Project to prune (default: the one around the current directory)
- `slotsOnly` _(boolean)_ - Also remove the copies of takes that do not fill a beat slot now; they can no longer be promoted from a copy
- `dryRun` _(boolean)_ - Show what would be removed without removing it

#### `vibe take sheet`

Contact sheet of a project's video takes: three frames a take, the one in each slot marked, to choose what to promote

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `project` _(string)_ - Project to read (default: the one around the current directory)
- `beat` _(string)_ - Beats to work on: ids separated by commas, or a range first..last in storyboard order (e.g. hook,b3..b5)
- `output` _(string)_ - Sheet image, a .png inside the project (default .vibeframe/sheets/takes.png; later pages add -2, -3)

#### `vibe take show`

Show one take in full

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `take-id` _(string)_ **required** - Take id, e.g. take_mh2k1x0a_1f2e3d4c
- `project` _(string)_ - Look in this project first

### `host`

#### `vibe host doctor`

Check Codex/Claude/Cursor app integration readiness

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `host` _(string)_ - Host target: codex | claude | claude-code | claude-desktop | cursor | all
- `project-dir` _(string)_ - Project directory to inspect

#### `vibe host list`

List supported app hosts and integration surfaces

Product surface: `advanced`

Cost tier: `free`

_No parameters._

#### `vibe host setup`

Print or write Codex/Claude/Cursor MCP and project integration config

Product surface: `advanced`

Cost tier: `free`

**Parameters:**

- `host` _(string)_ - Host target: codex | claude | claude-code | claude-desktop | cursor | all
- `project-dir` _(string)_ - Project directory for project-scoped config
- `write` _(boolean)_ - Write config files instead of printing snippets only
- `dryRun` _(boolean)_ - Show file actions without writing
- `force` _(boolean)_ - Replace an existing vibeframe MCP entry

### `capability`

#### `vibe capability list`

List capability descriptors for every operation, or one

Product surface: `agent`
Note: Execution contract capability discovery.

Cost tier: `free`

**Parameters:**

- `operation` _(string)_ - Only this operation, e.g. image.generate

### `operation`

#### `vibe operation estimate`

Estimate what a request would cost from the model catalog, and what the execution policy would decide, without running it

Product surface: `agent`
Note: Catalog cost estimate and policy verdict without running anything.

Cost tier: `free`

**Parameters:**

- `operation` _(string)_ **required** - Operation id, e.g. image.generate or video.generate
- `params` _(string)_ - Operation parameters as a JSON object
- `routing` _(string)_ - The request's routing member as a JSON object (policy, prefer, execution, maxCostUsd); --routing-policy, --prefer, --execution and --max-cost-usd override its fields
- `routingPolicy` _(string)_ - How to choose the provider when --params names none: cheapest or preference
- `prefer` _(string)_ - Providers in the order to try them, comma-separated (implies --routing-policy preference)
- `execution` _(string)_ - Where the request may run: local_only, cloud_only, prefer_local, prefer_cloud, any
- `maxCostUsd` _(string)_ - The most one run may cost, as decimal USD such as "0.05"; a provider priced above it, or not priced, is not eligible
- `outcome` _(string)_ - The request's outcome contract as a JSON object: requirements (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), attempts ({"max": n}), maxSpendUsd and semantic ({"evaluator": name}); the output is measured against it and the receipt records the verdicts

#### `vibe operation execute`

Execute an operation with JSON parameters and print its receipt

Product surface: `agent`
Note: Execution contract entrypoint; returns a versioned receipt.

Cost tier: `high`

**Parameters:**

- `operation` _(string)_ **required** - Operation id, e.g. image.generate or media.resize
- `params` _(string)_ - Operation parameters as a JSON object
- `routing` _(string)_ - The request's routing member as a JSON object (policy, prefer, execution, maxCostUsd); --routing-policy, --prefer, --execution and --max-cost-usd override its fields
- `routingPolicy` _(string)_ - How to choose the provider when --params names none: cheapest or preference
- `prefer` _(string)_ - Providers in the order to try them, comma-separated (implies --routing-policy preference)
- `execution` _(string)_ - Where the request may run: local_only, cloud_only, prefer_local, prefer_cloud, any
- `maxCostUsd` _(string)_ - The most one run may cost, as decimal USD such as "0.05"; a provider priced above it, or not priced, is not eligible
- `outcome` _(string)_ - The request's outcome contract as a JSON object: requirements (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), attempts ({"max": n}), maxSpendUsd and semantic ({"evaluator": name}); the output is measured against it and the receipt records the verdicts

#### `vibe operation validate`

Check a request against the contract and the execution policy without running it; a refusal is the one execute would give

Product surface: `agent`
Note: Execution contract and policy check without running anything.

Cost tier: `free`

**Parameters:**

- `operation` _(string)_ **required** - Operation id, e.g. image.generate or media.resize
- `params` _(string)_ - Operation parameters as a JSON object
- `routing` _(string)_ - The request's routing member as a JSON object (policy, prefer, execution, maxCostUsd); --routing-policy, --prefer, --execution and --max-cost-usd override its fields
- `routingPolicy` _(string)_ - How to choose the provider when --params names none: cheapest or preference
- `prefer` _(string)_ - Providers in the order to try them, comma-separated (implies --routing-policy preference)
- `execution` _(string)_ - Where the request may run: local_only, cloud_only, prefer_local, prefer_cloud, any
- `maxCostUsd` _(string)_ - The most one run may cost, as decimal USD such as "0.05"; a provider priced above it, or not priced, is not eligible
- `outcome` _(string)_ - The request's outcome contract as a JSON object: requirements (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), attempts ({"max": n}), maxSpendUsd and semantic ({"evaluator": name}); the output is measured against it and the receipt records the verdicts

### `job`

#### `vibe job approve`

Approve a job waiting for approval; the runtime then runs it (a paid operation is billed)

Product surface: `agent`
Note: Approve a job waiting for approval through the runtime.

Cost tier: `high`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe job cancel`

Cancel a job; with a provider that cannot cancel, the job keeps its state and records why

Product surface: `agent`
Note: Durable job cancellation through the runtime.

Cost tier: `free`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token

#### `vibe job events`

Print a job's event log in sequence order, optionally only events after a sequence number

Product surface: `agent`
Note: Durable job event log by sequence number; no runtime needed.

Cost tier: `free`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `after` _(string)_ - Only events with a sequence number greater than this
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token

#### `vibe job inspect`

Show one job: state, history, external id, artifacts, error, cost, and receipt

Product surface: `agent`
Note: Durable job state, artifacts, and receipt; no runtime needed.

Cost tier: `free`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token

#### `vibe job list`

List durable jobs, optionally only those in one state or with one correlation id

Product surface: `agent`
Note: Durable job listing; no runtime needed.

Cost tier: `free`

**Parameters:**

- `state` _(string)_ - Only jobs in this state, e.g. queued, waiting_external, completed
- `correlationId` _(string)_ - Only jobs submitted with this correlation id (the top-level one, else the caller context's), compared exactly
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token

#### `vibe job reject`

Reject a job waiting for approval; it ends cancelled, nothing is sent, and its reservation is released

Product surface: `agent`
Note: Reject a job waiting for approval through the runtime.

Cost tier: `free`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `reason` _(string)_ - Why the job is rejected; recorded in the job's error
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe job retry`

Run a failed or cancelled job again (a paid job submitted again is billed again); a job in unknown_external_state needs --acknowledge-unknown

Product surface: `agent`
Note: Durable job retry through the runtime.

Cost tier: `high`

**Parameters:**

- `id` _(string)_ **required** - Job id
- `acknowledgeUnknown` _(boolean)_ - Retry a job whose submit outcome is unknown, accepting that the provider may already have accepted and billed it
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token

#### `vibe job submit`

Submit an operation as a durable job to the running runtime

Product surface: `agent`
Note: Durable job intake; the local runtime runs the job.

Cost tier: `high`

**Parameters:**

- `operation` _(string)_ **required** - Operation id, e.g. image.generate or video.generate
- `params` _(string)_ - Operation parameters as a JSON object
- `idempotencyKey` _(string)_ - Same key and request returns the existing job; same key with a different request is refused
- `wait` _(boolean)_ - Wait until the job is finished (or its outcome is unknown) and print its final state; a job that ends failed, cancelled or unknown exits 1 with JOB_NOT_COMPLETED and the job in data
- `callerApplication` _(string)_ - Caller context: the submitting application's name, stored on the job verbatim and copied to its events and receipt
- `callerCorrelationId` _(string)_ - Caller context: the caller's correlation id for the job; vibe job list --correlation-id finds it
- `callerProjectRef` _(string)_ - Caller context: the caller's own reference to the project the job belongs to, stored verbatim and never interpreted
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `runtimeUrl` _(string)_ - Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile. A relative output in --params then resolves in the runtime's job workspace, not this directory
- `runtimeToken` _(string)_ - The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile
- `runtimeProfile` _(string)_ - Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token
- `routing` _(string)_ - The request's routing member as a JSON object (policy, prefer, execution, maxCostUsd); --routing-policy, --prefer, --execution and --max-cost-usd override its fields
- `routingPolicy` _(string)_ - How to choose the provider when --params names none: cheapest or preference
- `prefer` _(string)_ - Providers in the order to try them, comma-separated (implies --routing-policy preference)
- `execution` _(string)_ - Where the request may run: local_only, cloud_only, prefer_local, prefer_cloud, any
- `maxCostUsd` _(string)_ - The most one run may cost, as decimal USD such as "0.05"; a provider priced above it, or not priced, is not eligible
- `outcome` _(string)_ - The request's outcome contract as a JSON object: requirements (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), attempts ({"max": n}), maxSpendUsd and semantic ({"evaluator": name}); the output is measured against it and the receipt records the verdicts

### `runtime`

#### `vibe runtime start`

Start the runtime in the foreground until SIGINT or SIGTERM

Product surface: `agent`
Note: Foreground local runtime that runs durable jobs; --local-concurrency bounds how many local jobs run at once.

Cost tier: `free`

**Parameters:**

- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)
- `concurrency` _(number)_ - How many jobs run at once (default 4)
- `localConcurrency` _(number)_ - How many local jobs (FFmpeg work, local providers) run at once, at most --concurrency; more wait queued while remote jobs still start (default: derived from CPUs and memory)
- `pollInterval` _(number)_ - How often queued jobs start and waiting jobs are polled, in ms (default 5000)
- `apiHost` _(string)_ - Address the HTTP execution API binds (default 127.0.0.1)
- `apiPort` _(string)_ - Port of the HTTP execution API (default 0: an ephemeral port)
- `apiTokenFile` _(string)_ - File holding the API bearer token, created owner-only when missing (default <state-dir>/api-token; VIBEFRAME_API_TOKEN wins)
- `apiApprovalTokenFile` _(string)_ - File holding the approval token, the only credential that approves over HTTP, created owner-only when missing (default <state-dir>/api-approval-token; VIBEFRAME_API_APPROVAL_TOKEN wins)
- `apiAllowRoot` _(string)_ - Directory an API caller's files may be read from and written to (repeatable)
- `apiNoAuth` _(boolean)_ - Serve the API without a token; refused unless --api-host is a loopback address
- `showApiToken` _(boolean)_ - Print the API token in the ready line (never the approval token)

#### `vibe runtime status`

Show whether a runtime is running on the state directory, its job counts, and what the machine can run locally

Product surface: `agent`
Note: Local runtime liveness, job counts and local capabilities (FFmpeg, CPU, memory, disk, local endpoints, local concurrency).

Cost tier: `free`

**Parameters:**

- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

### `policy`

#### `vibe policy set`

Replace the execution policy of the runtime state directory (from rule flags and/or a JSON file)

Product surface: `agent`
Note: Replace the execution policy; CLI only, no MCP tool writes it.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ - A JSON file holding the policy document; rule flags are laid over it
- `allowOperations` _(string)_ - Comma-separated operations that may run, e.g. media.resize,image.generate
- `allowProviders` _(string)_ - Comma-separated providers that may run, e.g. mock,openai
- `allowModels` _(string)_ - Comma-separated catalog model ids that may run
- `localOnly` _(boolean)_ - Only local operations and the mock provider may run
- `maxAttempts` _(number)_ - The most attempts one job may make, the first included
- `maxDuration` _(number)_ - The longest one job may run, in seconds
- `unknownCost` _(string)_ _(allow \| approve \| deny)_ - Unpriced work: allow, approve, or deny (default deny under --max-spend, else allow)
- `approvalThreshold` _(string)_ - Requests estimated above this amount wait for approval, e.g. 1.00
- `maxSpend` _(string)_ - The shared spend limit of the state directory, e.g. 10.00
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe policy show`

Show the execution policy of the runtime state directory

Product surface: `agent`
Note: The execution policy of the runtime state directory.

Cost tier: `free`

**Parameters:**

- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

### `budget`

#### `vibe budget show`

Show the shared budget: limit, reserved, settled, and remaining as decimal USD

Product surface: `agent`
Note: The shared budget: limit, reserved, settled, remaining.

Cost tier: `free`

**Parameters:**

- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

### `workflow`

#### `vibe workflow approve`

Approve the steps of a run waiting for approval (CLI only); the runtime then runs what follows

Product surface: `agent`
Note: Approve a workflow run waiting for approval; CLI only, no MCP tool approves.

Cost tier: `free`

**Parameters:**

- `runId` _(string)_ **required** - Workflow run id (wf\_...)
- `step` _(string)_ - Approve only this step
- `wait` _(boolean)_ - Wait until the run ends or waits for approval again, and print its receipt
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow estimate`

Estimate each step's cost and the total from the model catalog; no request, no job, no file

Product surface: `agent`
Note: Per-step catalog cost estimate and total for a workflow without running anything.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ **required** - Workflow YAML file
- `input` _(string)_ - Workflow input as name=value (repeatable); text is coerced to the input's declared type
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow inspect`

Show a workflow run step by step: status, job, outputs, errors and its receipt; no runtime needed

Product surface: `agent`
Note: Workflow run state step by step, with its receipt; no runtime needed.

Cost tier: `free`

**Parameters:**

- `runId` _(string)_ **required** - Workflow run id (wf\_...)
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow list`

List workflow runs, optionally only those in one status; no runtime needed

Product surface: `agent`
Note: Workflow run listing; no runtime needed.

Cost tier: `free`

**Parameters:**

- `status` _(string)_ - Only runs in this status: running, waiting_approval, completed, failed, budget_stopped, rejected
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow plan`

Show each step's dependencies and the groups the steps run in

Product surface: `agent`
Note: Workflow step dependencies and run groups without running anything.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ **required** - Workflow YAML file
- `input` _(string)_ - Workflow input as name=value (repeatable); text is coerced to the input's declared type
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow reject`

Reject the steps of a run waiting for approval; the run ends rejected without running what follows

Product surface: `agent`
Note: Reject a workflow run waiting for approval through the runtime.

Cost tier: `free`

**Parameters:**

- `runId` _(string)_ **required** - Workflow run id (wf\_...)
- `step` _(string)_ - Reject only this step
- `reason` _(string)_ - Why the run is rejected; recorded on the step
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

#### `vibe workflow validate`

Check a workflow file and its inputs (schema, references, cycles, artifact types, paths), and its first steps as their jobs would be checked (policy, files, key), before anything runs

Product surface: `agent`
Note: Workflow file check (schema, references, cycles, artifact types, paths) without running anything.

Cost tier: `free`

**Parameters:**

- `file` _(string)_ **required** - Workflow YAML file
- `input` _(string)_ - Workflow input as name=value (repeatable); text is coerced to the input's declared type
- `stateDir` _(string)_ - Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)

---
name: vibe-pipeline
description: Author and run VibeFrame YAML pipelines and versioned media workflows with vibe run, checkpoints, durable jobs, approval steps, and budget controls.
---

# Vibe Pipeline

A VibeFrame pipeline is a YAML manifest executed by `vibe run`. Steps can
reference earlier outputs with `$<step-id>.output`, and the executor writes a
checkpoint under the output directory so failed runs can resume.

Use this skill when the user wants a reproducible multi-step media workflow,
checkpointed execution, or budget-limited provider calls.

`vibe run` reads two formats.
A file whose steps name an `action:` is a legacy pipeline (the sections below up to "Workflow Files").
A file with `version: 1` whose steps name an `operation:` is a workflow: each step runs as a durable job on the local runtime, under a workflow budget, with approval steps and resume (see "Workflow Files").
A file that mixes the two is refused with `WORKFLOW_MIXED_FORMAT`.

## Minimal Skeleton

```yaml
name: promo-video
budget:
  costUsd: 8
  maxToolErrors: 1
steps:
  - id: image
    action: generate-image
    provider: openai
    model: "2"
    size: 1536x1024
    quality: hd
    prompt: "sleek product shot on a quiet studio background"
    output: hero.png

  - id: video
    action: generate-video
    provider: seedance
    image: $image.output
    prompt: "slow cinematic camera push, polished product demo motion"
    duration: 5
    ratio: "16:9"
    output: hero.mp4

  - id: titled
    action: edit-motion-overlay
    input: $video.output
    description: "minimal lower-third title, clean sans-serif, subtle grain"
    model: gemini
    understand: auto
    output: titled.mp4
```

## Scene Project Skeleton

Use `scene-build` and `scene-render` when a storyboard project already exists:

```yaml
name: storyboard-render
budget:
  costUsd: 2
  maxToolErrors: 1
steps:
  - id: build
    action: scene-build
    project: my-video
    mode: batch
    composer: openai
    tts: kokoro
    skipBackdrop: true
    skipRender: true

  - id: render
    action: scene-render
    project: my-video
    output: renders/final.mp4
    quality: standard
    fps: 30
    format: mp4
```

## Supported Actions

Keep this in sync with `packages/cli/src/pipeline/types.ts` and
`packages/cli/src/pipeline/executor.ts`.

- Generate: `generate-image`, `generate-video`, `generate-tts`,
  `generate-sfx`, `generate-music`, `generate-storyboard`, `generate-motion`
- Edit: `edit-silence-cut`, `edit-jump-cut`, `edit-caption`,
  `edit-noise-reduce`, `edit-fade`, `edit-translate-srt`,
  `edit-text-overlay`, `edit-motion-overlay`, `edit-grade`,
  `edit-speed-ramp`, `edit-reframe`, `edit-interpolate`, `edit-upscale`,
  `edit-image`
- Audio: `audio-transcribe`, `audio-isolate`, `audio-dub`, `audio-duck`
- Detect: `detect-scenes`, `detect-silence`, `detect-beats`
- Analyze/review: `analyze-video`, `analyze-media`, `review-video`
- Scene: `scene-build`, `scene-render`

Each step names its main input `input` and its file `output` (relative to
the output directory); other parameters follow the matching `vibe` command
or MCP tool. If unsure, read the executor source. There is no public
`vibe run --list-actions` command.

`vibe run` refuses an unknown action before any step runs (exit 2). A run
with a failed step exits 1 with the per-step report in the error's `data`;
fix the step and rerun with `--resume`.
A failed step carries `errorCode` (`AUTH_ERROR`, `API_ERROR`, `NOT_FOUND`, ...)
and, for a provider failure, `errorKind` (`auth`, `quota`, `rate-limit`, ...):
fix the key for `auth`, wait for `rate-limit`, and retry `provider`/`network`.
Never rerun after `unconfirmed` on your own: the provider may have accepted and
billed the request, so ask the user to check the provider's dashboard first.

## Running

```bash
vibe run pipeline.yaml --dry-run
vibe run pipeline.yaml -o pipeline-output
vibe run pipeline.yaml -o pipeline-output --resume
vibe run pipeline.yaml -o pipeline-output --budget-usd 5
vibe run pipeline.yaml -o pipeline-output --json
```

Useful flags:

- `--dry-run` validates the graph and shows upper-bound cost estimates.
- On a real run each step reports `costUsd`: its metered provider usage
  priced from the model catalog, or its upper-bound estimate (flagged
  `costEstimated`) when nothing was metered. `budget.costUsd` counts these,
  including what failed steps were billed.
- `--resume` skips completed checkpointed steps.
- `--budget-usd`, `--budget-tokens`, `--max-errors` override or extend the
  manifest budget.
- `--effort low|medium|high|xhigh` forwards an LLM effort hint where supported.
- `--json` returns structured output for agents.

Checkpoint file: `<output-dir>/.pipeline-state.yaml`.

## Authoring Rules

1. Dry-run before executing paid provider steps.
2. Keep step ids short and stable (`image`, `motion`, `title`, `render`).
3. Name outputs with the real extension (`.png`, `.mp4`, `.mp3`, `.json`).
4. Use `$<step-id>.output` rather than repeating file paths.
5. Add a `budget:` block for any pipeline that can call image/video providers.
6. Use `scene-build` for storyboard projects and `generate-*` / `edit-*` for
   standalone media chains.

When converting a shell sequence, map each `vibe ...` command to one action and
turn downstream input paths into step references.

## Workflow Files

A workflow is the versioned format for chains of contract operations (`vibe capability list`): today `image.generate`, `video.generate` (with `image` for image-to-video), `media.resize`, `media.thumbnail`, `media.inspect` and `media.transcode`.
Use it when the user wants each step to be a durable job: validated and priced before anything runs, stopped before a step that would cross its budget, paused for the user's approval, and resumable without paying again for steps that already succeeded.
Steps that need a legacy action with no operation (TTS, music, edits, scene builds) stay in a legacy pipeline.
The full language is in `docs/workflows.md`.

```yaml
version: 1
name: mock-image-to-video
inputs:
  prompt:
    type: string
    default: a paper boat drifting on a calm lake at dawn
budget:
  usd: "0.10"
steps:
  - id: still
    operation: image.generate
    params:
      provider: mock
      prompt: ${{ inputs.prompt }}
      width: 640
      height: 360
      output: workflow-output/still.png

  - id: review
    operation: approval
    needs: [still]

  - id: clip
    operation: video.generate
    needs: [review]
    params:
      provider: mock
      prompt: ${{ inputs.prompt }}
      image: ${{ steps.still.output }}
      duration: 2
      output: workflow-output/clip.mp4

  - id: final
    operation: media.transcode
    params:
      input: ${{ steps.clip.output }}
      output: workflow-output/final.mp4
```

The committed keyless example without the approval step is `docs/examples/workflows/mock-image-to-video.yaml`.

Format rules:

- Top level: `version: 1`, `name`, optional `description`, `inputs`, `budget: { usd: "<decimal string>" }` and `parallelism` (default 2).
- A step: `id`, `operation` (an operation id or `approval`), `params`, `needs`, `when: { ref, equals | notEquals | in }` and `retry: { maxAttempts }`.
- References: `${{ inputs.<name> }}`, `${{ steps.<id>.output }}` and `${{ steps.<id>.result.<key> }}`.
  Environment variables are never read (`${ENV}` stays literal text), and there are no shell or script steps.
- Every file path must stay inside the working directory (or the runtime's artifact store), and outputs are never overwritten.

Commands (validate, plan, estimate and the dry run need no runtime and make no request):

```bash
vibe workflow validate workflow.yaml --json
vibe workflow plan workflow.yaml --json
vibe workflow estimate workflow.yaml --input prompt="a red kite" --json
vibe run workflow.yaml --dry-run --json
vibe runtime start                       # the user starts it, in another terminal
vibe run workflow.yaml --json
vibe workflow inspect <runId> --json
vibe run workflow.yaml --resume --run-id <runId> --json
vibe workflow approve <runId>            # the user runs this, never the agent
```

Agent rules for workflows:

1. Validate and estimate before running; confirm any paid step with the user.
2. A refusal names its step in `data.step`; fix that step, not the whole file.
   `vibe workflow validate` also checks the first steps as their jobs would be checked, so a missing key or input file shows up there with its own code (for example `API_KEY_MISSING` or `NOT_FOUND`).
3. When `vibe run` returns `waiting_approval`, stop and ask the user to run the `nextActions` command (`requiresConfirmation: true`); never approve for them.
4. After a failure, read `vibe workflow inspect <runId>`, fix the cause, then resume; completed steps are reused, not paid for again, unless their request or a file they read changed, in which case they run again with what follows them.
5. A step in `unknown` state is never resubmitted by resume; tell the user, who may retry its job with `vibe job retry <jobId> --acknowledge-unknown`.
6. Over MCP, use `workflow_validate`, `workflow_estimate`, `workflow_run` and `workflow_inspect`; the `run` tool is for legacy pipelines only.

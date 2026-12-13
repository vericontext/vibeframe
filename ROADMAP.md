# VibeFrame Roadmap

This is a short public roadmap, not a release log.
Shipped work is in [CHANGELOG.md](CHANGELOG.md); bugs and feature requests belong in GitHub Issues.
Where VibeFrame is going and why is in [VISION.md](VISION.md).

Everything under "Next" and "Later" is planned: none of it is built, and its order and scope may change.

## Now: the execution layer, from experimental to dependable

The execution layer is built in this repository and is experimental.
It is verified on mock providers, a fake provider network and local integration on one machine, not against live providers or real remote hosts.
What it has today, with the tests behind each part in [the implementation status](docs/development/implementation-status.md):

- An execution contract: capability descriptors, strictly validated requests and versioned receipts for `image.generate`, `video.generate` and four local media operations (`vibe capability list`, `vibe operation validate|estimate|execute`).
- Durable jobs on a local runtime that survive a crash without sending a submit twice (`vibe runtime start`, `vibe job`).
- Policies, approval and a shared budget reserved before every paid job (`vibe policy`, `vibe budget`).
- Declarative YAML workflows run as durable jobs (`vibe workflow`, `vibe run <file>`).
- A versioned HTTP API with Server-Sent Events, the `@vibeframe/sdk` client used from the workspace, caller context and named runtime profiles.
- Routing by cost, preference and placement, with fallback on retryable provider errors.
- Outcome contracts: deterministic checks of the artifact against format, resolution, aspect ratio, duration, audio and artifact count, a `partial` receipt status, and a bounded improvement loop in durable jobs.
- A reproducible operational benchmark of the built CLI (`pnpm bench:ops`), with no published figures.

What "Now" means for this layer: running it against live providers and a real remote host, and fixing what that finds, before any of it is called production-ready.

## Next (planned)

- A model-backed semantic evaluator for outcome contracts, reported as probabilistic and never the sole reason to spend.
- Adaptive routing: choosing a provider from latency, reliability and quality measured on past runs.
- Operational intelligence built from the receipts the runtime keeps: provider health, reliability estimates and learned rankings.
- A real integration with a creative application such as Eikonexus, which today exists only as [an example client](examples/eikonexus-integration) and [an integration contract](docs/integrations/eikonexus.md).
- More operations behind the execution contract (image edit, speech, video continuations), so legacy `action:` pipelines can move to workflows.

## Later (planned)

- A hosted runtime, so a team does not have to run one on its own machine.
- Server-side rendering for large jobs.
- Public extension points for third-party providers.

## The video CLI (planned)

The video CLI is the released part, and this work on it is planned alongside the execution layer:

- Continuity across many shots: one look every shot shares, and characters that stay the same from the first scene to the last.
- A finished cut from `vibe assemble`: loudness brought to a delivery target, with the music, narration, and clip sound mixed in one step.
- Backdrop stills made at the project's aspect ratio, as keyframes already are, so a 16:9 scene does not crop a 3:2 plate.
- Clearer render diagnostics for Chrome, FFmpeg, and Hyperframes failures.
- More local, free fallbacks where a provider is optional.
- A five-minute short made end to end with the CLI, to test all of the above.

## Recently shipped

- A record of every paid generation (`vibe take`), with spend totals, promotion of an earlier take, and extend and edit through the provider session.
- Draft and final video tiers, so every shot can be drafted cheaply and only the chosen ones finished.
- `--beat` lists and ranges, contact sheets of takes (`vibe take sheet`), and a free check of every clip a build receives.
- A running cost cap for builds, and `--video-wait 0` to submit every clip and collect them on a later run without paying again.
- Narration timing passed into scene composition, from a word-level transcript of each beat.

## Not Planned

- A separate chat UI as the primary product.
  VibeFrame stays CLI-first and agent-friendly.
- Replacing Hyperframes as the browser scene renderer.
  VibeFrame builds around that layer instead of competing with it.
- Rewriting a user's prompt between attempts.
  The improvement loop sends the same request again or stops.

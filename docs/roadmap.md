---
type: Roadmap
title: "VibeFrame Roadmap"
description: "What is being worked on now, next, and later, and what is not planned."
tags: [roadmap]
---

# VibeFrame Roadmap

A short public roadmap, not a release log.
Shipped work is in [the changelog](../CHANGELOG.md); where VibeFrame is going and why is in [the vision](vision.md); bugs and feature requests belong in GitHub Issues.

Everything under Next and Later is planned: none of it is built, and its order and scope may change.

## Now: the execution layer, from experimental to dependable

The execution layer is built and tested, but verified only on mock providers, a fake provider network, and local integration.
What it has, with the tests behind each part in [the implementation status](development/implementation-status.md):

- An execution contract: capability descriptors, strictly validated requests, and versioned receipts for `image.generate`, `video.generate`, and four local media operations.
- Durable jobs on a local runtime that survive a crash without sending a paid request twice.
- Policies, human-only approval, and a shared budget reserved before every paid job.
- Declarative YAML workflows run as durable jobs.
- A versioned HTTP API with Server-Sent Events, a TypeScript SDK, caller context, and named runtime profiles.
- Routing by cost, preference, and placement, with fallback on retryable provider errors.
- Outcome contracts that measure the artifact (format, resolution, aspect ratio, duration, audio, count), a `partial` receipt status, and a bounded improvement loop.

The first run against a live provider passed end to end on 2026-12-14 (Grok, $0.13) and found one estimate that sat below the charge, now fixed ([the record](development/implementation-status.md#live-acceptance-run-2026-12-14)).
"Now" means more of that: the other providers, a retry and an approval on a live run, the SDK, and a real remote host, fixing what each finds before any of it is called dependable.

## Next

- More operations behind the contract (image edit, speech, music, video continuations), so the video workload and legacy `action:` pipelines run through it.
- A real integration with a creative application such as Eikonexus, which today exists only as [an example client](../examples/eikonexus-integration) and [an integration contract](integrations/eikonexus.md).
- A model-backed semantic evaluator for outcome contracts, reported as probabilistic and never the sole reason to spend.
- Routing that learns from the latency, reliability, and quality of past runs, built from the receipts the runtime already keeps.

## Later

- A hosted runtime, so a team does not have to run one on its own machine.
- Server-side rendering for large jobs.
- Public extension points for third-party providers.

## Workloads

Video is the first workload and the one used with live providers today.
Planned work on it:

- Continuity across many shots: one look every shot shares, and characters that stay the same from the first scene to the last.
- A finished cut from `vibe assemble`: loudness brought to a delivery target, with music, narration, and clip sound mixed in one step.
- Backdrop stills made at the project's aspect ratio, as keyframes already are.
- Clearer render diagnostics for Chrome, FFmpeg, and Hyperframes failures.
- More local, free fallbacks where a provider is optional.

## Not planned

- A video editor, a graphical creative workspace, or a chat UI as the product.
  VibeFrame stays an execution layer that people, agents, and applications call.
- Replacing Hyperframes as the browser scene renderer.
- Rewriting a user's prompt between attempts.
  The improvement loop sends the same request again or stops.
- A mandatory cloud service: the runtime runs on the user's machine with the user's keys.

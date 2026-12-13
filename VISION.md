# VibeFrame Vision

This page says where VibeFrame is going and why.
It describes direction, not shipped features: what is built and how it was verified is in [README.md](README.md) and [the implementation status](docs/development/implementation-status.md), and what is planned is in [ROADMAP.md](ROADMAP.md).

## The problem

Coding agents can now write a storyboard, call a video model and cut the result together.
What they cannot do safely on their own is spend money on generation, wait for slow provider jobs, survive a crash in the middle of one, or tell whether the file that came back is the file that was asked for.
A provider that answers "succeeded" with a clip of the wrong length, a corrupt file or no audio track has still billed the call.

## What VibeFrame is for

VibeFrame is a media execution engine for coding agents and the applications built around them.
It runs media operations (image and video generation, and local transforms such as resize, thumbnail, inspect and transcode) on the user's own provider keys, and it owns everything around the provider call that an agent should not have to reinvent:

- **Price before spend.**
  Every paid operation can be estimated without a key, and a ceiling the run cannot cross is enforced before the request is sent.
- **Durable execution.**
  A job outlives the process that submitted it, and a submit whose outcome is unknown is never sent again by accident.
- **Policy and approval.**
  The operator decides which operations, providers and models may run, what needs a person's approval, and what the shared budget is; an agent cannot approve its own spend.
- **Truthful receipts.**
  Every run ends with a versioned receipt that records the request, the files by hash, the cost and where the figure came from, and whether the artifact met what was asked of it.
- **One contract on every surface.**
  The CLI, the MCP tools, the HTTP API and the SDK reach the same executors and get the same refusals.

The host's agent loop (Claude Code, Codex, Cursor or another) stays the outer loop.
VibeFrame provides video-specific commands, structured reports, cost gates, deterministic repair and recovery actions, not a competing agent.

## Where it stands

The video CLI (projects, builds, the take record, one-off generation and edits, render inspection) is released and is the part used with live providers.

The execution layer under it is built in this repository and is experimental: the execution contract, durable jobs on a local runtime, policies and budgets, declarative workflows, the HTTP API and the SDK, routing by constraints, and outcome contracts with a bounded improvement loop.
It is verified on mock providers, a fake provider network and local integration on one machine, not against live providers, real remote hosts or a real application.

## Principles

- **Wrap, do not rewrite.**
  New layers call the executors that exist; the take graph stays the only record of what was billed, and the model catalog the only source of model ids.
- **Deterministic before probabilistic.**
  An artifact is checked by measuring it (magic bytes, ffprobe) before any model judges it, and a model's judgement is reported as probabilistic and never drives spend on its own.
- **Never rewrite the user's intent.**
  A retry sends the same request; VibeFrame does not rewrite prompts between attempts.
- **Claim only what is verified.**
  Documents separate what runs today from what is experimental and what is planned, and state no measured figure that a committed result does not hold.
- **Local first, keys stay with the user.**
  Free local work stays free, and provider keys stay on the machine that runs the job: they are sent only to their provider, and an application that talks to a runtime never sees them.

## Where it is going

The next steps are planned, not built:

- a model-backed semantic evaluator for outcome contracts;
- routing that learns from past runs (latency, reliability, quality);
- operational intelligence built from the receipts the runtime already keeps;
- a hosted runtime;
- a real integration with a creative application such as Eikonexus, which today exists only as an example client and an integration contract.

How the repository is laid out to get there is in [ARCHITECTURE.md](ARCHITECTURE.md).

---
type: Vision
title: "VibeFrame Vision"
description: "Where VibeFrame is going and why: the media execution engine for humans and agents, who reaches it, its boundaries, and its principles."
tags: [vision, direction]
---

# VibeFrame Vision

**The media execution engine for humans and agents.**
Any media. Any model. Any agent. One execution layer.

This page says where VibeFrame is going and why.
It describes direction, not shipped features: what runs today and how it was verified is in [the README](../README.md) and [the implementation status](development/implementation-status.md), and what comes next is in [the roadmap](roadmap.md).

## The problem

Generative media models keep getting better, and more interchangeable.
Running them is still fragmented.
Every application and agent that generates or transforms media rebuilds the same layer around the provider call: authentication, request formats that differ per provider, discovering what a model can do, asynchronous jobs and polling, timeouts and retries, cost, downloads and conversions, recovery after a crash, and checking that the file that came back is the file that was asked for.

That layer is where money is lost.
A provider that answers "succeeded" with a clip of the wrong length, a corrupt file, or no audio track has still billed the call; a process that dies while waiting may submit the same paid request again; an agent with a key and no ceiling can spend without limit.

## What VibeFrame is

VibeFrame owns that layer, once, on the user's own provider keys:

- **Price before spend.**
  Every paid operation can be estimated without a key, and a ceiling the run cannot cross is enforced before the request is sent.
- **Durable execution.**
  A job outlives the process that submitted it, and a submit whose outcome is unknown is never sent again by accident.
- **Policy and approval.**
  The operator decides which operations, providers, and models may run, what needs a person's approval, and what the shared budget is; an agent cannot approve its own spend.
- **Truthful receipts.**
  Every run ends with a versioned receipt: the request, the files by hash, the cost and where the figure came from, and whether the artifact met what was asked of it.
- **One contract on every surface.**
  The same executors, and the same refusals, whichever way a run arrives.

Its value is meant to come from reliable execution, not from the number of providers it wraps.

## Who reaches it, and how

| Who | Through | For example |
| --- | --- | --- |
| A person | the CLI | `vibe build`, `vibe generate video --dry-run` |
| A coding agent | the CLI or MCP tools | Claude Code, Codex, or Cursor builds a video under a ceiling |
| An application | the HTTP API and the TypeScript SDK | a creative app submits a job and follows its events |
| Automation | YAML workflows | a scheduled pipeline of operations with a budget and resume |
| Infrastructure | the headless runtime | a workstation or GPU server runs jobs for clients elsewhere |

The host's agent loop stays the outer loop.
VibeFrame provides the media operations, structured reports, cost gates, and recovery actions; it is not a competing agent.

## Where it stands

Video is the first workload and the only part used with live providers: projects, builds, the take record, one-off generation and edits, and render inspection, through the CLI and MCP.

The execution layer under it is built in this repository and is experimental: the execution contract, durable jobs on a local runtime, policies and budgets, declarative workflows, the HTTP API and the SDK, routing by constraints, and outcome contracts with a bounded improvement loop.
It is verified on mock providers, a fake provider network, and local integration, and its core path ran once against a live provider ([the record](development/implementation-status.md#live-acceptance-run-2026-12-14)); it has not been used by a real application.

## Boundaries

VibeFrame executes media; it does not hold a creative project.
A creative workspace such as Eikonexus (native apps, project state, timelines, asset libraries, creative memory) can use VibeFrame as its execution backend over the HTTP API, and VibeFrame works without it.
The contract between the two is in [the Eikonexus integration guide](integrations/eikonexus.md).

VibeFrame is not:

- a video editor or a graphical creative workspace;
- a thin wrapper that only forwards calls to one provider's API;
- a general-purpose coding agent or workflow engine;
- a model, an inference framework, or a mandatory cloud service.

Scene composition stays with [Hyperframes](https://github.com/heygen-com/hyperframes); VibeFrame builds generation, cost control, and review around it.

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

How the repository is laid out to get there is in [the architecture](architecture.md).

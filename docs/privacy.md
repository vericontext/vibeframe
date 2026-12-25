---
type: Policy
title: "VibeFrame Privacy Policy"
description: "What the VibeFrame CLI, MCP server, and desktop extension store and send."
tags: [privacy]
---

# VibeFrame Privacy Policy

_Last updated: November 29, 2026_

This policy covers the VibeFrame CLI (`@vibeframe/cli`), the VibeFrame MCP
server (`@vibeframe/mcp-server`), and the VibeFrame Claude Desktop extension.
It is published at <https://vibeframe.ai/privacy> and in the repository as
`docs/privacy.md`.

## Summary

VibeFrame is a local-first tool. It collects no telemetry, runs on your
machine, and only sends data to AI providers **you** configure and invoke.

## Data we collect

**None.** VibeFrame has no analytics, crash reporting, or usage tracking. No
data is sent to VibeFrame's maintainers or any VibeFrame-operated server.

## Where your content lives

Everything VibeFrame writes stays on your machine:

- Projects, storyboards, generated audio/images/video, render outputs, job
  records, and caches are written to the project folder you choose.
- Each paid generation is recorded as a take: inside a project in
  `<project>/.vibeframe/takes/`, and otherwise in `~/.vibeframe/takes/`.
  Every take also adds one line (provider, model, cost) to
  `~/.vibeframe/ledger.jsonl`, so spend can be totalled across projects.
- User-level settings and any keys saved with `vibe setup` are in
  `~/.vibeframe/config.yaml` (or `$VIBEFRAME_CONFIG_HOME`).
- The optional local Kokoro voice model is cached in
  `~/.cache/vibeframe/models` when the Desktop extension runs it, and in the
  Hugging Face cache otherwise.
- Retention is under your control: delete the project folder and
  `~/.vibeframe/` to remove it all.

## Third-party AI providers

When you explicitly run a generation or AI-assisted operation, the relevant
content (e.g. narration text, image prompts, media to transcribe or review)
is sent to the provider you configured for that operation. VibeFrame supports,
depending on the keys you supply: Anthropic, OpenAI, Google (Gemini),
ElevenLabs, Replicate, fal (Seedance), Runway, Kling, and xAI. Each provider
processes that data under its own privacy policy:

- Anthropic: <https://www.anthropic.com/legal/privacy>
- OpenAI: <https://openai.com/policies/privacy-policy>
- Google: <https://policies.google.com/privacy>
- ElevenLabs: <https://elevenlabs.io/privacy>

Seedance on fal accepts images only by URL. When you give it a local image,
VibeFrame uploads that image to the upload host you configured (ImgBB with
`IMGBB_API_KEY`, or your own S3 bucket) and passes the link to fal.

Operations that do not name a provider (ffmpeg-based edits, media detection,
scene linting, rendering, local Kokoro TTS) run fully locally and send
nothing anywhere. Tool annotations in the MCP manifest mark which tools reach
external services (`openWorldHint`).

## API keys

API keys are supplied by you: in the Desktop extension's settings, a local
`.env` file in your workspace, environment variables, or the config file
`vibe setup` writes (`~/.vibeframe/config.yaml`, or `.vibeframe/config.yaml`
in a project with `--scope project`). They are stored only
on your machine, sent only to the corresponding provider to authenticate your
own requests, and never transmitted to VibeFrame's maintainers.

## Data sharing and selling

VibeFrame does not share, sell, or transfer your data to anyone. There are no
VibeFrame servers in the data path.

## About the vibeframe.ai website

The marketing website at vibeframe.ai (not the CLI, MCP server, or extension)
uses Google Analytics for aggregate page-view statistics, subject to
[Google's privacy policy](https://policies.google.com/privacy). The tools
themselves contain no analytics.

## Children's privacy

VibeFrame is a developer tool and is not directed at children under 13.

## Changes

Material changes to this policy are recorded in this file's git history and
noted in the project changelog.

## Contact

- Issues and questions: <https://github.com/kiyeonjeon21/vibeframe/issues>
- Security reports: [report a vulnerability privately](https://github.com/kiyeonjeon21/vibeframe/security/advisories/new) on GitHub (see `SECURITY.md`)

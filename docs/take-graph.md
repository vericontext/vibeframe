---
type: Reference
title: "Takes And The Spend Ledger"
description: "The record VibeFrame keeps of every paid generation: the take format, where takes live, how cost is attributed, promoting a take into a beat slot, extending or editing a video take, and the vibe take commands."
tags: [takes, cost, governance]
---

# Takes And The Spend Ledger

Every paid generation VibeFrame runs leaves a **take**: a record of what was asked, what came back, and what it cost.
A take is written once and never changed.
Takes let you, or the agent working for you, answer three questions after the fact: what did we make, how was it made, and what did it cost.

These commands record takes:

- `vibe generate video` and `vibe generate video-extend`
- `vibe take extend` and `vibe take edit`
- `vibe generate image`, `vibe generate thumbnail`, and `vibe edit image`
- `vibe generate narration`, `vibe generate music`, and `vibe generate sound-effect`
- `vibe build`, for every beat asset it generates: narration, backdrop, keyframe, video, and music, plus character sheets

The record is the same whichever surface ran the command: the CLI, an MCP tool, a `vibe run` pipeline step, or a `vibe build` beat.
A slot the build reuses from its cache makes no new take.

## Where takes live

| Where the command ran | Takes directory | Paths in the take |
| --- | --- | --- |
| Inside a VibeFrame project (a directory with `vibe.config.json` or `STORYBOARD.md`) | `<project>/.vibeframe/takes/` | Relative to the project |
| Anywhere else | `~/.vibeframe/takes/` | Absolute |

Each take is one file, `<take id>.json`.
Take ids look like `take_mh2k1x0a_1f2e3d4c`: a base-36 timestamp and 8 random hex digits, so they sort by time.

Every take, in either place, also appends one line to the global ledger, `~/.vibeframe/ledger.jsonl`.
The ledger covers every project on the machine, so you can total spend without searching the disk.
Set `VIBEFRAME_CONFIG_HOME` to move `~/.vibeframe`.

New projects from `vibe init` keep `.vibeframe/takes/` out of their `.gitignore`, so the takes can be committed with the project.
A project take names no absolute path for files inside the project.
Inputs from outside the project (a frame in `~/Downloads`) keep their absolute path.

A project take also keeps a copy of its output bytes in `<project>/.vibeframe/media/<sha256><ext>`.
A build overwrites a slot file every time it regenerates the slot, so this copy is what lets an earlier take be promoted back.
The copy is a copy-on-write clone where the filesystem supports it (APFS, Btrfs), so it costs no space until the slot file changes.
Takes with the same bytes share one copy.
`.vibeframe/media/` is not committed; the take files are.
A global take keeps no copy: its output is the file you asked for.

`vibe take prune` removes copies no take refers to, and temp files a crashed copy left behind (older than an hour).
Every take stays promotable.
`vibe take prune --slots-only` also removes the copies of takes that do not fill a beat slot now; those takes stay recorded, and can be promoted only while their output file is unchanged.
The result names them in `unpromotable`.
A copy shared with a take in a slot is kept.
Prune never touches take records or slot files; `--dry-run` shows what would go.

Set `VIBE_TAKES=off` to stop recording.

## When a take is written

A take is written once the provider was reached:

- a finished generation: `status: "completed"`;
- a job that is still running when the command returns (`--no-wait`, or the wait timed out): `status: "submitted"`, with the provider session so it can be polled;
- a provider failure after the provider accepted the job or billed for it: `status: "failed"`, with the error. A failed video job costs what the provider reported for it, which is usually nothing; without a reported or metered charge it is recorded at $0.

A call refused before any request leaves no take: bad input, a missing key, or a model the catalog has retired.
Image providers report no usage, so a failed image call leaves no take.
A Replicate music job returned without waiting is a `submitted` take with no output.

A `submitted` take is settled by `vibe status job` (or the `status_job` MCP tool).
The job record names the take it was submitted under; the refresh that sees the job finish fills the take in once: `status` becomes `completed` or `failed`, the downloaded file is added to `outputs` (and preserved, for a project take), a charge the provider reported replaces the estimate, and `settledAt` records when.
This covers `generate video --no-wait`, `take extend` and `take edit` with `--no-wait`, `generate music --no-wait`, and a build whose video wait ran out; a build slot the job fills points at the settled take.
A take is otherwise never rewritten, and a settled take is not settled again.

## Cost and its basis

Every take records a dollar figure and the basis for it.
The basis says how far to trust the figure.

| Basis | Meaning | Example |
| --- | --- | --- |
| `reported` | The provider said what it charged | xAI `cost_in_usd_ticks`, Runway `cost.credits` |
| `metered` | Units we measured, times the catalog list price | Kling seconds at the billed resolution, Omni tokens, ElevenLabs characters, Gemini TTS audio seconds; Kokoro narration is metered at its list price of $0 |
| `estimate` | A formula over the request | Seedance token formula, image list price per image |
| `upper-bound` | The command's cost tier ceiling, when nothing better exists | A video job handed back still running, until `vibe status job` settles it with the provider's charge |

A build reports the sum of the takes it recorded, so its `costUsd` is billing wherever the providers reported a charge, and `costEstimated` is false only when every figure is.
`reported` and `metered` figures are billing.
`estimate` and `upper-bound` figures are not, and `vibe take log` keeps them separate.
The usage records behind a `reported` or `metered` figure are stored with the take.

## The take format

Schema version `"1"`.
Fields marked optional are left out when they do not apply.

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `"1"` | Format version |
| `id` | string | Take id |
| `createdAt` | ISO time | When the call started |
| `kind` | `video` \| `image` \| `audio` | What was made |
| `operation` | `generate` \| `edit` \| `extend` | How it was made |
| `parent` | take id, optional | The take this one continues or branches from |
| `status` | `completed` \| `submitted` \| `failed` | See above |
| `provider`, `model` | string | Who made it; `model` is the model the provider served, when known |
| `prompt` | string | The prompt as sent |
| `params` | object | The request as asked: duration, ratio, resolution, seed, quality, and so on |
| `inputs[]` | `{ role, path, sha256?, bytes? }` | Files and URLs the call used; roles `image`, `end-image`, `reference-image`, `reference-video`, `reference-audio`, `source`; a URL input has no hash |
| `outputs[]` | `{ path, sha256, bytes }` | Files the call wrote |
| `session` | object, optional | The provider job handle (`provider`, `id`, `model`, `submittedAt`, `meta`); an Omni job handle is also its multi-turn session |
| `cost` | `{ usd, basis, usage? }` | See above |
| `origin` | `{ via, command, cwd, beatId?, asset? }` | `via` is `cli`, `mcp`, `pipeline`, or `build`; `command` is the command or tool name; `beatId` and `asset` name the beat slot a build made it for |
| `error` | `{ message, kind? }`, optional | Why a failed take failed; `kind` is the provider error kind |
| `settledAt` | ISO time, optional | When `vibe status job` settled a `submitted` take |

A settled take appends a second ledger line; the later line counts.
A ledger line holds `takeId`, `createdAt`, `store` (the takes directory), `projectDir` (for a project take), `kind`, `operation`, `status`, `provider`, `model`, `usd`, and `basis`.

## Beat slots and promotion

A build fills up to five slots per storyboard beat:

| Slot | Take kind | Slot file |
| --- | --- | --- |
| `narration` | `audio` | `assets/narration-<beat>.mp3` or `.wav` |
| `backdrop` | `image` | `assets/backdrop-<beat>.png` |
| `keyframe` | `image` | `assets/keyframe-<beat>.png` |
| `video` | `video` | `assets/video-<beat>.mp4` |
| `music` | `audio` | `assets/music-<beat>.mp3` |

The slot's metadata, `.vibeframe/assets/<slot>-<beat>.json`, names the take that filled it (`takeId`).
`vibe take list` marks that take with `inSlot`.

`vibe take promote <take id>` puts an earlier take's output back into its slot.
It copies the preserved bytes into the slot file and records the take and the beat's current cue in the slot metadata (`takeId`, `promotedCue`).
Later builds keep a promoted slot as it is, and the dry-run plan reports it as `promoted-take` at no cost.
Two things regenerate a promoted slot: editing the beat's cue for that slot (for `video`, its `video:` cue, else its `keyframe:` cue), or `vibe build --force`.
The earlier take is never lost; promote it again.

A take made outside a build, such as a `vibe generate narration` run inside the project, fills a slot when you name it: `--beat <id> --asset <slot>`.
The take kind must match the slot, and the beat must have a cue for that slot.
A beat whose cue names a file (`backdrop: assets/photo.png`) uses that file, not a take, and cannot be promoted into.

## Choosing takes on a contact sheet

`vibe take sheet` draws a project's completed video takes on one PNG: a row per take, three frames each (at 10%, 50%, and 90%), beats in storyboard order.
The take that fills a beat's video slot now has a green border; the rest are grey.
The image has no text, so the result names every row (take id, provider, model, resolution, cost, whether it is in the slot), and `--json` or MCP `take_sheet` gives the same as data.
`--beat` narrows it (`b3,b7..b9`), and more than 20 takes go on further pages (`takes-2.png`).
A take whose media copy was pruned and whose output file was overwritten gets a blank row.

With draft and final tiers (see `docs/projects.md`), finishing a film is:

```bash
vibe build film --tier draft                      # every clip, cheap
vibe take sheet --project film                    # look at them
vibe take promote <take id>                       # keep the draft you like for a beat
vibe build film --tier final --beat b3,b7..b9     # remake the chosen beats at the final tier
```

## Extending and editing a video take

![One Grok clip as three takes: generated, extended by two seconds through the same provider session, then edited into a snowy night, each labeled with what it billed](media/take-graph.gif)

A video take keeps its provider job handle (`session`), and that handle is enough to continue the video.
`vibe take extend <take id>` adds time after its last frame; `vibe take edit <take id> --prompt "<the change>"` revises it.
On Gemini Omni an edit is a follow-up turn of the take's own interaction; on Grok it is an xAI edit of the take's video.

| Provider | Extend | Edit |
| --- | --- | --- |
| Grok | yes | yes |
| Gemini Omni | yes | yes |
| Kling (legacy models) | yes | no |
| Seedance, Runway, Kling 4.0 and 3.0 Turbo | no | no |

The provider answers whether it can continue a given job before any request is sent, so a refusal costs nothing.
The result is a new take whose `parent` is the take continued, with `operation` `extend` or `edit`, stored beside its parent.
It is made for the same beat slot as its parent, so `vibe take promote <new take id>` puts it into the build.
By default the video is written next to the parent's output as `<name>-extended.mp4` or `<name>-edited.mp4`, never overwriting a file.

These calls are paid.
`--dry-run` shows the provider, the output path, and the cost estimate; `--max-cost <usd>` refuses before any request when the estimate is above it.
The estimate is the most the continuation can bill: for Grok, the seconds added (an extension) or the longest edit output (8.7 s) at the continuation model's 720p rate; for Omni, the 10 s clip ceiling in video tokens plus the earlier clip read as context.
The take records what the provider billed: xAI reports the charge, and Omni's token usage is priced from the catalog.

## Review findings point at takes

`vibe inspect project` and `vibe inspect render` name, on each issue about one beat, the takes that fill that beat's slots now (`issues[].takes`).
A finding about generated content (a static or black stretch, a long silence, an AI review note) names only the slots that content comes from and offers the take-level fixes in its actions:

- `vibe take edit <take id> --prompt "<the change>"` when the take's provider can revise it;
- `vibe take promote <earlier take id>` when an earlier take for the same slot is preserved;
- `vibe take list --beat <id>` to see every take made for the beat.

Linking reads local files only and sends no provider request.
A project with no takes reviews exactly as before.

## Commands

`list`, `show`, `log`, `sheet`, `promote`, and `prune` are free and make no provider calls.
`extend` and `edit` call the take's provider.

```bash
vibe take list --json                       # takes here (project, else global), newest first
vibe take list --kind video --limit 10
vibe take list --beat 3                     # takes a build made for beat 3
vibe take show take_mh2k1x0a_1f2e3d4c --json
vibe take log --since 2026-11-01 --json     # spend here, split by basis
vibe take log --global                      # spend across every project on this machine
vibe take promote take_mh2k1x0a_1f2e3d4c --dry-run --json
vibe take promote take_mh2k1x0a_1f2e3d4c    # put it back into its beat slot
vibe take prune --dry-run                   # media copies no take refers to
vibe take prune --slots-only --json         # also copies of takes not in a slot
vibe take sheet --beat b3..b7 --json        # contact sheet of those beats' video takes
vibe take extend take_mh2k1x0a_1f2e3d4c --duration 6 --dry-run --json
vibe take edit take_mh2k1x0a_1f2e3d4c --prompt "make it dusk" --max-cost 2
```

MCP hosts get the same as `take_list`, `take_show`, `take_log`, `take_promote`, `take_prune`, `take_extend`, and `take_edit`.
Commands that record a take return its `takeId` in `data`.

## What comes next

Takes are the base of the take graph: branching, comparing, and promoting generations.
Comparing takes side by side is not built yet.

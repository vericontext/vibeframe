---
type: Reference
title: "AI Provider Models"
description: "Every provider model VibeFrame calls, generated from the model catalog, with the provider behavior the catalog cannot hold."
tags: [models, providers, generated]
---

# AI Provider Models

Which models VibeFrame calls, how to pick one, and the provider behavior worth knowing.
Everything between the generated markers comes from the model catalog (`packages/ai-providers/src/catalog/catalog.ts`), which the CLI also reads for aliases, defaults, and cost estimates.
The rest of this page names no model on purpose, so it cannot fall behind the catalog.

## Model catalog

<!-- BEGIN GENERATED: model catalog (pnpm gen:models) -->

Generated from the model catalog; edit `packages/ai-providers/src/catalog/catalog.ts`, then run `pnpm gen:models`.
Prices are list prices. Commands report `costUsd` as metered usage (tokens, characters, audio seconds) times these prices, not provider billing.

### LLMs

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| claude | **Claude Sonnet 5.5** (default) | `claude-sonnet-5-5` | `sonnet` | GA | $2 in / $10 out per 1M tokens | Storyboard, translate-srt, motion default |
| claude | Claude Opus 5.5 | `claude-opus-5-5` | `opus` | GA | $4 in / $20 out per 1M tokens |  |
| claude | Claude Opus 4.6 | `claude-opus-4-6` | `opus-4-6` | Legacy | $5 in / $25 out per 1M tokens |  |
| claude | Claude Haiku 5.5 | `claude-haiku-5-5` | `haiku` | GA | $0.1 in / $0.5 out per 1M tokens (prompts over 100K tokens: $0.5 in / $2.5 out per 1M tokens) | Cheapest Claude; accepts `thinking: disabled` |
| openai | **GPT-5.4 mini** (default) | `gpt-5.4-mini` |  | GA | $0.75 in / $4.5 out per 1M tokens | Text default: storyboard, narration script, translation |
| gemini | **Gemini 3.8 Flash** (default) | `gemini-3.8-flash` | `flash`, `latest`, `flash-3.8`, `gemini` | GA | $0.75 in / $3.75 out per 1M tokens (until 2026-12-31, then $1.5 in / $7.5 out per 1M tokens) |  |
| gemini | Gemini 3.6 Flash | `gemini-3.6-flash` | `flash-3.6` | GA | $0.75 in / $3.75 out per 1M tokens (until 2026-12-31, then $1.5 in / $7.5 out per 1M tokens) |  |
| gemini | Gemini 3.5 Flash | `gemini-3.5-flash` | `flash-3.5` | Legacy |  | Deprecated 2026-10-08 with no shutdown date; Google routes it to gemini-3.6-flash |
| gemini | Gemini 3 Flash (preview) | `gemini-3-flash-preview` | `flash-3` | Preview | $0.5 in / $3 out per 1M tokens |  |
| gemini | Gemini 4 Argon | `gemini-4-argon` | `argon` | GA | $2 in / $10 out per 1M tokens (until 2026-11-30, then $4 in / $20 out per 1M tokens) | Opt-in flagship; hard prompts can take minutes |
| gemini | Gemini 3.1 Pro (preview) | `gemini-3.1-pro-preview` | `pro`, `pro-3.1`, `3.1-pro`, `gemini-3.1-pro` | Preview | $2 in / $12 out per 1M tokens (prompts up to 200K tokens) |  |
| gemini | Gemini 2.5 Flash | `gemini-2.5-flash` | `flash-2.5` | Legacy | $0.3 in / $2.5 out per 1M tokens | New projects cannot use 2.5 models since 2026-09-18 |
| gemini | Gemini 2.5 Pro | `gemini-2.5-pro` | `pro-2.5`, `2.5-pro` | Legacy |  |  |

### Image

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| openai | **GPT Image 2.5 Sunburst** (default) | `gpt-image-2.5-sunburst` | `2.5`, `sunburst` | GA | $0.211 / image (high, 1024x1024) |  |
| openai | GPT Image 2.5 Flare | `gpt-image-2.5-flare` | `flare`, `2.5-flare` | GA | $0.211 / image (high, 1024x1024) |  |
| openai | GPT Image 2.6 Sunburst | `gpt-image-2.6-sunburst` | `2.6`, `2.6-sunburst` | GA | $0.211 / image (high, 1024x1024) | 2026-11-04; same token prices as 2.5 |
| openai | GPT Image 2.6 Flare | `gpt-image-2.6-flare` | `2.6-flare` | GA | $0.211 / image (high, 1024x1024) | 2026-11-04; same token prices as 2.5 |
| openai | GPT Image 2 | `gpt-image-2` | `2` | Deprecated, shuts down 2027-02-10; use `--model 2.6` (GPT Image 2.6 Sunburst) | $0.211 / image (high, 1024x1024) |  |
| gemini | Nano Banana 3 | `gemini-nano-banana-3` | `3`, `latest` | GA | $0.0336 / image (1K; 2K $0.0504, 4K $0.113) | 2026-12-08; 1K, 2K, 4K (8K not offered here); up to 14 reference images |
| gemini | **Nano Banana 2.1** (default) | `gemini-nano-banana-2.1` | `flash`, `2.1` | GA | $0.0336 / image (1K; 2K $0.0504, 4K $0.113) | 1K, 2K, 4K; thinking defaults to medium |
| gemini | Nano Banana 2 | `gemini-3.1-flash-image` | `3.1-flash` | Legacy | $0.067 / image (1K; 512px $0.045, 2K $0.101, 4K $0.151) | Deprecated 2026-10-06 with no shutdown date; the only Gemini image model with 512px |
| gemini | Nano Banana 2 Lite | `gemini-3.1-flash-lite-image` | `lite` | GA | $0.034 / image (1K) |  |
| gemini | Nano Banana Pro | `gemini-3-pro-image` | `pro` | GA | $0.134 / image (1K-2K; 4K $0.24) |  |
| gemini | Nano Banana (2.5 Flash Image) | `gemini-2.5-flash-image` |  | Deprecated, shuts down 2027-03-15; use `--model lite` (Nano Banana 2 Lite) |  |  |
| gemini | Nano Banana 2 (preview) | `gemini-3.1-flash-image-preview` |  | Deprecated, shuts down 2026-06-25 |  |  |
| gemini | Nano Banana Pro (preview) | `gemini-3-pro-image-preview` |  | Deprecated, shuts down 2026-06-25 |  |  |
| grok | **Grok Imagine Image** (default) | `grok-imagine-image` |  | GA | $0.02 / image |  |
| imagineart | **ImagineArt 2.0** (default) | `imagineart-2.0` | `2.0` | GA | $0.045 / image | Text-to-image; 10 aspect ratios |
| grok | Grok Imagine Image 2.0 | `grok-imagine-image-2.0` | `pro`, `2.0`, `quality` | GA | $0.08 / image (medium, 2K) |  |

### Video

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| seedance | **Seedance 2.0** (default) | `seedance-2.0` | `quality`, `2.0` | GA | $0.3034 / second (720p 16:9) | 4-15 s, native audio |
| seedance | Seedance 2.0 Fast | `seedance-2.0-fast` | `fast` | GA | $0.2419 / second (720p 16:9) | 4-15 s, up to 720p, native audio |
| seedance | Seedance 2.5 Flash | `seedance-2.5-flash` | `2.5-flash`, `flash` | GA | $0.3024 / second (720p; 480p $0.1345) | Opt-in; the fast tier of 2.5, 4-30 s, up to 720p, native audio |
| seedance | Seedance 2.5 | `seedance-2.5` | `2.5` | GA | $0.473 / second (720p 16:9) | Opt-in; 4-30 s, native audio |
| omni | **Gemini Omni 1.2 Flash** (default) | `gemini-omni-1.2-flash` | `1.2` | GA | $1.5 in / $12 out per 1M tokens (video out about $0.07/s at 720p) | Google video default since 2026-11-05; 10 s unless asked, up to 15 s; native audio; billed in tokens, metered from the interaction |
| omni | Gemini Omni 1.1 Flash | `gemini-omni-1.1-flash` | `1.1` | Legacy | $1.5 in / $12 out per 1M tokens (billed as 1.2) | Deprecated with no shutdown date; Google routes it to gemini-omni-1.2-flash from 2026-12-10 |
| grok | **Grok Imagine Video 1.5** (default) | `grok-imagine-video-1.5` | `1.5` | GA | $0.14 / second (720p; 480p $0.08, 1080p $0.25) | 1-15 s, native audio; 720p unless `--resolution` says otherwise |
| grok | Grok Imagine Video 1.5 Lite | `grok-imagine-video-1.5-lite` | `lite`, `1.5-lite` | GA | $0.03 / second (720p; 480p $0.02) | 1-15 s, native audio |
| grok | Grok Imagine Video | `grok-imagine-video` | `classic` | Legacy | $0.085 / second (720p, from billed edits and extensions; 480p $0.05) | Previous generation; the only Grok model that edits and extends videos |
| kling | **Kling v3** (default) | `kling-v3` | `v3` | GA | $0.084 / second (`std` 720p, silent; 1080p $0.112) | 3-15 s, multi-shot; `std` 720p, `pro` 1080p |
| kling | Kling 4.0 | `kling-4.0` | `4.0` | GA | $0.157 / second (720p, no input video; 1080p $0.235) | Opt-in; 3-30 s, native audio, first and last frame; needs a single API key, not an ACCESS:SECRET pair |
| kling | Kling 3.0 Turbo | `kling-3.0-turbo` | `3.0-turbo` | GA | $0.112 / second (720p, audio included; 1080p $0.14) | 3-15 s, native audio, first frame only; needs a single API key, not an ACCESS:SECRET pair |
| kling | Kling v2.6 | `kling-v2-6` | `v2.6` | GA | $0.042 / second (`std` 720p, silent; 1080p $0.07) | 5 or 10 s |
| kling | Kling v2.5 Turbo | `kling-v2-5-turbo` | `v2.5-turbo`, `v2.5` | GA | $0.042 / second (`std` 720p; 1080p $0.07) | 5 or 10 s, no audio |
| imagineart | **ImagineArt Frame 1.0** (default) | `imagineart-frame-1.0` | `frame`, `1.0` | GA | $0.035 / second | Avatar video from a photo and a voice clip (both https URLs); billed per second of audio |
| runway | **Runway Gen-4.5** (default) | `gen4.5` |  | GA | $0.12 / second | 2-10 s, no audio |
| runway | Runway Gen-4 Turbo | `gen4_turbo` |  | GA | $0.05 / second | Image-to-video only, no audio |

### Speech

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| elevenlabs | **ElevenLabs v3** (default) | `eleven_v3` | `v3` | GA | $0.08 / 1K characters | 5,000 characters per request |
| elevenlabs | ElevenLabs Multilingual v2 | `eleven_multilingual_v2` | `multilingual`, `v2` | GA | $0.08 / 1K characters | 10,000 characters; steadiest on long form |
| elevenlabs | ElevenLabs Flash v2.5 | `eleven_flash_v2_5` | `flash` | GA | $0.04 / 1K characters | 40,000 characters; lowest latency |
| gemini | **Gemini 3.8 Flash TTS** (default) | `gemini-3.8-flash-tts` | `flash` | GA | $0.0135 / minute (audio out; until 2026-12-31, then $0.027 / minute) | WAV; 30 prebuilt voices, style directions; 130+ languages |
| gemini | Gemini 3.8 Flash-Lite TTS | `gemini-3.8-flash-lite-tts` | `lite`, `flash-lite` | GA | $0.009 / minute (audio out; until 2026-12-31, then $0.018 / minute) | Cheaper and faster; 100+ languages |
| openai | **GPT-4o mini TTS** (default) | `gpt-4o-mini-tts` |  | Deprecated, shuts down 2027-01-06; use `--tts gemini`, `elevenlabs`, or `kokoro` |  |  |
| openai | TTS-1 | `tts-1` |  | Deprecated, shuts down 2027-01-06; use `--tts gemini`, `elevenlabs`, or `kokoro` | $0.015 / 1K characters |  |
| openai | TTS-1 HD | `tts-1-hd` |  | Deprecated, shuts down 2027-01-06; use `--tts gemini`, `elevenlabs`, or `kokoro` | $0.03 / 1K characters |  |
| kokoro | **Kokoro 82M** (default) | `onnx-community/Kokoro-82M-v1.0-ONNX` | `kokoro` | GA | $0 / 1K characters | Runs locally; ~90 MB download on first use |

### Music

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| elevenlabs | **ElevenLabs Music v2.5** (default) | `music_v2_5` |  | GA | $0.15 / minute |  |

### Sound effects

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| elevenlabs | **ElevenLabs Sound Effects v2** (default) | `eleven_text_to_sound_v2` |  | GA | $0.12 / minute | 0.5-30 s |

### Transcription

| Provider | Model | ID | Aliases | Status | Price | Notes |
|---|---|---|---|---|---|---|
| elevenlabs | **ElevenLabs Scribe v2** (default) | `scribe_v2` | `scribe` | GA | $0.22 / hour | Word timestamps; first choice of `--stt auto` when ELEVENLABS_API_KEY is set |
| openai | **Whisper** (default) | `whisper-1` |  | Deprecated, shuts down 2027-02-26; use `--stt elevenlabs` (Scribe v2) | $0.006 / minute | Only OpenAI model with word timestamps |

### Choosing a model

| Command | Flag | Values |
|---|---|---|
| `vibe generate image -p openai` | `-m` | `2.5` (default), `flare`, `2.6`, `2.6-flare`, `2` |
| `vibe generate image -p gemini` | `-m` | `3`, `flash` (default), `3.1-flash`, `lite`, `pro`, `gemini-2.5-flash-image` |
| `vibe generate image -p grok` | `-m` | `grok-imagine-image` (default), `pro` |
| `vibe generate image -p imagineart` | `-m` | `2.0` (default) |
| `vibe generate video -p seedance` | `--seedance-model` | `quality` (default), `fast`, `2.5-flash`, `2.5` |
| `vibe generate video -p omni` | none | `1.2` (default) |
| `vibe generate video -p grok` | `--grok-model` | `1.5` (default), `lite`, `classic` |
| `vibe generate video -p kling` | `--kling-model` | `v3` (default), `4.0`, `3.0-turbo`, `v2.6`, `v2.5-turbo` |
| `vibe generate video -p runway` | `--runway-model` | `gen4.5` (default), `gen4_turbo` |
| `vibe generate video -p imagineart` | none | `frame` (default) |

<!-- END GENERATED: model catalog -->

`vibe generate motion` takes `-m` with a Claude or Gemini text alias; `vibe generate motion --help` lists them.
`vibe schema <command>` is the source of truth for every flag.

## Keys

| Provider | Key | Used for |
|---|---|---|
| OpenAI | `OPENAI_API_KEY` | GPT Image, text, Whisper transcription, OpenAI TTS |
| Anthropic | `ANTHROPIC_API_KEY` | Claude text: storyboard drafts and revisions, motion, translation |
| Google | `GOOGLE_API_KEY` | Gemini text, Nano Banana images, Omni video, Gemini TTS |
| xAI | `XAI_API_KEY` | Grok video and images |
| fal.ai | `FAL_API_KEY` | Seedance video |
| Runway | `RUNWAY_API_SECRET` | Runway video |
| Kling | `KLING_API_KEY` | Kling video; 4.0 and 3.0 Turbo need a single API key, legacy `ACCESS:SECRET` pairs run v3 and v2.x only |
| ElevenLabs | `ELEVENLABS_API_KEY` | TTS, music, sound effects, voice clone, Scribe transcription |
| Replicate | `REPLICATE_API_TOKEN` | MusicGen music (weights are CC-BY-NC: not for commercial use) |
| ImagineArt | `IMAGINE_API_KEY` | ImagineArt 2.0 images, Frame 1.0 avatar video |
| ImgBB | `IMGBB_API_KEY` | Temporary hosting for local images sent to providers that only take URLs |

Set them with `vibe setup` or in the environment.
Without `-p`, the provider depends on which keys are set; public examples pass `-p` so the key a command needs is obvious.
Kokoro narration runs locally and needs no key.

## Provider behavior

What the catalog cannot say: how each provider takes its inputs and where it refuses.

### Images

- Images are saved in the format the output file name asks for; when a provider returns JPEG for a `.png` path, VibeFrame converts it with FFmpeg.
- Edits take up to 14 reference images on Gemini, 16 on OpenAI, and 1 on Grok. ImagineArt 2.0 here is text-to-image only.
- Gemini takes 14 aspect ratios (`1:1`, `1:4`, `1:8`, `2:3`, `3:2`, `3:4`, `4:1`, `4:3`, `4:5`, `5:4`, `8:1`, `9:16`, `16:9`, `21:9`); Grok takes 14 including `19.5:9`, `20:9`, and `auto`; OpenAI maps the aspect ratio to the nearest of its three sizes.
- A build asks for each keyframe at its clip's ratio, so 16:9 clips are not cropped from 3:2 stills.

### Video

| Provider | Image input | Notes |
|---|---|---|
| Seedance (fal.ai) | URL only; local files are uploaded through ImgBB | Refuses image-to-video inputs that show a recognizable face (below). |
| Grok | URL or data URI | $0.01 per input image on top of the clip. Takes continue with `vibe take extend` and `vibe take edit` (through the classic model). |
| Kling | URL only; local files are uploaded through ImgBB | `--end-image` sets a last frame on 4.0 only; 4.0 and 3.0 Turbo follow the first frame's aspect ratio. |
| Runway | URL or data URI | Gen-4 Turbo is image-to-video only. |
| ImagineArt Frame | URL only (photo and voice clip) | Avatar model: a photo plus an audio clip, both public https URLs, prompt optional. 480p or 720p, billed per second of audio. |
| Gemini Omni | Inline base64 (first frame; `--last-frame` adds an end frame) | Interactions API (`POST /v1beta/interactions`), 16:9 or 9:16, 360p or 720p (1080p and 4K are upscaled). VibeFrame sends no duration, so clips are 10 s. Edits and extensions are follow-up turns (`previous_interaction_id`), through `vibe take edit` and `vibe take extend`. SynthID watermark. |

> **Seedance refuses a recognizable face.**
> ByteDance's likeness policy returns a deterministic HTTP 422 ("The images or videos provided may contain likenesses of real people") for keyframes where a face is clearly visible, AI-generated faces included.
> Hands-only or back-of-head shots pass, and retrying does not help.
> `vibe build` falls back to Runway for such beats when `RUNWAY_API_SECRET` is set; you can also pin a beat with a `provider:` cue to Grok, Kling, or Runway.
> Omni is no fallback: it does not accept recognizable real people either.

### Audio

- `--tts auto` tries ElevenLabs, then Gemini, then OpenAI, then Kokoro, by which keys are set.
- Gemini TTS returns WAV with 30 prebuilt voices (default Kore); long narration is made in sentence chunks, as with Kokoro.
- Kokoro runs locally (Apache 2.0), downloads about 90 MB on first use, speaks English only, and ships inside the Claude Desktop extension.
- `--stt auto` uses ElevenLabs Scribe when its key is set, else OpenAI Whisper; both return word timestamps.
- OpenAI TTS shuts down on 2027-01-06 and Whisper on 2027-02-26 (the catalog's Status column says what replaces them).

### Text

`vibe storyboard revise` and `vibe init --from` (when a key is set) make one bounded call to the default text model of the first provider whose key is set (`ANTHROPIC_API_KEY`, then `GOOGLE_API_KEY`, then `OPENAI_API_KEY`), or of the one `--composer` names.
Replies are JSON Schema structured output, and no request sends `temperature`.
VibeFrame has no agent loop of its own: your coding agent or an MCP host drives `vibe`.

### Removed providers

- Veo 3.1 shut down on 2026-10-22 and was removed in 0.116.0; `-p veo` and `video: veo` fail before any request and point to Omni.
- `-p fal`, the old name for `-p seedance`, was removed in 0.116.0.

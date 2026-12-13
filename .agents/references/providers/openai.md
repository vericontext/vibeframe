---
provider: openai
checked: 2026-12-13
env: [OPENAI_API_KEY]
models_endpoint: openai
models_in_use:
  - gpt-5.4-mini                # text default: storyboard, translate-srt
  - gpt-image-2.5-sunburst      # image default
  - gpt-image-2.5-flare         # image `flare`
  - gpt-image-2.6-sunburst      # image `2.6`
  - gpt-image-2.6-flare         # image `2.6-flare`
  - gpt-image-2                 # image `2`; shuts down 2027-02-10
  - gpt-4o-mini-tts             # TTS default; shuts down 2027-01-06
  - whisper-1                   # transcription with word timestamps; shuts down 2027-02-26
  - tts-1                       # TTS option; shuts down 2027-01-06
  - tts-1-hd                    # TTS option; shuts down 2027-01-06
models_recommended:
  - gpt-6-luna                  # cheaper text default candidate
---

# OpenAI

VibeFrame uses OpenAI for text tasks (storyboard drafts and revisions, narration script, SRT translation), image generation and editing on GPT Image, narration TTS, and Whisper transcription with word timestamps for captions and jump cuts.
Several of these model IDs are already shut down or have shutdown dates inside the next six months.

## Models

Prices are USD per 1M input / output tokens on Standard processing unless noted.

| ID | Kind | Status | Price | Notes |
|---|---|---|---|---|
| `gpt-6-astra` | text+image, reasoning | GA, flagship | $10 / $50 | 1.05M context; Chat Completions without tools only; no `none` effort (docs) |
| `gpt-6.1-sol` | text+image, reasoning | GA | $2 / $10 | Chat Completions without tools only; no `none`/`minimal` effort (docs) |
| `gpt-6-sol` | text+image, reasoning | GA | $2 / $10 | Chat Completions tools only with `reasoning_effort: "none"` (docs) |
| `gpt-6-luna` | text+image, reasoning | GA | $0.10 / $0.50 | Same Chat Completions tool rule as 6 Sol (docs) |
| `gpt-5.6-sol` / `-terra` / `-luna` | text+image, reasoning | GA | $4/$20, $2/$12, $0.20/$1.20 | Terra is the "mini" tier and the named replacement for `gpt-5-mini` (docs) |
| `gpt-5.4-mini` | text+image, reasoning | GA, no shutdown listed | $0.75 / $4.50 | **In use, our text default.** 400K context, default effort `none` (docs) |
| `gpt-5-mini` | text+image, reasoning | **Shuts down 2026-12-11** | $0.25 / $2 | No longer used; every text call reads `defaultModel("openai", "llm")`. Alias resolves to `gpt-5-mini-2025-08-07`, which is on the deprecation list (docs) |
| `gpt-image-2.5-sunburst` | image gen/edit | GA, newest | $8 in / $30 out (image tokens) | **In use, our default.** Quality `low`..`max`, `auto`; best for edit precision (docs) |
| `gpt-image-2.5-flare` | image gen/edit | GA, newest | $8 / $30 (image tokens) | Fastest everyday generation (docs) |
| `gpt-image-2.6-sunburst` / `-2.6-flare` | image gen/edit | GA 2026-11-04 | $8 / $30 (image tokens), same as 2.5 | **In use** (`--model 2.6`, `2.6-flare`). Adds SVG, animated GIF, and `complexity` (low/medium/high, default high); alias only, no dated snapshot; per-image prices not stated (docs, 2026-12-13) |
| `gpt-image-2` | image gen/edit | **Shuts down 2027-02-10**, replacement 2.6 | $8 / $30 (image tokens) | **In use** (`--model 2`). 1024x1024: $0.006 low, $0.053 medium, $0.211 high (docs) |
| `gpt-image-1.5` | image gen/edit | **Shut down 2026-12-01** | - | Removed from the catalog 2026-12-13; absent from `/v1/models` (probe) |
| `dall-e-3`, `dall-e-2` | image | **Shut down 2026-05-12** | - | No longer referenced. Absent from `/v1/models` (probe, docs) |
| `gpt-4o-mini-tts` | TTS | **Snapshots shut down 2027-01-06** | $0.60 text in, $12 audio out | **In use, default.** Max 2000 input tokens (docs) |
| `tts-1` / `tts-1-hd` | TTS | **Shut down 2027-01-06** | $15 / $30 per 1M chars | **In use** (opt-in) (docs) |
| `gpt-transcribe` | STT | GA | $0.0045 / min | Recommended file transcription model; no word timestamps documented (docs) |
| `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` | STT | **Shut down 2027-02-26** | $0.006, $0.003 / min | `json` output only (docs) |
| `whisper-1` | STT | **Shuts down 2027-02-26** | $0.006 / min | **In use.** The only model documented for word/segment timestamps (docs) |

## API shape

- Base URL `https://api.openai.com/v1`, auth `Authorization: Bearer $OPENAI_API_KEY`; all calls we make are synchronous.
- Text: `POST /chat/completions` with `model`, `messages`, `tools`, `tool_choice`, `response_format`, `max_completion_tokens`; we read `choices[0].message.content` and `.tool_calls` (docs).
  OpenAI's own docs now point new work at `POST /responses` (`input`, `text.format`, `reasoning.effort`, `max_output_tokens`) (docs).
- Images: `POST /images/generations` (JSON) and `POST /images/edits` (multipart with repeated `image[]` parts plus optional `mask`, or JSON with `images: [{image_url | file_id}]`); the response is `data[].b64_json` for GPT Image models (docs).
  Up to 16 input images per edit for GPT Image models; mask and image must share format and size and be under 50 MB (docs).
- TTS: `POST /audio/speech` with `model`, `input`, `voice`, optional `instructions`, `response_format` (default mp3), `speed`; body is raw audio (docs).
- STT: `POST /audio/transcriptions` multipart with `file`, `model`, `response_format`, `timestamp_granularities[]`; 25 MB file limit; formats flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm (docs).
- Errors: JSON with an `error` object carrying a human-readable `message`; our image provider reads `error.message`, and the probe 400s below quote that message.

## Gotchas

- **`max_tokens` is rejected on reasoning models.** `gpt-5-mini` returned 400 "Unsupported parameter: 'max_tokens' ... Use 'max_completion_tokens' instead." (probe).
  The reference marks `max_tokens` deprecated and says `max_completion_tokens` includes reasoning tokens (docs).
- **Only the default `temperature` works on reasoning models.** `gpt-5-mini` with `temperature: 0.2` returned 400 "Only the default (1) value is supported." (probe).
  On GPT-6, remove `temperature`, `top_p`, `top_logprobs`, and `logprobs` whenever effort is not `none` (docs).
- **Reasoning eats the output budget.** A `gpt-5-mini` call spent 3584 of 4096 completion tokens on reasoning (probe); OpenAI suggests reserving at least 25,000 tokens while experimenting (docs).
- **GPT-6 tool calling on Chat Completions:** `gpt-6-astra` and `gpt-6.1-sol` accept Chat Completions only without tools; `gpt-6-sol` and `gpt-6-luna` allow function calling there only with `reasoning_effort: "none"`; use the Responses API for reasoning with tools (docs).
- **`json_object` (JSON mode) only guarantees valid JSON, not a schema**, and the word "JSON" must appear in the context or the API errors (docs).
  Asked for a bare array under `json_object`, `gpt-5-mini` returned an object `{"0": {"error": "Invalid response format..."}}` (probe).
  Structured Outputs (`json_schema`, `strict: true`) enforce the schema, but the root must be an object, not `anyOf` (docs).
- **`/v1/models` is not a reliable liveness check.** It still lists `sora-2`, `gpt-5-codex`, `gpt-5.1-codex`, and `gpt-4o-search-preview-2025-03-11`, all past their documented shutdown dates (probe, docs).
  It does correctly omit `dall-e-2` and `dall-e-3` (probe).
- **GPT Image models ignore `response_format`**; they always return base64 (docs).
  `size` accepts custom `WxH` on `gpt-image-2` and 2.5: edges multiples of 16, max edge 3840, ratio within 3:1, 655,360 to 8,294,400 total pixels; above 2560x1440 is experimental (docs).
  `xhigh` and `max` quality exist only on the 2.5 models; earlier models stop at `high` (docs).
  `input_fidelity` must be omitted for `gpt-image-2` (docs).
  Transparent backgrounds need `background: "transparent"` with `png` or `webp` output (docs).
- **Image pricing is token based**, so per-image cost varies by size and quality; Responses-only cached input rates do not apply to `/images/edits` (docs).
- **TTS voices:** 13 voices on `gpt-4o-mini-tts` (`marin` and `cedar` recommended), but `tts-1`/`tts-1-hd` support only `alloy`, `ash`, `coral`, `echo`, `fable`, `onyx`, `nova`, `sage`, `shimmer` (docs).
- **TTS has no `/audio/speech` successor.** The named replacement for every TTS model, `gpt-realtime-2.1-mini`, lists `v1/audio/speech` as not supported (docs).
- **Word timestamps are Whisper-only.** The transcription guide says to use `whisper-1` for word or segment timestamps, `timestamp_granularities` requires `verbose_json`, and `gpt-4o-transcribe`/`-mini` accept only `json` (docs).
  `whisper-1` shuts down 2027-02-26 and its named replacements (`gpt-transcribe`, `gpt-live-transcribe`) document no word timestamps (docs).
- **`gpt-transcribe` uses `languages` (array)**, not `language`; sending both is an error (docs).

## In our code

Every model ID comes from the catalog (`packages/ai-providers/src/catalog/catalog.ts`) through `defaultModel()` / `findModel()`; none is hardcoded at a call site.

- `packages/ai-providers/src/openai/openai-text.ts` - the text contract (`generateText`, used by `storyboard revise`) on `POST /responses`: `instructions`, `input`, `max_output_tokens`, `store: false`, `text.format` `json_schema` with `strict: true`; reads `output[].content[]` `output_text`, treats a `refusal` part or `content_filter` as moderation and `status: "incomplete"` as a cut-off reply. Live on `gpt-5.4-mini` 2026-10-16 (probe).
- `packages/ai-providers/src/openai/OpenAIProvider.ts` - `generateNarrationScript` on Chat Completions (`max_completion_tokens: 16384`, `json_object`).
- `packages/ai-providers/src/openai/openai-storyboard.ts` - storyboard draft on Chat Completions with `json_object` and a `{"segments": [...]}` wrapper.
- `packages/cli/src/commands/_shared/translate-texts.ts` - SRT and scene text translation on Chat Completions (`edit translate-srt`).
- `packages/ai-providers/src/openai-image/OpenAIImageProvider.ts` - `GPTImageModel` (2.5 Sunburst, 2.5 Flare, 2, 1.5); default from the catalog (`gpt-image-2.5-sunburst`); JSON `/images/generations` and multipart `/images/edits` with `image[]`; quality `low`/`medium`/`high` only.
- `packages/cli/src/commands/_shared/openai-image.ts` - CLI aliases to catalog IDs for cost estimates; unknown aliases resolve to the default.
- `packages/ai-providers/src/openai-tts/OpenAiTtsProvider.ts` - `gpt-4o-mini-tts` default, `tts-1`/`tts-1-hd` opt-in; rejects voices `tts-1` does not support.
- `packages/ai-providers/src/whisper/WhisperProvider.ts` - `whisper-1`, `verbose_json`, `timestamp_granularities[]`; captions, `edit jump-cut`, and every other transcribing command reach it with `--stt openai`, or with `--stt auto` when no ElevenLabs key is set (`packages/cli/src/commands/_shared/transcription.ts`).
- Cost metering: `openai-text.ts` records Responses `usage.input_tokens` / `usage.output_tokens` (reasoning tokens are part of output), `translate-texts.ts` records Chat Completions `usage.prompt_tokens` / `usage.completion_tokens` (code). Whisper is billed per minute ($0.006, Models table), from the `verbose_json` `duration` when present, else the uploaded WAV/MP3 length, else the last timestamp (marked estimated). `tts-1`/`tts-1-hd` are billed per character ($15 / $30 per 1M). `gpt-4o-mini-tts` bills audio tokens that `/audio/speech` does not report, so the catalog leaves it unpriced and its cost is reported as the tier upper bound with `costEstimated: true`.

## Recommended changes

1. Widen the quality type to the 2.5 and 2.6 models' `xhigh`/`max` and custom `WxH` sizes, and consider 2.6 Sunburst as the default before `gpt-image-2` shuts down on 2027-02-10.
2. Plan the TTS exit before 2027-01-06: no documented model will serve `/audio/speech`. Decided 2026-10-28: Gemini TTS (`--tts gemini`) was added and `--tts auto` now tries it before OpenAI; OpenAI TTS stays until the shutdown and is removed then.
3. Remove Whisper before 2027-02-26, since `whisper-1` is the only documented word-timestamp model. ElevenLabs Scribe v2 is the word-timing source now (first choice of `--stt auto`, see `elevenlabs.md`); check `gpt-transcribe` live for `verbose_json` support before keeping an OpenAI option.
4. Move narration script and storyboard drafts from Chat Completions `json_object` to the Responses text contract with `json_schema` (`strict: true`), as `storyboard revise` already does, and drop the `segments` wrapper prompt.

## Sources

All opened 2026-10-04.

- https://developers.openai.com/api/docs/models (and `.md`)
- https://developers.openai.com/api/docs/deprecations (and `.md`)
- https://developers.openai.com/api/docs/pricing (and `.md`)
- https://developers.openai.com/api/docs/models/gpt-6-astra, gpt-6-sol, gpt-6-luna, gpt-6.1-sol, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5-mini, gpt-5.4, gpt-5.4-mini
- https://developers.openai.com/api/docs/models/gpt-image-2, gpt-image-2.5-flare, gpt-image-2.5-sunburst, gpt-image-2.6-sunburst, gpt-image-2.6-flare
- https://developers.openai.com/api/docs/models/gpt-4o-mini-tts, gpt-realtime-2.1-mini, gpt-transcribe, gpt-4o-transcribe, whisper-1, gpt-live-transcribe
- https://developers.openai.com/api/docs/guides/latest-model
- https://developers.openai.com/api/docs/guides/reasoning
- https://developers.openai.com/api/docs/guides/structured-outputs
- https://developers.openai.com/api/docs/guides/image-generation
- https://developers.openai.com/api/docs/guides/text-to-speech
- https://developers.openai.com/api/docs/guides/speech-to-text
- https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
- https://developers.openai.com/api/reference/resources/images/methods/edit
- https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create
- Live probe from this repo's key: `GET /v1/models` and `POST /v1/chat/completions` on `gpt-5-mini` with `max_tokens`, `temperature`, and `json_object`.

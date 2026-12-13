---
provider: google
checked: 2026-12-13
env: [GOOGLE_API_KEY]
models_endpoint: gemini
models_in_use:
  - gemini-3.8-flash            # text default: analysis, review, storyboard, motion `gemini`
  - gemini-3.1-pro-preview      # `pro` alias, motion `gemini-3.1-pro`
  - gemini-4-argon              # `argon` alias, opt-in
  - gemini-3.6-flash            # `flash-3.6` alias
  - gemini-3.5-flash            # `flash-3.5` alias; deprecated 2026-10-08, routed to 3.6 Flash
  - gemini-2.5-flash            # `flash-2.5` alias; restricted for new projects since 2026-09-18
  - gemini-2.5-pro              # `pro-2.5` alias; no longer a suggested motion choice
  - gemini-3-flash-preview      # `flash-3` alias
  - gemini-nano-banana-3        # image `3`, `latest`; GA 2026-12-08
  - gemini-nano-banana-2.1      # image default (`flash`, `2.1`)
  - gemini-3.1-flash-image      # image `3.1-flash`; deprecated 2026-10-06, no shutdown date
  - gemini-3.1-flash-lite-image # image `lite`
  - gemini-3-pro-image          # image `pro`
  - gemini-2.5-flash-image      # explicit pass-through only; shuts down 2027-03-15
  - gemini-3.1-flash-image-preview  # explicit pass-through only; past its 2026-06-25 shutdown date
  - gemini-3-pro-image-preview  # explicit pass-through only; past its 2026-06-25 shutdown date
  - gemini-omni-1.2-flash       # Google video default (`-p omni`, auto-resolved); GA 2026-11-05
  - gemini-omni-1.1-flash       # catalog `legacy`; Google routes it to 1.2 from 2026-12-10
  - gemini-3.8-flash-tts        # narration default (`--tts gemini`, `-m flash`)
  - gemini-3.8-flash-lite-tts   # narration `-m lite`
models_recommended: []
---

# Google (Gemini API)

VibeFrame uses one `GOOGLE_API_KEY` on the Gemini Developer API for text and vision (storyboards, motion code, video review), Nano Banana image generation and editing, Gemini Omni video generation, editing, and extension, and Gemini TTS narration (`--tts gemini`, since 2026-10-28).
We do not call Lyria or Gemini Transcribe yet; they are listed below because they share the key and are the obvious next integrations.

## Models

Status is as of 2026-10-04.
Prices are paid tier, Standard, USD.

### Text and vision

| ID | Status | Price in / out per 1M | Notes |
|---|---|---|---|
| `gemini-4-argon` | GA 2026-10-13 (docs, changelog) | $2.00 / $10.00 until 2026-11-30, then $4.00 / $20.00; paid tier only (docs) | Flagship. Thinking `low` `medium` (default) `high`; 1M context shared by input and output; no explicit caching; `temperature`/`top_p`/`top_k` ignored; Google recommends `max_output_tokens` >= 32,768 and client timeouts >= 15 min (docs). Answered our text contract with `responseJsonSchema` in ~5 s (probe 2026-10-17). |
| `gemini-3.8-flash` | GA 2026-09-02 (docs) | $0.75 / $3.75 intro until 2026-12-31, then $1.50 / $7.50 (docs) | Default thinking `medium`; levels `low` `medium` `high`; `minimal` returns an error (docs). Agentic video supported (docs). |
| `gemini-3.7-flash` | GA 2026-08-13 (docs) | same intro pricing as 3.8 (docs) | Same thinking levels as 3.8, `minimal` errors (docs). Agentic video supported (docs). |
| `gemini-3.6-flash` | GA 2026-07-21 (docs) | same intro pricing as 3.8 (docs) | Levels `minimal` to `high`, default `medium` (docs). Named replacement for `gemini-3-flash-preview` (docs). |
| `gemini-3.5-flash` | deprecated 2026-10-08, no shutdown date; requests route to `gemini-3.6-flash` (changelog) | no longer on the pricing page (docs) | Catalog marks it `legacy` with `--model flash` as the replacement. Still listed (probe 2026-10-17). |
| `gemini-3.5-flash-lite` | GA 2026-07-21 (docs) | $0.30 / $2.50 (docs) | Default thinking `minimal` (docs). Agentic video supported (docs). |
| `gemini-3.1-flash-lite` | GA, shutdown 2027-05-07 (docs) | $0.25 / $1.50 (docs) | Replace with 3.5 Flash-Lite (docs). |
| `gemini-3.1-pro-preview` | preview, no shutdown date (docs) | $2.00 / $12.00 up to 200k prompt (docs) | Levels `low` `medium` `high`, default `high`; no free API tier (docs). |
| `gemini-3-flash-preview` | preview, no shutdown date, replacement 3.6 Flash (docs) | $0.50 / $3.00 (docs) | Pricing page labels it "legacy" (docs). |
| `gemini-3-pro-preview` | shut down 2026-03-09, now points to 3.1 Pro preview (docs) | - | `GET /models/gemini-3-pro-preview` still returns 200 (probe). |
| `gemini-2.5-flash`, `gemini-2.5-pro` | not deprecated, access limited since 2026-09-18 (docs) | 2.5 Flash $0.30 / $2.50; 2.5 Pro $1.25 / $10.00 (docs) | Only projects that used 2.5 before keep access; new projects are told to use 3.5 Flash-Lite or 3.8 Flash (docs). Still listed (probe). |

All 3.x text models: 1,048,576 input and 65,536 output tokens (docs).

### Image (Nano Banana)

| ID | Status | Price | Notes |
|---|---|---|---|
| `gemini-nano-banana-3` (Nano Banana 3) | GA 2026-12-08, paid tier only (changelog) | $0.0336 1K, $0.0504 2K, $0.113 4K, $0.3402 8K (docs) | `--model 3` or `latest`. Adds 8K (v1beta only; not offered by our size list), alpha transparency, layers and segmentation; drops PDF input; up to 14 reference images; 65,536 output tokens (docs, 2026-12-13). Not yet probed. |
| `gemini-nano-banana-2.1` (Nano Banana 2.1) | GA 2026-10-06; replaces 3.1 Flash Image (changelog) | $0.0336 1K, $0.0504 2K, $0.113 4K (docs) | Our image default. Sizes `1K` `2K` `4K`, no 512px; thinking `minimal` `medium` (default) `high`; web and Image Search grounding; up to 14 reference images; 131,072 input / 32,768 output tokens (docs). Works on `generateContent` with our payload (probe 2026-10-17, one 1K image). |
| `gemini-3.1-flash-image` (Nano Banana 2) | GA 2026-05-28, deprecated 2026-10-06 with no shutdown date (changelog) | $0.045 at 512px, $0.067 1K, $0.101 2K, $0.151 4K (docs) | Sizes `512px` `1K` `2K` `4K`; 14 aspect ratios including `1:4` `4:1` `1:8` `8:1`; thinking `minimal` (default) or `high`; Image Search grounding; accepts video input (docs). |
| `gemini-3.1-flash-lite-image` (Nano Banana 2 Lite) | GA 2026-06-30 (docs) | $0.0336 per 1K image (docs) | 1K only, 2K/4K unsupported; no Search grounding; thinking `minimal` or `high` (docs). |
| `gemini-3-pro-image` (Nano Banana Pro) | GA 2026-05-28 (docs) | $0.134 per 1K/2K, $0.24 per 4K (docs) | 10 aspect ratios, sizes `1K` `2K` `4K`; thinking always on; Search grounding; up to 14 reference images (docs). |
| `gemini-2.5-flash-image` (Nano Banana) | deprecated, shutdown 2027-03-15, replacement `gemini-3.1-flash-lite-image` (docs, rechecked 2026-10-17; the 2026-10-04 note said 2026-10-02) | $0.039 per image (docs) | 1024px class only, 10 aspect ratios, best with 3 or fewer input images (docs). Still listed (probe). |
| `gemini-3.1-flash-image-preview` | shutdown 2026-06-25 (docs) | - | Still listed and GET returns 200 (probe). Not called. |
| `gemini-3-pro-image-preview` | shutdown 2026-06-25 (docs) | - | Still listed (probe). Not called. |
| `imagen-4.0-*` | shut down 2026-08-17 (docs) | - | GET returns 404 (probe). |

Conflict: the deprecations page says the two image previews and `gemini-2.5-flash-image` are past shutdown, but `/v1beta/models` still lists all three (probe).
Treat listing as "not yet removed", not as "supported"; generation was not tested.
Image sizes must use an uppercase `K`; lowercase such as `1k` is rejected (docs).

### Video generation

| ID | Status | Price | Notes |
|---|---|---|---|
| `gemini-omni-1.2-flash` | GA 2026-11-05, paid tier only (changelog) | $1.50 in, $12 per 1M video out, about $0.07/s at 720p (docs) | **Our video default since 2026-12-13.** Interactions API, `response_format` with `aspect_ratio` (16:9, 9:16), `resolution` (360p, 720p default, 1080p and 4k upscaled), `duration` 3-15 s (default 10); up to 6 reference images; `previous_interaction_id` for edits and extensions (docs). |
| `gemini-omni-1.1-flash` | GA 2026-08-27; deprecated, Google routes requests to 1.2 from 2026-12-10, no shutdown date (docs) | was $17.50 per 1M video out | Kept in the catalog as `legacy`, priced as 1.2. | Interactions API only. 3-10 s clips, 24 fps, `360p` `720p` (default) `1080p` `4k`; 1080p and 4K are upscaled (docs). Paid tier only (docs). |
| `gemini-omni-flash-preview` | changelog says deprecated 2026-09-30 (docs) | same as GA (docs) | Not in the deprecations table, still listed (probe 2026-11-02). Not called; `-p omni` uses `gemini-omni-1.1-flash`. |
| `veo-3.1-*` | shut down 2026-10-22, replacement Omni 1.1 Flash (docs) | - | Gone from `/models` by 2026-10-24 (probe). VibeFrame removed Veo in 0.116.0. |
| `veo-3.0-*`, `veo-2.0-*` | shut down (previews 2025-11-12, GA 2026-06-30) (docs) | - | `veo-3.0-generate-preview` returns 404 (probe). |

Omni editing and extension: multi-turn edits chain with `previous_interaction_id` (docs).
Extension appends 3-10 s per turn, up to 40 s total, using the last 10 s as context (docs).
Uploaded videos for edit or extend must be 10 s or less; uploaded-video edit and extend are blocked in the EEA, CH, and UK (docs).
`video_config.task` values are `text_to_video`, `image_to_video` (1 or 2 images for first and last frame), `reference_to_video`, `edit`, `extend`; docs advise prompting first because `task` adds constraints (docs).
Likeness policy: uploading or editing images of certain recognizable people is not supported, and images of minors cannot be uploaded or edited in the EEA, CH, and UK (docs).
Video references: at most 3 clips of 3 s each, their audio is ignored, and audio references are unsupported (docs).
System instructions, `temperature`, `top_p`, stop sequences, and negative prompts are not supported on Omni (docs).

### Video understanding

| Mode | Models | Tokens | Notes |
|---|---|---|---|
| Static (default) | all Gemini models (docs) | about 100 tokens/s at low media resolution, about 300/s otherwise; frames 66 or 258 tokens, audio 32 tokens/s (docs) | 1 fps sampling. 1M-context models take about 3 h of video at low resolution or 1 h at high (docs). |
| Agentic (`processing: "agentic"`) | 3.8 Flash, 3.7 Flash, 3.6 Flash, 3.5 Flash-Lite (docs) | up to 88% fewer tokens on long video, billed as thought and tool-use tokens (docs) | Not on 3.5 Flash, our default (docs). Use streaming or `background` for long runs (docs). |

Input limits: inline data under 100 MB per the guide's table, but the same page says to switch to the File API above 20 MB total request size (docs).
File API: 2 GB per file, 20 GB per project, files deleted after 48 h (docs); the video guide's table says 20 GB paid / 2 GB free instead (docs).
Public YouTube URLs work, with an 8 h/day cap on the free tier (docs).

### Music, speech, transcription

| ID | Status | Price | Notes |
|---|---|---|---|
| `lyria-3.5` | GA 2026-09-03 (docs) | $0.08 per song (docs) | Full songs, 44.1 kHz stereo MP3 (WAV via `response_format`), text and image input, Interactions API (docs). |
| `lyria-3-clip-preview` | preview, no shutdown date (docs) | $0.04 per 30 s clip (docs) | `lyria-3-pro-preview` is replaced by `lyria-3.5` (docs). |
| `gemini-3.8-flash-tts` | GA 2026-09-22, no shutdown date (changelog, deprecations, checked 2026-10-28) | $0.50 in / $9.00 audio out per 1M until 2026-12-31, then $1.00 / $18.00; audio is 25 tokens/s, so about $0.0135/min, then $0.027/min; free tier available; Batch half price (pricing, 2026-10-28) | Our narration default. 8,192 input / 16,384 output tokens, so about 11 min of audio per request (model card). 130+ languages, auto-detected; single and two-speaker; voice design and replication; no thinking, caching, or structured output (model card). |
| `gemini-3.8-flash-lite-tts` | GA 2026-09-22, no shutdown date (changelog, deprecations) | $0.50 in / $6.00 audio out per 1M until 2026-12-31, then $1.00 / $12.00; about $0.009/min, then $0.018/min (pricing) | Same API schema and limits as Flash TTS, 100+ languages; named replacement for `gemini-3.1-flash-tts-preview` (model card). |
| `gemini-3.1-flash-tts-preview` | preview, shutdown 2026-11-17, replacement 3.8 Flash or Flash-Lite TTS (deprecations) | $1.00 in / $20.00 out per 1M (pricing) | Not called. |
| `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts` | preview, shutdown 2026-11-17 (deprecations) | 2.5 Flash $0.50 / $10.00 (pricing) | Not called. |
| `gemini-3.5-transcribe` | GA 2026-08-26 (docs) | about $0.005/min blended (docs) | Up to 1 h per request, 30 min with diarization or word timestamps; 85+ languages (docs). |

### Speech (TTS)

Checked 2026-10-28 against the speech guide (last updated 2026-10-12), both model cards (2026-10-09), pricing (2026-10-27), deprecations (2026-10-22), changelog, and the Interactions API reference.

- Endpoint: the speech guide documents only `POST /v1beta/interactions` (docs). The model card also lists generateContent, but the guide has no generateContent example and no `responseModalities`/`speechConfig` field any more (docs). We use Interactions.
- Request: `model`, `input: [{type: "user_input", content: [{type: "text", text, annotations?: [{type: "speech_metadata", style}]}]}]`, `response_format: {type: "audio", mime_type, sample_rate}`, `generation_config.speech_config: [{voice}]` (docs). `speech_config` is an array for one speaker and `{mode: "conversational", speakers: [{speaker, voice}]}` for two; each turn then names its speaker in `speech_metadata.speaker` (docs).
- `response_format.mime_type`: `audio/wav` (unary default: 16-bit signed little-endian PCM, mono, 24 kHz, with a RIFF header), `audio/l16` (headerless, the streaming default), `audio/mulaw`, `audio/alaw`; `sample_rate` 24000 (default), 16000, or 8000 (docs). The 3.8 models changed the default to WAV; earlier TTS models returned raw PCM (model card).
- Response: base64 audio in `steps[].content[].data` of the `model_output` step, `type: "audio"`, with `mime_type` and an optional `sample_rate`/`channels` (docs, API reference). The guide's jq takes the last such item. `output_audio` is an SDK convenience (docs).
- Status: `completed`, `failed` (with `error.{code,message}`), `incomplete`, plus `in_progress`, `requires_action`, `cancelled` (API reference). The Interactions overview says a blocked or cut-off output ends `incomplete` with a `finish_reason`, but the API reference lists no `finish_reason` field (docs conflict; no TTS-specific safety wording documented).
- `store`: the overview says it defaults to `true` (55 days paid, 1 day free) and the API reference says `false` (docs conflict). We send `store: false`.
- Voices: 30 prebuilt (Zephyr, Puck, Charon, Kore, Fenrir, Leda, Orus, Aoede, Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia, Sadaltager, Sulafat) (docs). An Extended Voice Library of hundreds more is listed by `GET /v1beta/voices`; its ID format is not documented on the guide. Custom voices from `POST /v1beta/voices` are `voice_...` (stored, 200 per project, 1 year from last use) or `voicekey_...` (stateless, 7 days) (docs).
- Style: delivery directions go in `speech_metadata.style` ("cheerful and friendly", "speaking slowly"); there is no numeric speed or `language` field in the guide; inline tags like `<laugh>`, `<short pause>` work in the text (docs).
- Limits: no character limit is stated; the model cards give 8,192 input and 16,384 output tokens, and pricing says audio is 25 tokens/s (docs). We split narration into sentence chunks of at most 4,000 characters and join the PCM into one WAV.
- Probe 2026-10-31 (live, about $0.001): `vibe generate narration -p gemini --voice Kore` returned audio that ffprobe reads as `pcm_s16le`, 24000 Hz, mono, 2.64 s for one short sentence; `-m lite --speed 0.7` returned the same format, 4.24 s for a shorter sentence, so the pace direction takes effect. The documented request shape (`input` with `speech_metadata.style`, `response_format`, `generation_config.speech_config`, `store: false`) is accepted as is.
- Probe 2026-10-28 (fake key): a bad key is HTTP 400 with the body wrapped in an array, `[{"error": {"code": 400, "message": "API key not valid. ...", "status": "INVALID_ARGUMENT"}}]`.

## API shape

- Base URL `https://generativelanguage.googleapis.com/v1beta`, auth header `x-goog-api-key` (docs); `?key=` also works (probe).
- Two request shapes share the key:
  - `POST /models/{id}:generateContent` for text, vision, and Nano Banana (docs). Google now calls this API legacy and recommends the Interactions API for new work (docs).
  - `POST /v1beta/interactions` with `model`, `input`, `generation_config`, `response_format`, and optional `previous_interaction_id`, `store`, `background`, `stream` (docs). Omni, Lyria, TTS, and Transcribe document only this endpoint (docs).
- Thinking on 3.x: `thinking_level` string enum; sending both `thinking_level` and legacy `thinking_budget` returns 400 (docs).
- `temperature`, `top_p`, `top_k` were marked deprecated on 2026-07-21 and the migration guides say to remove them (docs). The docs do not say whether they are rejected or ignored on text models; `GET /models/{id}` still reports `temperature: 1` defaults for 3.x (probe). Values below 1.0 can cause looping on 3.x (docs).
- `candidate_count` is not supported on 3.x (docs).
- Response fields we read:
  - generateContent: `candidates[0].content.parts[].text` and `.inlineData`, `parts[].thought`, `candidates[0].finishReason`, `promptFeedback.blockReason`, `usageMetadata.{promptTokenCount,candidatesTokenCount,totalTokenCount}` (code).
  - Interactions REST: output lives in `steps[]` where `type: "model_output"` holds `content[]` items with `type`, `mime_type`, and either base64 `data` or `uri`; `output_video` and `output_text` are SDK-only conveniences (docs). Top level has `id` and `status` (docs).
- Errors are `{"error": {"code", "message", "status"}}`, for example 404 `NOT_FOUND` for a removed model (probe).

## Gotchas

- `gemini-2.5-flash-image`, our default image model, passed its announced 2026-10-02 shutdown; the two image previews passed 2026-06-25; all still appear in `/models` (docs, probe). Expect them to vanish without further notice.
- New projects cannot use Gemini 2.5 models since 2026-09-18 (docs). The exact error a new key gets was not observed.
- `minimal` thinking errors on 3.8 Flash, 3.7 Flash, and 3.1 Pro preview but is the default on 3.5 Flash-Lite and the image models (docs).
- Omni returns the video as base64 `data` inside `steps[]` by default; a URL comes back only with `response_format.delivery: "uri"`, and only in the create response or SSE stream, not on later `GET /interactions/{id}` (docs). Use `uri` above 4 MB (docs).
- Omni requests are synchronous unless `background: true`; `store: false` disables `previous_interaction_id` editing (docs). Interactions are retained 55 days on paid tier, 1 day on free (docs).
- Omni accepts `background: true` although the background-execution page lists only text models and agents: create returns `{id, status: "in_progress"}` in about 3 s, `GET /interactions/{id}` moves to `completed` after 20-70 s, and the completed interaction's `steps[]` carries the video `uri`, contrary to the note above (probe, 2026-10-04).
- A completed interaction carries `usage` (`total_input_tokens`, `total_output_tokens`, `total_thought_tokens`, `total_cached_tokens`): a 10 s 720p clip used 11 in, 57,920 video out, and 432 thought tokens, about $1.02; `-d 4` was ignored and Omni chose 10 s (probe, 2026-11-16). VibeFrame meters this usage; thinking is priced as output.
- A `previous_interaction_id` edit on a background interaction kept the subject and camera and applied the edit ("snowy night"); Omni chose 10 s for both clips (probe, 2026-10-04).
- Background interactions cancel with `POST /interactions/{id}/cancel` (docs, background execution).
- Gemini 3.x function calling over generateContent needs thought signatures round-tripped and `FunctionResponse` `id` plus `name` matching the call; mismatches return empty responses with `STOP` rather than an error (docs).
- The JS SDK `@google/generative-ai` has been legacy and unmaintained since 2025-11-30; use `@google/genai` (docs).
- Model metadata `GET` succeeding (for example `gemini-3-pro-preview`, `gemini-3.1-flash-image-preview`) does not prove generation still works (probe).
- Omni model card lists a 1,048,576-token context, but `/models` reports `inputTokenLimit: 131072` for both Omni IDs (docs, probe).

## In our code

Rewritten 2026-11-02 against the source.

- Model IDs, aliases, defaults, and prices come from the catalog (`packages/ai-providers/src/catalog/catalog.ts`); nothing below hardcodes an ID.
- `packages/ai-providers/src/gemini/gemini-models.ts` - text aliases and `GEMINI_TEXT_MODEL_HELP` are built from the catalog's Gemini LLM rows (the help lists GA and preview models only).
- `packages/ai-providers/src/gemini/gemini-text.ts` - `geminiGenerateContent` and the text contract (`generateText`): key in `x-goog-api-key`, `maxOutputTokens`, `responseMimeType: "application/json"` plus `responseJsonSchema`, no `temperature`, 10 min default timeout; drops `thought` parts; `MAX_TOKENS` is a cut-off reply, `SAFETY`/`blockReason` moderation.
- `packages/ai-providers/src/gemini/gemini-motion.ts` and `gemini-storyboard.ts` - motion and storyboard calls through `geminiGenerateContent` with a 16,384-token output cap.
- `packages/ai-providers/src/gemini/GeminiProvider.ts`:
  - `createImage` - the image contract for generation and edits; the model comes from the catalog (`flash` is Nano Banana 2.1), and `GEMINI_IMAGE_CAPABILITIES` holds sizes, Search grounding, and input limits per GA model.
  - `analyzeVideo` / `analyzeImage` - inline base64 bytes, a Files API URI, or a YouTube URL; 8,192-token output cap.
- `packages/ai-providers/src/gemini/gemini-omni.ts` - Omni 1.1 Flash on `/v1beta/interactions`: typed `input` items, `response_format` for video, `background: true` plus polling `GET /interactions/{id}`, the video `uri` read from `steps[]`, and `previous_interaction_id` for edits and extensions.
- `packages/ai-providers/src/gemini/gemini-tts.ts` - the speech contract on `/v1beta/interactions`: `store: false`, WAV at 24 kHz requested; decodes WAV or L16 items to PCM, splits text at 4,000 characters, joins chunks into one WAV; `incomplete` without audio reads as moderation. Voices validated against the 30 prebuilt names plus `voice_`/`voicekey_` IDs.
- `packages/cli/src/commands/_shared/tts-resolve.ts` - `--tts auto` order ElevenLabs, Gemini, OpenAI, Kokoro (from `SPEECH_GENERATOR_PROVIDERS`).
- `packages/cli/src/commands/ai-motion.ts` - `MOTION_MODEL_CHOICES` (`sonnet`, `opus`, `gemini`, `gemini-3.1-pro`) is the one list the CLI help and the `generate_motion` / `edit_motion_overlay` MCP schemas use; `resolveMotionModel` accepts any other Claude or Gemini catalog alias and rejects unknown ones as a usage error, before a dry run.
- Video review and analysis via `analyzeVideo`: `ai-review.ts`, `ai-analyze.ts`, `ai-highlights.ts`, `inspect.ts`, `_shared/render-inspect.ts` under `packages/cli/src/commands/`.
- Cost metering: `geminiGenerateContent()` records `usageMetadata.promptTokenCount` as input and `candidatesTokenCount + thoughtsTokenCount` as output (thinking is billed as output) before any blocked or cut-off error. Gemini TTS records the seconds of PCM returned per chunk, priced per minute of audio out (25 tokens/s, Models table); the $0.50 per 1M input text tokens is not counted. The intro prices switch to the post-intro prices by date (`until`/`then` in the catalog).

## Recommended changes

Done since 2026-10-04: image aliases on GA IDs, Omni 1.1 Flash as the Google video path with the documented Interactions shape, Veo and the agent adapter removed, `temperature` dropped from 3.x calls, the text default on `gemini-3.8-flash`, `pro` on `gemini-3.1-pro-preview`, and the key in `x-goog-api-key`.

1. Upload videos above 20 MB through the File API before `analyzeVideo` (callers pass inline bytes today), and try `processing: "agentic"` for long-form review.
2. Before suggesting `argon` for motion or analysis, give it Google's recommended output cap (at least 32,768 tokens) and a client timeout of at least 15 min; the motion and analysis calls use 16,384 / 8,192 tokens and 10 min today. It resolves as an alias already.
3. Optional: add the cheaper `gemini-3.7-flash` and `gemini-3.5-flash-lite` to the catalog if a use calls for them; both are listed by `/v1beta/models` (probe 2026-11-02).

## Sources

All opened 2026-10-04 unless a date says otherwise; the deprecations, changelog, and pricing pages were reopened 2026-10-28 for TTS.

- https://ai.google.dev/gemini-api/docs/deprecations
- https://ai.google.dev/gemini-api/docs/changelog
- https://ai.google.dev/gemini-api/docs/pricing
- https://ai.google.dev/gemini-api/docs/models
- https://ai.google.dev/gemini-api/docs/latest-model
- https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.5
- https://ai.google.dev/gemini-api/docs/gemini-3
- https://ai.google.dev/gemini-api/docs/thinking
- https://ai.google.dev/gemini-api/docs/interactions
- https://ai.google.dev/gemini-api/docs/omni
- https://ai.google.dev/gemini-api/docs/video
- https://ai.google.dev/gemini-api/docs/veo
- https://ai.google.dev/gemini-api/docs/image-generation
- https://ai.google.dev/gemini-api/docs/video-understanding
- https://ai.google.dev/gemini-api/docs/files
- https://ai.google.dev/gemini-api/docs/music-generation
- https://ai.google.dev/gemini-api/docs/speech-generation (again 2026-10-28)
- https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash-tts and https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash-lite-tts (2026-10-28)
- https://ai.google.dev/api/interactions-api (2026-10-28)
- https://www.philschmid.de/gemini-3-8-tts (2026-09-24 article; `voice_`/`voicekey_` IDs, WAV with RIFF header on 3.8)
- https://ai.google.dev/gemini-api/docs/transcribe
- https://ai.google.dev/gemini-api/docs/libraries
- Model cards under https://ai.google.dev/gemini-api/docs/models/ for `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-pro-preview`, `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3.1-flash-image`, `gemini-3-pro-image`, `gemini-3.1-flash-lite-image`, `gemini-2.5-flash-image`, `gemini-omni-flash`, `lyria-3.5`, `gemini-3.8-flash-tts`, `gemini-3.5-transcribe`
- Probe 2026-11-02: `GET /v1beta/models` listing matched the catalog; the changelog had no new models, deprecations, or price changes after 2026-10-15.
- Probe: `GET /v1beta/models` listing and `GET /v1beta/models/{id}` for `veo-3.0-generate-preview`, `imagen-4.0-generate-001`, `gemini-omni-flash-preview`, `gemini-3-pro-preview`, `gemini-3-flash-preview`, `gemini-3.1-flash-image-preview`, `gemini-3.8-flash` (free metadata calls only, no generation)


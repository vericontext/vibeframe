/**
 * The model catalog: every model VibeFrame calls, in one table.
 *
 * Model IDs, CLI aliases, per-provider defaults, lifecycle dates, and list
 * prices used to be spread across provider classes, CLI commands, and docs,
 * so each model update meant editing a dozen files and missing some. Alias
 * resolvers, default lookups, and cost estimates now read this table, and
 * docs/models.md's catalog section is generated from it (`pnpm gen:models`).
 *
 * Facts were verified against provider docs and live `/models` listings on
 * 2026-10-04; see `.agents/references/providers/` for sources.
 */

import { ProviderError } from "../shared/errors.js";

export type ModelKind =
  | "llm"
  | "image"
  | "video"
  | "speech"
  | "music"
  | "sound-effect"
  | "transcription";

export type ModelStatus = "ga" | "preview" | "legacy" | "deprecated";

export interface ModelPrice {
  usd: number;
  /** What one `usd` buys. */
  per: "image" | "second" | "minute" | "hour" | "1K characters" | "1M input tokens";
  /** Conditions the price assumes (quality, resolution, tier). */
  basis?: string;
  /**
   * Per-output-size prices, keyed by the size the CLI takes ("1K", "4K",
   * "720p"); `usd` is the default size. Metered usage that names a size is
   * priced at that size's rate.
   */
  bySize?: Readonly<Record<string, number>>;
  /** USD per 1M output tokens, for token-priced models. Thinking and reasoning tokens bill as output. */
  outputUsd?: number;
  /**
   * Prompts longer than `aboveInputTokens` bill at these rates instead. A
   * tier without rates means the price above it is not listed, so such a
   * call cannot be priced and is reported as an estimate.
   */
  longContext?: { aboveInputTokens: number; usd?: number; outputUsd?: number };
  /** Last day (ISO date, UTC, inclusive) this price holds; `then` applies from the next day. */
  until?: string;
  then?: { usd: number; outputUsd?: number };
}

export interface ModelSpec {
  /** The ID sent to the provider API. */
  id: string;
  /** Provider registry id (`defineProvider`), e.g. "openai", "seedance". */
  provider: string;
  kind: ModelKind;
  label: string;
  /** CLI aliases that select this model within its provider and kind. */
  aliases?: readonly string[];
  /** The model used when no alias is given (one per provider and kind). */
  default?: boolean;
  status: ModelStatus;
  /** ISO date the provider stops serving this model, when announced. */
  shutdown?: string;
  /** What to use once this model shuts down, as CLI guidance (e.g. "`-p omni`"). */
  replacement?: string;
  /** Upper-bound list price, for estimates and docs. */
  price?: ModelPrice;
  /** One short line for docs/models.md. */
  note?: string;
  /**
   * Output lengths the model accepts, in whole seconds: an inclusive range,
   * or the only values allowed. Commands validate `--duration` against it
   * before any dry run or spend.
   */
  durationSec?: { min: number; max: number } | readonly number[];
  /** Output resolutions the model accepts, as `--resolution` takes them ("720p", "1080p"). */
  resolutions?: readonly string[];
  /**
   * Which of its provider's API generations serves the model, for providers
   * that run two side by side. Kling: `legacy` is `/v1/videos/*` with a
   * `model_name` field; `model-path` names the model in the path
   * (`/text-to-video/kling-4.0`), is polled through `/tasks`, and takes only
   * an API key.
   */
  api?: "legacy" | "model-path";
}

export const MODEL_CATALOG: readonly ModelSpec[] = [
  // ── LLMs ──────────────────────────────────────────────────────────────
  { id: "claude-sonnet-5-5", provider: "claude", kind: "llm", label: "Claude Sonnet 5.5", aliases: ["sonnet"], default: true, status: "ga", price: { usd: 2, outputUsd: 10, per: "1M input tokens" }, note: "Storyboard, translate-srt, motion default" },
  { id: "claude-opus-5-5", provider: "claude", kind: "llm", label: "Claude Opus 5.5", aliases: ["opus"], status: "ga", price: { usd: 4, outputUsd: 20, per: "1M input tokens" } },
  { id: "claude-opus-4-6", provider: "claude", kind: "llm", label: "Claude Opus 4.6", aliases: ["opus-4-6"], status: "legacy", price: { usd: 5, outputUsd: 25, per: "1M input tokens" } },
  { id: "claude-haiku-5-5", provider: "claude", kind: "llm", label: "Claude Haiku 5.5", aliases: ["haiku"], status: "ga", price: { usd: 0.1, outputUsd: 0.5, per: "1M input tokens", longContext: { aboveInputTokens: 100_000, usd: 0.5, outputUsd: 2.5 } }, note: "Cheapest Claude; accepts `thinking: disabled`" },
  { id: "gpt-5.4-mini", provider: "openai", kind: "llm", label: "GPT-5.4 mini", default: true, status: "ga", price: { usd: 0.75, outputUsd: 4.5, per: "1M input tokens" }, note: "Text default: storyboard, narration script, translation" },
  { id: "gemini-3.8-flash", provider: "gemini", kind: "llm", label: "Gemini 3.8 Flash", aliases: ["flash", "latest", "flash-3.8", "gemini"], default: true, status: "ga", price: { usd: 0.75, outputUsd: 3.75, per: "1M input tokens", until: "2026-12-31", then: { usd: 1.5, outputUsd: 7.5 } } },
  { id: "gemini-3.6-flash", provider: "gemini", kind: "llm", label: "Gemini 3.6 Flash", aliases: ["flash-3.6"], status: "ga", price: { usd: 0.75, outputUsd: 3.75, per: "1M input tokens", until: "2026-12-31", then: { usd: 1.5, outputUsd: 7.5 } } },
  { id: "gemini-3.5-flash", provider: "gemini", kind: "llm", label: "Gemini 3.5 Flash", aliases: ["flash-3.5"], status: "legacy", replacement: "`--model flash` (Gemini 3.8 Flash)", note: "Deprecated 2026-10-08 with no shutdown date; Google routes it to gemini-3.6-flash" },
  { id: "gemini-3-flash-preview", provider: "gemini", kind: "llm", label: "Gemini 3 Flash (preview)", aliases: ["flash-3"], status: "preview", price: { usd: 0.5, outputUsd: 3, per: "1M input tokens" } },
  { id: "gemini-4-argon", provider: "gemini", kind: "llm", label: "Gemini 4 Argon", aliases: ["argon"], status: "ga", price: { usd: 2, outputUsd: 10, per: "1M input tokens", until: "2026-11-30", then: { usd: 4, outputUsd: 20 } }, note: "Opt-in flagship; hard prompts can take minutes" },
  { id: "gemini-3.1-pro-preview", provider: "gemini", kind: "llm", label: "Gemini 3.1 Pro (preview)", aliases: ["pro", "pro-3.1", "3.1-pro", "gemini-3.1-pro"], status: "preview", price: { usd: 2, outputUsd: 12, per: "1M input tokens", longContext: { aboveInputTokens: 200_000 } } },
  { id: "gemini-2.5-flash", provider: "gemini", kind: "llm", label: "Gemini 2.5 Flash", aliases: ["flash-2.5"], status: "legacy", price: { usd: 0.3, outputUsd: 2.5, per: "1M input tokens" }, note: "New projects cannot use 2.5 models since 2026-09-18" },
  { id: "gemini-2.5-pro", provider: "gemini", kind: "llm", label: "Gemini 2.5 Pro", aliases: ["pro-2.5", "2.5-pro"], status: "legacy" },

  // ── Images ────────────────────────────────────────────────────────────
  { id: "gpt-image-2.5-sunburst", provider: "openai", kind: "image", label: "GPT Image 2.5 Sunburst", aliases: ["2.5", "sunburst"], default: true, status: "ga", price: { usd: 0.211, per: "image", basis: "high, 1024x1024" } },
  { id: "gpt-image-2.5-flare", provider: "openai", kind: "image", label: "GPT Image 2.5 Flare", aliases: ["flare", "2.5-flare"], status: "ga", price: { usd: 0.211, per: "image", basis: "high, 1024x1024" } },
  { id: "gpt-image-2.6-sunburst", provider: "openai", kind: "image", label: "GPT Image 2.6 Sunburst", aliases: ["2.6", "2.6-sunburst"], status: "ga", price: { usd: 0.211, per: "image", basis: "high, 1024x1024" }, note: "2026-11-04; same token prices as 2.5" },
  { id: "gpt-image-2.6-flare", provider: "openai", kind: "image", label: "GPT Image 2.6 Flare", aliases: ["2.6-flare"], status: "ga", price: { usd: 0.211, per: "image", basis: "high, 1024x1024" }, note: "2026-11-04; same token prices as 2.5" },
  { id: "gpt-image-2", provider: "openai", kind: "image", label: "GPT Image 2", aliases: ["2"], status: "deprecated", shutdown: "2027-02-10", replacement: "`--model 2.6` (GPT Image 2.6 Sunburst)", price: { usd: 0.211, per: "image", basis: "high, 1024x1024" } },
  { id: "gemini-nano-banana-3", provider: "gemini", kind: "image", label: "Nano Banana 3", aliases: ["3", "latest"], status: "ga", price: { usd: 0.0336, per: "image", basis: "1K", bySize: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 } }, note: "2026-12-08; 1K, 2K, 4K (8K not offered here); up to 14 reference images" },
  { id: "gemini-nano-banana-2.1", provider: "gemini", kind: "image", label: "Nano Banana 2.1", aliases: ["flash", "2.1"], default: true, status: "ga", price: { usd: 0.0336, per: "image", basis: "1K", bySize: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 } }, note: "1K, 2K, 4K; thinking defaults to medium" },
  { id: "gemini-3.1-flash-image", provider: "gemini", kind: "image", label: "Nano Banana 2", aliases: ["3.1-flash"], status: "legacy", replacement: "`--model flash` (Nano Banana 2.1)", price: { usd: 0.067, per: "image", basis: "1K", bySize: { "512px": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 } }, note: "Deprecated 2026-10-06 with no shutdown date; the only Gemini image model with 512px" },
  { id: "gemini-3.1-flash-lite-image", provider: "gemini", kind: "image", label: "Nano Banana 2 Lite", aliases: ["lite"], status: "ga", price: { usd: 0.034, per: "image", basis: "1K" } },
  { id: "gemini-3-pro-image", provider: "gemini", kind: "image", label: "Nano Banana Pro", aliases: ["pro"], status: "ga", price: { usd: 0.134, per: "image", basis: "1K-2K", bySize: { "1K": 0.134, "2K": 0.134, "4K": 0.24 } } },
  { id: "gemini-2.5-flash-image", provider: "gemini", kind: "image", label: "Nano Banana (2.5 Flash Image)", status: "deprecated", shutdown: "2027-03-15", replacement: "`--model lite` (Nano Banana 2 Lite)" },
  { id: "gemini-3.1-flash-image-preview", provider: "gemini", kind: "image", label: "Nano Banana 2 (preview)", status: "deprecated", shutdown: "2026-06-25" },
  { id: "gemini-3-pro-image-preview", provider: "gemini", kind: "image", label: "Nano Banana Pro (preview)", status: "deprecated", shutdown: "2026-06-25" },
  { id: "grok-imagine-image", provider: "grok", kind: "image", label: "Grok Imagine Image", default: true, status: "ga", price: { usd: 0.02, per: "image" } },
  { id: "imagineart-2.0", provider: "imagineart", kind: "image", label: "ImagineArt 2.0", aliases: ["2.0"], default: true, status: "ga", price: { usd: 0.045, per: "image" }, note: "Text-to-image; 10 aspect ratios" },
  { id: "grok-imagine-image-2.0", provider: "grok", kind: "image", label: "Grok Imagine Image 2.0", aliases: ["pro", "2.0", "quality"], status: "ga", price: { usd: 0.08, per: "image", basis: "medium, 2K" } },

  // ── Video ─────────────────────────────────────────────────────────────
  { id: "seedance-2.0", provider: "seedance", kind: "video", label: "Seedance 2.0", aliases: ["quality", "2.0"], default: true, status: "ga", resolutions: ["480p", "720p", "1080p"], price: { usd: 0.3034, per: "second", basis: "720p 16:9" }, note: "4-15 s, native audio" },
  { id: "seedance-2.0-fast", provider: "seedance", kind: "video", label: "Seedance 2.0 Fast", aliases: ["fast"], status: "ga", resolutions: ["480p", "720p"], price: { usd: 0.2419, per: "second", basis: "720p 16:9" }, note: "4-15 s, up to 720p, native audio" },
  { id: "seedance-2.5-flash", provider: "seedance", kind: "video", label: "Seedance 2.5 Flash", aliases: ["2.5-flash", "flash"], status: "ga", resolutions: ["480p", "720p"], price: { usd: 0.3024, per: "second", basis: "720p", bySize: { "480p": 0.1345, "720p": 0.3024 } }, note: "Opt-in; the fast tier of 2.5, 4-30 s, up to 720p, native audio" },
  { id: "seedance-2.5", provider: "seedance", kind: "video", label: "Seedance 2.5", aliases: ["2.5"], status: "ga", resolutions: ["480p", "720p", "1080p"], price: { usd: 0.473, per: "second", basis: "720p 16:9" }, note: "Opt-in; 4-30 s, native audio" },
  { id: "gemini-omni-1.2-flash", provider: "omni", kind: "video", label: "Gemini Omni 1.2 Flash", aliases: ["1.2"], default: true, status: "ga", price: { usd: 1.5, outputUsd: 12, per: "1M input tokens", basis: "video out about $0.07/s at 720p" }, note: "Google video default since 2026-11-05; 10 s unless asked, up to 15 s; native audio; billed in tokens, metered from the interaction" },
  { id: "gemini-omni-1.1-flash", provider: "omni", kind: "video", label: "Gemini Omni 1.1 Flash", aliases: ["1.1"], status: "legacy", replacement: "Gemini Omni 1.2 Flash", price: { usd: 1.5, outputUsd: 12, per: "1M input tokens", basis: "billed as 1.2" }, note: "Deprecated with no shutdown date; Google routes it to gemini-omni-1.2-flash from 2026-12-10" },
  { id: "grok-imagine-video-1.5", provider: "grok", kind: "video", label: "Grok Imagine Video 1.5", aliases: ["1.5"], default: true, status: "ga", resolutions: ["480p", "720p", "1080p"], price: { usd: 0.14, per: "second", basis: "720p", bySize: { "480p": 0.08, "720p": 0.14, "1080p": 0.25 } }, note: "1-15 s, native audio; 720p unless `--resolution` says otherwise" },
  { id: "grok-imagine-video-1.5-lite", provider: "grok", kind: "video", label: "Grok Imagine Video 1.5 Lite", aliases: ["lite", "1.5-lite"], status: "ga", resolutions: ["480p", "720p"], price: { usd: 0.03, per: "second", basis: "720p", bySize: { "480p": 0.02, "720p": 0.03 } }, note: "1-15 s, native audio" },
  { id: "grok-imagine-video", provider: "grok", kind: "video", label: "Grok Imagine Video", aliases: ["classic"], status: "legacy", resolutions: ["480p", "720p"], price: { usd: 0.085, per: "second", basis: "720p, from billed edits and extensions", bySize: { "480p": 0.05, "720p": 0.085 } }, note: "Previous generation; the only Grok model that edits and extends videos" },
  { id: "kling-v3", provider: "kling", kind: "video", label: "Kling v3", aliases: ["v3"], default: true, status: "ga", api: "legacy", durationSec: { min: 3, max: 15 }, resolutions: ["720p", "1080p"], price: { usd: 0.084, per: "second", basis: "`std` 720p, silent", bySize: { "720p": 0.084, "1080p": 0.112 } }, note: "3-15 s, multi-shot; `std` 720p, `pro` 1080p" },
  { id: "kling-4.0", provider: "kling", kind: "video", label: "Kling 4.0", aliases: ["4.0"], status: "ga", api: "model-path", durationSec: { min: 3, max: 30 }, resolutions: ["720p", "1080p"], price: { usd: 0.157, per: "second", basis: "720p, no input video", bySize: { "720p": 0.157, "1080p": 0.235 } }, note: "Opt-in; 3-30 s, native audio, first and last frame; needs a single API key, not an ACCESS:SECRET pair" },
  { id: "kling-3.0-turbo", provider: "kling", kind: "video", label: "Kling 3.0 Turbo", aliases: ["3.0-turbo"], status: "ga", api: "model-path", durationSec: { min: 3, max: 15 }, resolutions: ["720p", "1080p"], price: { usd: 0.112, per: "second", basis: "720p, audio included", bySize: { "720p": 0.112, "1080p": 0.14 } }, note: "3-15 s, native audio, first frame only; needs a single API key, not an ACCESS:SECRET pair" },
  { id: "kling-v2-6", provider: "kling", kind: "video", label: "Kling v2.6", aliases: ["v2.6"], status: "ga", api: "legacy", durationSec: [5, 10], resolutions: ["720p", "1080p"], price: { usd: 0.042, per: "second", basis: "`std` 720p, silent", bySize: { "720p": 0.042, "1080p": 0.07 } }, note: "5 or 10 s" },
  { id: "kling-v2-5-turbo", provider: "kling", kind: "video", label: "Kling v2.5 Turbo", aliases: ["v2.5-turbo", "v2.5"], status: "ga", api: "legacy", durationSec: [5, 10], resolutions: ["720p", "1080p"], price: { usd: 0.042, per: "second", basis: "`std` 720p", bySize: { "720p": 0.042, "1080p": 0.07 } }, note: "5 or 10 s, no audio" },
  { id: "imagineart-frame-1.0", provider: "imagineart", kind: "video", label: "ImagineArt Frame 1.0", aliases: ["frame", "1.0"], default: true, status: "ga", resolutions: ["480p", "720p"], price: { usd: 0.035, per: "second" }, note: "Avatar video from a photo and a voice clip (both https URLs); billed per second of audio" },
  { id: "gen4.5", provider: "runway", kind: "video", label: "Runway Gen-4.5", default: true, status: "ga", price: { usd: 0.12, per: "second" }, note: "2-10 s, no audio" },
  { id: "gen4_turbo", provider: "runway", kind: "video", label: "Runway Gen-4 Turbo", status: "ga", price: { usd: 0.05, per: "second" }, note: "Image-to-video only, no audio" },

  // ── Audio ─────────────────────────────────────────────────────────────
  { id: "eleven_v3", provider: "elevenlabs", kind: "speech", label: "ElevenLabs v3", aliases: ["v3"], default: true, status: "ga", price: { usd: 0.08, per: "1K characters" }, note: "5,000 characters per request" },
  { id: "eleven_multilingual_v2", provider: "elevenlabs", kind: "speech", label: "ElevenLabs Multilingual v2", aliases: ["multilingual", "v2"], status: "ga", price: { usd: 0.08, per: "1K characters" }, note: "10,000 characters; steadiest on long form" },
  { id: "eleven_flash_v2_5", provider: "elevenlabs", kind: "speech", label: "ElevenLabs Flash v2.5", aliases: ["flash"], status: "ga", price: { usd: 0.04, per: "1K characters" }, note: "40,000 characters; lowest latency" },
  { id: "gemini-3.8-flash-tts", provider: "gemini", kind: "speech", label: "Gemini 3.8 Flash TTS", aliases: ["flash"], default: true, status: "ga", price: { usd: 0.0135, per: "minute", basis: "audio out", until: "2026-12-31", then: { usd: 0.027 } }, note: "WAV; 30 prebuilt voices, style directions; 130+ languages" },
  { id: "gemini-3.8-flash-lite-tts", provider: "gemini", kind: "speech", label: "Gemini 3.8 Flash-Lite TTS", aliases: ["lite", "flash-lite"], status: "ga", price: { usd: 0.009, per: "minute", basis: "audio out", until: "2026-12-31", then: { usd: 0.018 } }, note: "Cheaper and faster; 100+ languages" },
  { id: "gpt-4o-mini-tts", provider: "openai", kind: "speech", label: "GPT-4o mini TTS", default: true, status: "deprecated", shutdown: "2027-01-06", replacement: "`--tts gemini`, `elevenlabs`, or `kokoro`" },
  { id: "tts-1", provider: "openai", kind: "speech", label: "TTS-1", status: "deprecated", shutdown: "2027-01-06", replacement: "`--tts gemini`, `elevenlabs`, or `kokoro`", price: { usd: 0.015, per: "1K characters" } },
  { id: "tts-1-hd", provider: "openai", kind: "speech", label: "TTS-1 HD", status: "deprecated", shutdown: "2027-01-06", replacement: "`--tts gemini`, `elevenlabs`, or `kokoro`", price: { usd: 0.03, per: "1K characters" } },
  { id: "onnx-community/Kokoro-82M-v1.0-ONNX", provider: "kokoro", kind: "speech", label: "Kokoro 82M", aliases: ["kokoro"], default: true, status: "ga", price: { usd: 0, per: "1K characters" }, note: "Runs locally; ~90 MB download on first use" },
  { id: "music_v2_5", provider: "elevenlabs", kind: "music", label: "ElevenLabs Music v2.5", default: true, status: "ga", price: { usd: 0.15, per: "minute" } },
  { id: "eleven_text_to_sound_v2", provider: "elevenlabs", kind: "sound-effect", label: "ElevenLabs Sound Effects v2", default: true, status: "ga", price: { usd: 0.12, per: "minute" }, note: "0.5-30 s" },
  { id: "scribe_v2", provider: "elevenlabs", kind: "transcription", label: "ElevenLabs Scribe v2", aliases: ["scribe"], default: true, status: "ga", price: { usd: 0.22, per: "hour" }, note: "Word timestamps; first choice of `--stt auto` when ELEVENLABS_API_KEY is set" },
  { id: "whisper-1", provider: "openai", kind: "transcription", label: "Whisper", default: true, status: "deprecated", shutdown: "2027-02-26", replacement: "`--stt elevenlabs` (Scribe v2)", price: { usd: 0.006, per: "minute" }, note: "Only OpenAI model with word timestamps" },
];

/** All catalog entries matching the filter, in catalog order. */
export function listModels(filter: { provider?: string; kind?: ModelKind } = {}): ModelSpec[] {
  return MODEL_CATALOG.filter(
    (m) => (!filter.provider || m.provider === filter.provider) && (!filter.kind || m.kind === filter.kind)
  );
}

/** The default model for a provider and kind. Throws if the catalog has none. */
export function defaultModel(provider: string, kind: ModelKind): ModelSpec {
  const found = MODEL_CATALOG.find((m) => m.provider === provider && m.kind === kind && m.default);
  if (!found) throw new Error(`Model catalog has no default ${kind} model for ${provider}`);
  return found;
}

/**
 * Look up a model by alias or full ID within a provider and kind. An empty
 * or missing alias returns the default. Unknown values return undefined so
 * callers decide between an error and a pass-through.
 */
export function findModel(provider: string, kind: ModelKind, aliasOrId?: string): ModelSpec | undefined {
  const key = aliasOrId?.trim();
  if (!key) return defaultModel(provider, kind);
  const lower = key.toLowerCase();
  return listModels({ provider, kind }).find((m) => m.id === key || m.aliases?.includes(lower));
}

export type ModelLifecycle =
  | { state: "served" }
  | { state: "retiring"; shutdown: string; daysLeft: number; message: string }
  | { state: "retired"; shutdown: string; message: string };

/**
 * Where a model stands against its announced shutdown date. A model is
 * retired from 00:00 UTC on the shutdown date; before that it is retiring.
 * Callers warn on "retiring" and refuse "retired" before any paid request,
 * so a dated shutdown needs no code change on the day it happens.
 */
export function modelLifecycle(spec: ModelSpec, now: Date = new Date()): ModelLifecycle {
  if (!spec.shutdown) return { state: "served" };
  const remainingMs = Date.parse(`${spec.shutdown}T00:00:00Z`) - now.getTime();
  const instead = spec.replacement ? ` Use ${spec.replacement} instead.` : "";
  if (remainingMs <= 0) {
    return {
      state: "retired",
      shutdown: spec.shutdown,
      message: `${spec.label} (${spec.id}) was shut down by the provider on ${spec.shutdown}.${instead}`,
    };
  }
  const daysLeft = Math.ceil(remainingMs / 86_400_000);
  return {
    state: "retiring",
    shutdown: spec.shutdown,
    daysLeft,
    message: `${spec.label} (${spec.id}) shuts down on ${spec.shutdown} (${daysLeft} day${daysLeft === 1 ? "" : "s"} left).${instead}`,
  };
}

/** Thrown when a request names a model the provider no longer serves. */
export class ModelRetiredError extends ProviderError {
  constructor(
    message: string,
    readonly model: ModelSpec
  ) {
    super({ kind: "model-retired", provider: model.provider, message });
    this.name = "ModelRetiredError";
  }
}

/** Throw `ModelRetiredError` when the provider no longer serves this model. */
export function assertModelServed(spec: ModelSpec, now: Date = new Date()): void {
  const lifecycle = modelLifecycle(spec, now);
  if (lifecycle.state === "retired") throw new ModelRetiredError(lifecycle.message, spec);
}

/** A model's accepted output lengths as text ("3-30 s", "5 or 10 s"), or undefined when the catalog does not say. */
export function describeDurations(spec: ModelSpec): string | undefined {
  const d = spec.durationSec;
  if (!d) return undefined;
  if ("min" in d) return `${d.min}-${d.max} s`;
  return `${d.slice(0, -1).join(", ")}${d.length > 1 ? " or " : ""}${d.at(-1)} s`;
}

/**
 * Why `seconds` is not a length the model accepts, or undefined when it is
 * (or the catalog does not say). Providers round to whole seconds, so 4.6
 * counts as 5.
 */
export function durationProblem(spec: ModelSpec, seconds: number): string | undefined {
  const d = spec.durationSec;
  if (!d) return undefined;
  const whole = Math.round(seconds);
  const ok = "min" in d ? whole >= d.min && whole <= d.max : d.includes(whole);
  return ok ? undefined : `${spec.label} (${spec.id}) accepts ${describeDurations(spec)}, not ${seconds} s.`;
}

/** CLI aliases for a provider and kind, in catalog order, for help and error text. */
export function modelAliases(provider: string, kind: ModelKind): string[] {
  return listModels({ provider, kind }).flatMap((m) => m.aliases ?? []);
}

/**
 * @module api-keys
 * @description Centralized declarations for API credentials.
 *
 * This file MUST be imported before any provider's `index.ts` — the provider
 * `defineProvider` calls assert that the referenced apiKey configKey was
 * already registered. `src/index.ts` enforces import order.
 *
 * Adding a new apiKey: append a `defineApiKey({...})` block. Adding a new
 * provider: typically also adds a new directory and that directory's
 * `index.ts` adds a `defineProvider` — see `define-provider.ts` for the
 * shape.
 *
 * A provider without a directory would declare its `defineProvider` here
 * too; there are none today.
 */

import { defineApiKey } from "./define-provider.js";

// ─── API keys ───────────────────────────────────────────────────────────────

defineApiKey({
  configKey: "openai",
  envVar: "OPENAI_API_KEY",
  label: "OpenAI",
  showInSetup: true,
  setupDescription:
    "gpt-image-2.5 image gen ($), gpt-4o-mini-tts narration, Whisper transcribe",
  envExampleComment:
    "OpenAI API Key (Whisper transcription, gpt-4o-mini-tts narration, gpt-image-2.5 text-to-image)",
  envExampleUrl: "https://platform.openai.com/api-keys",
  keyFormat: { prefix: /^sk-/, example: "sk-..." },
});

defineApiKey({
  configKey: "google",
  envVar: "GOOGLE_API_KEY",
  label: "Google",
  showInSetup: true,
  setupDescription: "Gemini - image gen (free tier), narration and video analysis ($), Omni video ($$)",
  envExampleComment: "Google API Key (Gemini media analysis, image gen, TTS narration, Omni video)",
  envExampleUrl: "https://aistudio.google.com/apikey",
  keyFormat: { prefix: /^AIza/, example: "AIza..." },
});

defineApiKey({
  configKey: "anthropic",
  envVar: "ANTHROPIC_API_KEY",
  label: "Anthropic",
  showInSetup: true,
  setupDescription: "Claude - storyboard, color grade, reframe ($)",
  envExampleComment: "Anthropic API Key (Claude motion graphics & storyboarding)",
  envExampleUrl: "https://console.anthropic.com/",
  keyFormat: { prefix: /^sk-ant-/, example: "sk-ant-..." },
});

defineApiKey({
  configKey: "elevenlabs",
  envVar: "ELEVENLABS_API_KEY",
  label: "ElevenLabs",
  showInSetup: true,
  setupDescription: "TTS ($), SFX, music, voice clone, dubbing, Scribe transcription - skip to use local Kokoro",
  envExampleComment:
    "ElevenLabs API Key (text-to-speech — Kokoro local fallback runs when this is unset, since v0.54)",
  envExampleUrl: "https://elevenlabs.io/api",
  keyFormat: { prefix: /^sk_/, example: "sk_..." },
});

defineApiKey({
  configKey: "fal",
  envVar: "FAL_API_KEY",
  label: "fal.ai",
  showInSetup: true,
  setupDescription: "Seedance 2.0 video gen ($$, default since v0.57)",
  envExampleComment:
    "fal.ai API Key (Seedance 2.0 video — default text/image-to-video since v0.57, Artificial Analysis ELO #2)",
  envExampleUrl: "https://fal.ai/dashboard/keys",
  // fal keys are `<key-id>:<key-secret>` (both UUIDs). The colon is the
  // structural marker — same approach as Kling. Don't pin the UUID shape
  // since fal could rotate to a different secret format.
  keyFormat: { prefix: /:/, example: "<key-id>:<key-secret>" },
});

defineApiKey({
  configKey: "xai",
  envVar: "XAI_API_KEY",
  label: "xAI",
  showInSetup: true,
  setupDescription: "Grok - video gen with audio ($$), image ($)",
  envExampleComment: "xAI API Key (Grok video generation — fallback when no FAL_API_KEY)",
  envExampleUrl: "https://console.x.ai/",
  keyFormat: { prefix: /^xai-/, example: "xai-..." },
});

defineApiKey({
  configKey: "runway",
  envVar: "RUNWAY_API_SECRET",
  label: "Runway",
  showInSetup: true,
  setupDescription: "Gen-4.5 video generation ($$)",
  envExampleComment: "Runway API Secret (Runway Gen-4.5 video generation)",
  envExampleUrl: "https://app.runwayml.com/settings/api-keys",
  keyFormat: { prefix: /^key_/, example: "key_..." },
});

defineApiKey({
  configKey: "kling",
  envVar: "KLING_API_KEY",
  label: "Kling",
  showInSetup: true,
  setupDescription: "v2.5/v3 video - std ($$) and pro ($$$) modes",
  envExampleComment: "Kling API Key (Kling video generation)",
  envExampleUrl: "https://platform.klingai.com/",
  envExampleExtraLines: ["API key from the Kling console (legacy ACCESS_KEY:SECRET_KEY also works)"],
});

defineApiKey({
  configKey: "replicate",
  envVar: "REPLICATE_API_TOKEN",
  label: "Replicate",
  showInSetup: true,
  setupDescription: "MusicGen background music ($, max 30s)",
  envExampleComment: "Replicate API Token (music generation, video upscale, audio restoration)",
  envExampleUrl: "https://replicate.com/account/api-tokens",
  keyFormat: { prefix: /^r8_/, example: "r8_..." },
});

defineApiKey({
  configKey: "imagineart",
  envVar: "IMAGINE_API_KEY",
  label: "ImagineArt",
  showInSetup: true,
  setupDescription: "ImagineArt 2.0 image gen ($), Frame 1.0 avatar video ($)",
  envExampleComment: "ImagineArt API Key (ImagineArt 2.0 image generation, Frame 1.0 avatar video)",
  envExampleUrl: "https://platform.imagine.art/",
});

defineApiKey({
  configKey: "imgbb",
  envVar: "IMGBB_API_KEY",
  label: "ImgBB",
  showInSetup: true,
  setupDescription: "image hosting for Seedance/Kling image-to-video uploads",
  envExampleComment:
    "ImgBB API Key (image hosting — used by Kling and Seedance for image-to-video uploads)",
  envExampleUrl: "https://api.imgbb.com/",
  // ImgBB issues 32-character lowercase hex keys. Soft-warn if a pasted
  // key doesn't match — covers the common "I copied my Kling key by
  // mistake" failure mode.
  keyFormat: { prefix: /^[a-f0-9]{32}$/, example: "32-char hex" },
  // ImgBB has no provider class (envvar-only); doctor still shows what it
  // unlocks at the apiKey level.
  commandsUnlocked: ["generate video -p kling/seedance (image-to-video upload host)"],
});

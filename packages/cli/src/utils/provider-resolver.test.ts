/**
 * Snapshot tests pinning the derived provider arrays + commandsKeyMap to
 * the values that the previously-hardcoded source files expressed.
 *
 * These tests exist to catch silent regressions when `defineProvider` /
 * `defineApiKey` declarations drift away from CLI surface expectations.
 *
 * If a test here fails after a deliberate change, update the snapshot in
 * lockstep — but read the diff carefully: the resolver / doctor / setup
 * outputs are user-facing and changing their order or names is a UX
 * change, not just a refactor.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  getProvidersFor,
  getProviderEnvVars,
  getCommandKeyMap,
  getSetupProviders,
  SPEECH_GENERATOR_PROVIDERS,
} from "@vibeframe/ai-providers";
import { loadProviderDefaultsFromConfig, resolveProvider } from "./provider-resolver.js";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("provider registry — derived shapes match v0.67 hardcoded arrays", () => {
  it("getProvidersFor('image') matches IMAGE_PROVIDERS", () => {
    expect(getProvidersFor("image")).toEqual([
      { name: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" },
      { name: "gemini", envVar: "GOOGLE_API_KEY", label: "Gemini" },
      { name: "grok", envVar: "XAI_API_KEY", label: "Grok" },
      { name: "imagineart", envVar: "IMAGINE_API_KEY", label: "ImagineArt" },
    ]);
  });

  it("getProvidersFor('video') matches VIDEO_PROVIDERS", () => {
    expect(getProvidersFor("video")).toEqual([
      { name: "seedance", envVar: "FAL_API_KEY", label: "Seedance 2.0" },
      { name: "grok", envVar: "XAI_API_KEY", label: "Grok" },
      { name: "omni", envVar: "GOOGLE_API_KEY", label: "Gemini Omni" },
      { name: "kling", envVar: "KLING_API_KEY", label: "Kling" },
      { name: "runway", envVar: "RUNWAY_API_SECRET", label: "Runway" },
      { name: "imagineart", envVar: "IMAGINE_API_KEY", label: "ImagineArt" },
    ]);
  });

  it("getProvidersFor('speech') matches SPEECH_PROVIDERS", () => {
    // Gemini TTS, then OpenAI TTS (gpt-4o-mini-tts, shuts down 2027-01-06),
    // slot between ElevenLabs and the local Kokoro fallback, in the order of
    // SPEECH_GENERATOR_PROVIDERS (resolveTtsProvider's auto order).
    expect(getProvidersFor("speech")).toEqual([
      { name: "elevenlabs", envVar: "ELEVENLABS_API_KEY", label: "ElevenLabs" },
      { name: "gemini", envVar: "GOOGLE_API_KEY", label: "Gemini" },
      { name: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" },
      { name: "kokoro", envVar: null, label: "Kokoro (local)" },
    ]);
    expect(getProvidersFor("speech").map((p) => p.name)).toEqual([...SPEECH_GENERATOR_PROVIDERS]);
  });

  it("getProvidersFor('transcription') puts ElevenLabs Scribe before OpenAI Whisper", () => {
    expect(getProvidersFor("transcription")).toEqual([
      { name: "elevenlabs", envVar: "ELEVENLABS_API_KEY", label: "ElevenLabs" },
      { name: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" },
    ]);
  });

  it("getProviderEnvVars() matches schema PROVIDER_ENV_VARS", () => {
    // Same set + same envvar mapping. Insertion order is preserved by
    // defineApiKey calls in api-keys.ts; the schema constant relied on the
    // declaration order in the original file. We compare as objects.
    expect(getProviderEnvVars()).toEqual({
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GOOGLE_API_KEY",
      elevenlabs: "ELEVENLABS_API_KEY",
      runway: "RUNWAY_API_SECRET",
      kling: "KLING_API_KEY",
      fal: "FAL_API_KEY",
      imgbb: "IMGBB_API_KEY",
      replicate: "REPLICATE_API_TOKEN",
      xai: "XAI_API_KEY",
      imagineart: "IMAGINE_API_KEY",
    });
  });

  it("getCommandKeyMap() preserves the same set of commands per env var as doctor.ts", () => {
    // We compare as Sets because aggregating provider commandsUnlocked may
    // shift display order. The set of commands per env var is the
    // user-visible behavior we care about.
    const map = getCommandKeyMap();

    const original: Record<string, string[]> = {
      GOOGLE_API_KEY: [
        "generate image",
        "generate narration -p gemini",
        "generate video -p omni",
        "edit image",
        "inspect media",
        "inspect render --ai",
        "remix highlights --use-gemini",
      ],
      OPENAI_API_KEY: [
        "generate image -p openai",
        "edit image -p openai",
        "audio transcribe",
        "edit caption",
        "edit jump-cut",
      ],
      ANTHROPIC_API_KEY: [
        "generate motion",
        "edit grade --style",
        "edit reframe --focus auto",
        "edit speed-ramp",
      ],
      XAI_API_KEY: [
        "generate image -p grok",
        "generate video -p grok",
        "edit image -p grok",
      ],
      FAL_API_KEY: [
        "generate video -p seedance (Seedance 2.0 via fal.ai — default since v0.57)",
        "generate video -p seedance --seedance-model fast (lower-latency variant)",
        "generate video -p seedance -i <image> (image-to-video)",
        "generate video -p seedance --ref-images <images...> (reference-to-video)",
      ],
      ELEVENLABS_API_KEY: [
        "generate narration",
        "generate sound-effect",
        "generate music",
        "audio list-voices",
        "audio clone-voice",
        "audio dub",
        "audio transcribe",
        "edit caption",
        "edit jump-cut",
      ],
      KLING_API_KEY: ["generate video -p kling"],
      RUNWAY_API_SECRET: ["generate video -p runway"],
      REPLICATE_API_TOKEN: ["generate music -p replicate"],
      IMGBB_API_KEY: ["generate video -p kling/seedance (image-to-video upload host)"],
      IMAGINE_API_KEY: ["generate image -p imagineart", "generate video -p imagineart"],
    };

    for (const [envVar, expected] of Object.entries(original)) {
      const actual = map[envVar];
      expect(actual, `missing entry for ${envVar}`).toBeDefined();
      expect(new Set(actual)).toEqual(new Set(expected));
    }

    // No extra env vars beyond the original.
    expect(new Set(Object.keys(map))).toEqual(new Set(Object.keys(original)));
  });

  it("getSetupProviders() matches setup.ts allProviders set", () => {
    const result = getSetupProviders();
    const keys = result.map((p) => p.key);
    expect(new Set(keys)).toEqual(
      new Set([
        "openai",
        "anthropic",
        "fal",
        "google",
        "xai",
        "elevenlabs",
        "runway",
        "kling",
        "imgbb",
        "replicate",
        "imagineart",
      ])
    );
  });
});

describe("resolveProvider — config-aware defaults", () => {
  it("uses image defaults and API keys saved by vibe setup", () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.XAI_API_KEY;

    loadProviderDefaultsFromConfig({
      version: "1.0.0",
      providers: { openai: "sk-proj-config-openai" },
      defaults: {
        aspectRatio: "16:9",
        exportQuality: "standard",
        imageProvider: "openai",
      },
      upload: { provider: "imgbb", ttlSeconds: 3600 },
    });

    expect(resolveProvider("image")).toEqual({ name: "openai", label: "OpenAI" });
  });

  it("uses Seedance when FAL_API_KEY is saved in config but not exported", () => {
    delete process.env.FAL_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.KLING_API_KEY;
    delete process.env.RUNWAY_API_SECRET;

    loadProviderDefaultsFromConfig({
      version: "1.0.0",
      providers: { fal: "fal-id:fal-secret" },
      defaults: {
        aspectRatio: "16:9",
        exportQuality: "standard",
        videoProvider: "seedance",
      },
      upload: { provider: "imgbb", ttlSeconds: 3600 },
    });

    expect(resolveProvider("video")).toEqual({ name: "seedance", label: "Seedance 2.0" });
  });
});

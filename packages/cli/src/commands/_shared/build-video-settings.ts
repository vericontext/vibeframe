/**
 * @module _shared/build-video-settings
 *
 * Which provider, model, and resolution a build clip is made with.
 *
 * A long film is drafted cheap and finished on the shots that made the cut,
 * so a project can name video tiers in `vibe.config.json`:
 *
 *     "build": { "video": {
 *       "tier": "draft",
 *       "draft": { "provider": "grok", "model": "lite", "resolution": "480p" },
 *       "final": { "provider": "grok", "model": "1.5", "resolution": "720p" }
 *     } }
 *
 * `vibe build --tier final --beat b3,b7` then remakes just those clips at
 * the final settings. Each clip is keyed by its settings, so the draft and
 * the final of a beat are separate clips in the content cache: switching a
 * beat back to its draft costs nothing.
 *
 * For each beat, highest first:
 * - provider: the beat's `provider:` cue, `--video-provider`, the tier's
 *   provider, the storyboard's `providers.video`, the project config;
 * - model and resolution: the beat's `videoModel:` / `resolution:` cues,
 *   `--video-model` / `--resolution`, then the tier's, which apply only to
 *   beats on the tier's provider (a beat pinned elsewhere keeps that
 *   provider's defaults).
 *
 * A model or resolution the beat's provider does not offer is a plan
 * validation error, so nothing is paid for.
 */

import { defaultModel, findModel, modelLifecycle } from "@vibeframe/ai-providers";

import { videoRequestProblem } from "../../utils/model-lifecycle.js";
import type { BeatCues } from "./storyboard-parse.js";

export const VIDEO_TIERS = ["draft", "final"] as const;
export type VideoTier = (typeof VIDEO_TIERS)[number];

export interface VideoTierSettings {
  provider?: string;
  /** A catalog model ID or alias for the provider (`lite`, `1.5`, `2.5`). */
  model?: string;
  /** As `--resolution` takes it: `480p`, `720p`, `1080p`. */
  resolution?: string;
}

export interface ProjectVideoSettings {
  /** The tier a build uses when `--tier` is not given. */
  tier?: VideoTier;
  /** How many clips a build runs at once (`--video-concurrency`). Default 4. */
  concurrency?: number;
  draft?: VideoTierSettings;
  final?: VideoTierSettings;
}

/** The tier a build runs at, and its settings; an error when the tier is not configured. */
export function resolveVideoTier(
  flagTier: string | undefined,
  project: ProjectVideoSettings | undefined
): { tier?: VideoTier; settings?: VideoTierSettings; error?: string } {
  const tier = flagTier ?? project?.tier;
  if (!tier) return {};
  if (!(VIDEO_TIERS as readonly string[]).includes(tier)) {
    return { error: `Unknown video tier "${tier}". Use ${VIDEO_TIERS.join(" or ")}.` };
  }
  const settings = project?.[tier as VideoTier];
  if (!settings) {
    return {
      error: `Video tier "${tier}" is not set: add build.video.${tier} ({ provider, model, resolution }) to vibe.config.json.`,
    };
  }
  return { tier: tier as VideoTier, settings };
}

export interface BeatVideoChoice {
  provider: string;
  /**
   * The catalog model ID, when it is not the provider's default. Left out
   * for the default so a clip made before tiers keeps its cache key.
   */
  model?: string;
  /** Normalized (`720p`), when one was asked for. */
  resolution?: string;
}

/** The model and resolution a beat's clip is made with on `provider`, or why it cannot be. */
export function chooseBeatVideo(opts: {
  beatId: string;
  provider: string;
  cues: BeatCues;
  flags: { model?: string; resolution?: string };
  tier?: VideoTierSettings;
}): { choice: BeatVideoChoice; problem?: string } {
  const { provider, cues, flags, tier } = opts;
  const tierApplies = tier !== undefined && (!tier.provider || tier.provider.toLowerCase() === provider);
  const model = text(cues.videoModel) ?? flags.model ?? (tierApplies ? tier?.model : undefined);
  const resolution = text(cues.resolution) ?? flags.resolution ?? (tierApplies ? tier?.resolution : undefined);
  const choice: BeatVideoChoice = { provider };

  let spec;
  try {
    spec = model ? findModel(provider, "video", model) : defaultModel(provider, "video");
  } catch {
    // A provider without catalog video models (an unknown name) is reported elsewhere.
    return { choice };
  }
  if (model && !spec) {
    return { choice, problem: `Beat "${opts.beatId}": "${model}" is not a ${provider} video model.` };
  }
  if (!spec) return { choice };
  const lifecycle = modelLifecycle(spec);
  if (lifecycle.state === "retired") return { choice, problem: `Beat "${opts.beatId}": ${lifecycle.message}` };
  if (!spec.default) choice.model = spec.id;

  if (resolution) {
    if (!spec.resolutions) {
      return { choice, problem: `Beat "${opts.beatId}": ${spec.label} (${spec.id}) takes no resolution setting; remove "${resolution}".` };
    }
    const problem = videoRequestProblem(spec, { resolution });
    if (problem) return { choice, problem: `Beat "${opts.beatId}": ${problem}` };
    const raw = resolution.trim().toLowerCase();
    choice.resolution = /^\d+$/.test(raw) ? `${raw}p` : raw;
  }
  return { choice };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { getApiKeyFromConfig } from "../../config/index.js";
import { PROVIDER_ENV_VARS } from "../../config/schema.js";
import { loadEnv } from "../../utils/api-key.js";
import { estimateImageCostUsd } from "./image-cost.js";
import { selectBeats } from "./beat-selection.js";
import { forces, type BuildForce } from "./build-force.js";
import { chooseBeatVideo, resolveVideoTier, type BeatVideoChoice } from "./build-video-settings.js";
import { expectedVideoCostUsd } from "./video-jobs.js";
import {
  isReadyAssetReference,
  resolveGenericAssetReference,
  resolveTypedAssetReference,
  type AssetReferenceCandidate,
} from "./build-asset-reference.js";
import {
  backdropCacheDescriptor,
  type BuildAssetKind,
  type CacheAssetDescriptor,
  imageRatioForSize,
  keyframeCacheKeys,
  musicCacheDescriptor,
  narrationCacheDescriptor,
  normalizeVideoDuration,
  defaultImageSize,
  keyframeSha256,
  videoAspectRatio,
  videoCacheKeys,
  type VideoAspectRatio,
} from "./build-cache.js";
import {
  SPEECH_GENERATOR_PROVIDERS,
  estimateSeedanceVideoCostUsd,
  speechAudioExtension,
  type SpeechGeneratorProvider,
} from "@vibeframe/ai-providers";
import {
  assetFreshnessFromMetadata,
  assetMetadataPath,
  isPromotedSlot,
  readAssetMetadata,
  type AssetFreshness,
} from "./build-asset-metadata.js";
import { augmentBackdropPrompt } from "./build-backdrop-prompt.js";
import { TTS_PROVIDER_KEYS, asTtsProviderName, pickTtsProvider } from "./tts-providers.js";
import {
  beatCharacterNames,
  parseStoryboard,
  resolveCharacters,
  type ParsedStoryboard,
  type BeatCues,
} from "./storyboard-parse.js";
import { loadStoryboard, strayBeatIssues } from "./storyboard-source.js";
import { readProjectConfig, type LoadedProjectConfig } from "./project-config.js";
import { composerDefaultForKind, kindAssetPolicy } from "./scene-project.js";
import { validateStoryboardMarkdown, type StoryboardValidationIssue } from "./storyboard-edit.js";
import {
  isBuildVideoProvider,
  parseBuildVideoProvider,
  unknownVideoProviderMessage,
  videoProviderConfigKey,
} from "./build-video-providers.js";

export type BuildStage = "assets" | "transcript" | "compose" | "sync" | "render" | "all";
export type BuildPlanStatus = "ready" | "invalid";
export type AssetPlanReason =
  | "canonical-exists"
  | "canonical-stale"
  | "canonical-unknown"
  | "content-cache-hit"
  | "force"
  | "missing"
  | "referenced-asset"
  | "invalid-reference"
  | "promoted-take"
  | "stage-skipped"
  /** The beat's keyframe will be made again, so its clip must be too. */
  | "keyframe-changed";
export type ProviderResolutionKind = BuildAssetKind | "composer";
export type ProviderResolutionSource = "cli" | "storyboard" | "project-config" | "default" | "auto";

export interface BuildPlanBeat {
  id: string;
  heading: string;
  durationSec: number | null;
  cues: BeatCues;
  assets: {
    narration: AssetPlan | null;
    backdrop: AssetPlan | null;
    keyframe: AssetPlan | null;
    video: AssetPlan | null;
    music: AssetPlan | null;
  };
  composition: {
    path: string;
    exists: boolean;
  };
}

export interface AssetPlan {
  kind: BuildAssetKind;
  cue: string;
  provider: string;
  path: string;
  cachePath?: string;
  cacheKey?: string;
  metadataPath?: string;
  freshness?: AssetFreshness;
  sourcePath?: string;
  referenceError?: string;
  exists: boolean;
  canonicalExists: boolean;
  cacheHit: boolean;
  willCopyFromCache: boolean;
  willGenerate: boolean;
  estimatedCostUsd: number;
  reason: AssetPlanReason;
}

export interface ProviderResolution {
  kind: ProviderResolutionKind;
  requested: string | null;
  resolved: string;
  source: ProviderResolutionSource;
  requiresKey: boolean;
  configured: boolean;
  configKey?: string;
  missingKey?: string;
  retryWith: string[];
}

export interface BuildPlanResult {
  schemaVersion: "1";
  kind: "build-plan";
  projectDir: string;
  config: LoadedProjectConfig;
  stage: BuildStage;
  status: BuildPlanStatus;
  currentStage: BuildStage;
  mode: "agent" | "batch" | "auto";
  beat: string | null;
  beats: BuildPlanBeat[];
  missing: string[];
  providers: string[];
  providerResolution: ProviderResolution[];
  estimatedCostUsd: number;
  summary: BuildPlanSummary;
  nextCommands: string[];
  warnings: string[];
  retryWith: string[];
  validation: {
    ok: boolean;
    issues: StoryboardValidationIssue[];
  };
}

export interface BuildPlanSummary {
  beats: number;
  missing: string[];
  providers: string[];
  estimatedCostUsd: number;
  validationErrors: number;
  validationWarnings: number;
}

export interface CreateBuildPlanOptions {
  projectDir: string;
  stage?: BuildStage;
  beat?: string;
  mode?: "agent" | "batch" | "auto";
  skipNarration?: boolean;
  skipBackdrop?: boolean;
  skipVideo?: boolean;
  skipKeyframe?: boolean;
  skipMusic?: boolean;
  /**
   * Skip word-level transcription of narration. Recorded for plan fidelity;
   * transcription is a negligible-cost step (~$0.002/beat) that only runs
   * when a beat has narration and an ElevenLabs or OpenAI key is configured, so it is
   * not itemised as a separate cost line.
   */
  skipTranscript?: boolean;
  ttsProvider?: string;
  voice?: string;
  imageProvider?: string;
  imageQuality?: "standard" | "hd";
  imageSize?: string;
  /** Provider-specific image model override — must match executeSceneBuild for cache parity. */
  imageModel?: string;
  videoProvider?: string;
  /** `draft` or `final`: the project's `build.video.<tier>` settings. */
  videoTier?: string;
  /** A video model for every beat (`--video-model`), under a beat's `videoModel:` cue. */
  videoModel?: string;
  /** A video resolution for every beat (`--resolution`), under a beat's `resolution:` cue. */
  videoResolution?: string;
  musicProvider?: string;
  composer?: string;
  /** Remake existing assets: `true` for all, or the kinds listed. */
  force?: BuildForce;
}

/**
 * Honest per-image estimate for backdrop generation at 1536x1024.
 * OpenAI GPT Image 1.5/2 (mid-2026 pricing): "standard" maps to the API's
 * medium tier (~$0.04/image) and "hd" to high (~$0.13–0.17/image); values
 * below add ~20% headroom for retries. The previous flat $3/image
 * overstated real spend 15–70x and scared users away from backdrops
 * (e.g. 7 beats quoted as ~$21 when the real cost is ~$0.35–1.40).
 */
/**
 * One build image (backdrop, keyframe, character sheet) at the catalog price
 * for its provider, model, and size: what the build reserves against the
 * cost cap and what its take records when the provider meters nothing.
 */
export function buildImageCostUsd(provider: string, model: string | undefined, size: string | undefined): number {
  return estimateImageCostUsd(provider, model, 1, undefined, size).costUsd;
}
const VIDEO_COST_USD = 5;

/**
 * A build clip's expected cost: Seedance from its token formula, any other
 * provider from what it says the request can bill (`expectedVideoCostUsd`),
 * else the tier bound. A build clip is 16:9 at the provider's default
 * resolution, animated from the beat's keyframe when it has one.
 */
export async function buildVideoCostUsd(
  provider: string,
  clip: {
    prompt: string;
    durationSec: number;
    fromKeyframe: boolean;
    ratio?: VideoAspectRatio;
    /** A catalog model ID; the provider's default when unset. */
    model?: string;
    resolution?: string;
  }
): Promise<number> {
  const aspectRatio = clip.ratio ?? "16:9";
  if (provider === "seedance") {
    return estimateSeedanceVideoCostUsd({
      durationSec: clip.durationSec,
      resolution: clip.resolution ?? "720p",
      aspectRatio,
      fast: clip.model === "seedance-2.0-fast",
      v25: clip.model === "seedance-2.5",
    });
  }
  try {
    const usd = await expectedVideoCostUsd(provider, {
      prompt: clip.prompt,
      durationSec: clip.durationSec,
      aspectRatio,
      ...(clip.model ? { model: clip.model } : {}),
      ...(clip.resolution ? { resolution: clip.resolution } : {}),
      // A placeholder: the build passes the keyframe file itself.
      ...(clip.fromKeyframe ? { image: "data:image/png;base64,plan" } : {}),
    });
    if (usd !== undefined) return usd;
  } catch {
    // A request the provider would refuse is reported by the build itself; price it at the bound.
  }
  return VIDEO_COST_USD;
}
const MUSIC_COST_USD = 0.5;
const ELEVENLABS_NARRATION_COST_USD = 0.05;
/** gpt-4o-mini-tts is ~$0.015/min of audio; a beat is ~10–20s. Includes retry headroom. */
const OPENAI_NARRATION_COST_USD = 0.01;
/** gemini-3.8-flash-tts is ~$0.0135/min of audio until 2026-12-31, then ~$0.027; same headroom as OpenAI. */
const GEMINI_NARRATION_COST_USD = 0.01;

/**
 * Per-beat narration cost by resolved TTS provider. Kokoro runs locally and
 * costs $0 — a flat per-narration charge here is what made zero-key builds
 * report phantom spend. Shared by the dry-run estimate and the post-build
 * actuals so the two can never disagree.
 */
export function narrationCostUsd(provider: string | undefined): number {
  if (provider === "elevenlabs") return ELEVENLABS_NARRATION_COST_USD;
  if (provider === "gemini") return GEMINI_NARRATION_COST_USD;
  if (provider === "openai") return OPENAI_NARRATION_COST_USD;
  return 0;
}

/** The narration file extension for a resolved TTS provider (Gemini and Kokoro speak WAV). */
function narrationExtension(provider: string): "mp3" | "wav" {
  return (SPEECH_GENERATOR_PROVIDERS as readonly string[]).includes(provider)
    ? speechAudioExtension(provider as SpeechGeneratorProvider)
    : "mp3";
}
/** Word-level transcription is ~$0.006/min (Whisper) or less (Scribe); a beat is ~10–20s. */
const TRANSCRIPT_COST_USD = 0.002;
const SUPPORTED_BUILD_IMAGE_PROVIDERS = ["openai", "gemini", "grok"] as const;

export async function createBuildPlan(opts: CreateBuildPlanOptions): Promise<BuildPlanResult> {
  const projectDir = resolve(opts.projectDir);
  loadEnv(projectDir);
  const stage = opts.stage ?? "all";
  const config = await readProjectConfig(projectDir);
  // Project kind forces per-kind asset skips (e.g. product/motion have no i2v),
  // OR'd with the explicit `--skip-*` flags. Applied here so the dry-run plan +
  // cost estimate match what the build actually runs.
  const kindPolicy = kindAssetPolicy(config.config.kind);
  // Mirrors executeSceneBuild: `--composer`, else the kind's default. The
  // deterministic composers run in FFmpeg; otherwise the host agent authors
  // each scene. Neither calls a model, so composition is free and needs no key.
  const composer = deterministicComposer(opts.composer) ?? composerDefaultForKind(config.config.kind);
  // The footage composer renders no HTML, so backdrops default off there.
  const composerIsFootage = composer === "footage";
  const skipBackdrop =
    opts.skipBackdrop ?? (composerIsFootage ? true : (kindPolicy.skipBackdrop ?? false));
  const skipKeyframe = opts.skipKeyframe ?? kindPolicy.skipKeyframe ?? false;
  const skipVideo = opts.skipVideo ?? kindPolicy.skipVideo ?? false;
  const storyboardPath = join(projectDir, "STORYBOARD.md");
  const warnings: string[] = [];
  const retryWith: string[] = [];
  const providerResolution: ProviderResolution[] = [];

  if (!existsSync(storyboardPath)) {
    const validation = {
      ok: false,
      issues: [
        {
          severity: "error" as const,
          code: "STORYBOARD_NOT_FOUND",
          message: `STORYBOARD.md not found at ${storyboardPath}.`,
        },
      ],
    };
    return finalizeBuildPlan({
      projectDir,
      config,
      stage,
      status: "invalid",
      currentStage: stage,
      mode: opts.mode ?? config.config.build.mode,
      beat: opts.beat ?? null,
      beats: [],
      missing: ["storyboard"],
      providers: [],
      providerResolution,
      estimatedCostUsd: 0,
      warnings: [`STORYBOARD.md not found at ${storyboardPath}.`],
      retryWith: [`vibe init ${projectDir} --from "<brief>" --json`],
      validation,
    });
  }

  const loaded = await loadStoryboard(projectDir);
  const storyboardMd = loaded.markdown;
  const validation = validateStoryboardMarkdown(storyboardMd);
  // Stray `## Beat` headings in a bundle's STORYBOARD.md are stripped before
  // parsing, so the plan has to be told about them separately or it would
  // price a video the project does not actually describe.
  const validationIssues: StoryboardValidationIssue[] = [
    ...strayBeatIssues(loaded.strayBeatIds),
    ...validation.issues,
  ];
  const parsed = parseStoryboard(storyboardMd);
  const selection = selectBeats(parsed.beats, opts.beat);
  if (selection.error) {
    warnings.push(selection.error);
    retryWith.push(`vibe storyboard list ${projectDir} --json`);
  }
  const sourceBeats = selection.beats;

  const providers = new Set<string>();
  const missing = new Set<string>();
  let estimatedCostUsd = 0;
  const includeAssets = stage === "all" || stage === "assets";
  const includeTranscript = stage === "all" || stage === "transcript";
  const includeCompose = stage === "all" || stage === "compose";
  const mode = opts.mode ?? config.config.build.mode;
  const imageQuality = opts.imageQuality ?? config.config.build.imageQuality ?? "hd";
  const imageSize = opts.imageSize ?? config.config.build.imageSize ?? defaultImageSize(config.config.aspect);
  const videoRatio = videoAspectRatio(config.config.aspect);
  // The video tier: `--tier`, else `build.video.tier`. Its settings apply below.
  const videoTier = resolveVideoTier(opts.videoTier, config.config.build.video);
  const videoSettingIssues: StoryboardValidationIssue[] = videoTier.error
    ? [{ severity: "error", code: "VIDEO_TIER_NOT_SET", message: videoTier.error }]
    : [];
  const imageRatio = imageRatioForSize(imageSize);
  const resolved = await resolvePlanProviders({
    projectDir,
    config,
    parsed,
    opts,
    composer: includeCompose ? composer : undefined,
    tierProvider: videoTier.settings?.provider,
  });

  const warnedProviderKinds = new Set<string>();
  const noteProviderNeed = (resolution: ProviderResolution, commandContext: string) => {
    if (resolution.configured || !resolution.requiresKey) return;
    const key = `${resolution.kind}:${resolution.resolved}`;
    if (warnedProviderKinds.has(key)) return;
    warnedProviderKinds.add(key);
    const missingKey = resolution.missingKey ? ` (${resolution.missingKey})` : "";
    warnings.push(
      `${commandContext} will need ${resolution.resolved}${missingKey}, but no key/config is available.`
    );
    retryWith.push(...resolution.retryWith);
  };

  // A `provider:` cue pins a beat's video provider, as it does in the build.
  const beatVideoProvider = (cue: BeatCues): string => {
    const pinned = stringOrUndefined(cue.provider);
    return pinned ? (parseBuildVideoProvider(pinned) ?? pinned) : resolved.video.resolved;
  };
  // What each beat's clip is expected to cost, asked of its provider before the
  // (synchronous) per-beat plan below; the same figure `generate video --dry-run` gives.
  const videoCosts = new Map<string, number>();
  // Each clip's model and resolution: its cues, the flags, then the tier.
  const videoChoices = new Map<string, BeatVideoChoice>();
  for (const beat of sourceBeats) {
    const cue = beat.cues ?? {};
    if (!stringOrUndefined(cue.video) && !stringOrUndefined(cue.keyframe)) continue;
    const { choice, problem } = chooseBeatVideo({
      beatId: beat.id,
      provider: beatVideoProvider(cue),
      cues: cue,
      flags: { model: opts.videoModel, resolution: opts.videoResolution },
      tier: videoTier.settings,
    });
    videoChoices.set(beat.id, choice);
    if (problem && includeAssets && !skipVideo) {
      videoSettingIssues.push({ severity: "error", code: "INVALID_VIDEO_SETTING", beatId: beat.id, message: problem });
    }
  }
  if (includeAssets && !skipVideo) {
    for (const beat of sourceBeats) {
      const cue = beat.cues ?? {};
      const prompt = stringOrUndefined(cue.video) ?? stringOrUndefined(cue.keyframe);
      if (!prompt) continue;
      const fromKeyframe = Boolean(stringOrUndefined(cue.keyframe)) && !skipKeyframe;
      const choice = videoChoices.get(beat.id);
      videoCosts.set(
        beat.id,
        await buildVideoCostUsd(beatVideoProvider(cue), {
          prompt,
          durationSec: normalizeVideoDuration(beat.duration),
          fromKeyframe,
          ratio: videoRatio,
          model: choice?.model,
          resolution: choice?.resolution,
        })
      );
    }
  }

  // Each character's sheet, at the path the build gives it: the image a
  // character names, else the sheet the build generates.
  const characterSheets = new Map(
    resolveCharacters(parsed.frontmatter).map((character) => [
      character.name,
      character.imagePath ?? `assets/character-${character.name}.png`,
    ])
  );
  const beats = sourceBeats.map((beat) => {
    const cue = beat.cues ?? {};
    const voice = stringOrUndefined(cue.voice) ?? resolved.voice;
    const narrationText = stringOrUndefined(cue.narration);
    const backdropPrompt = stringOrUndefined(cue.backdrop);
    const augmentedBackdropPrompt = backdropPrompt ? augmentBackdropPrompt(backdropPrompt) : null;
    const videoPrompt = stringOrUndefined(cue.video);
    const keyframePrompt = stringOrUndefined(cue.keyframe);
    const musicPrompt = stringOrUndefined(cue.music);
    const genericReference = resolveGenericAssetReference(projectDir, cue.asset);
    const narrationReference = resolveTypedAssetReference(projectDir, "narration", cue.narration);
    const backdropReference =
      resolveTypedAssetReference(projectDir, "backdrop", cue.backdrop) ??
      (!backdropPrompt && genericReference?.kind === "backdrop" ? genericReference : null);
    const videoReference =
      resolveTypedAssetReference(projectDir, "video", cue.video) ??
      (!videoPrompt && genericReference?.kind === "video" ? genericReference : null);
    const musicReference =
      resolveTypedAssetReference(projectDir, "music", cue.music) ??
      (!musicPrompt && genericReference?.kind === "music" ? genericReference : null);
    const narrationCue = narrationText ?? narrationReference?.raw;
    const backdropCue = backdropPrompt ?? backdropReference?.raw;
    // A `keyframe:` cue produces a clip via image-to-video even without a
    // `video:` cue (the keyframe prompt then supplies the motion prompt too).
    const videoCue = videoPrompt ?? videoReference?.raw ?? keyframePrompt;
    const musicCue = musicPrompt ?? musicReference?.raw;
    const videoProvider = beatVideoProvider(cue);
    const narrationCost = narrationCostUsd(resolved.narration.resolved);
    const narrationCache =
      narrationText && !narrationReference
        ? narrationCacheDescriptor({
            beatId: beat.id,
            cue: narrationText,
            provider: resolved.narration.resolved,
            voice,
            ext: narrationExtension(resolved.narration.resolved),
          })
        : null;
    const backdropCache =
      augmentedBackdropPrompt && !backdropReference
        ? backdropCacheDescriptor({
            beatId: beat.id,
            cue: augmentedBackdropPrompt,
            provider: resolved.image.resolved,
            quality: imageQuality,
            size: imageSize,
            ratio: imageRatio,
            model: opts.imageModel,
          })
        : null;
    // The character sheets this beat uses, by the paths the build keys on.
    const characterRefs = beatCharacterNames(cue)
      .map((name) => characterSheets.get(name))
      .filter((path): path is string => path !== undefined);
    const videoKeys =
      (videoPrompt || keyframePrompt) && !videoReference
        ? videoCacheKeys({
            beatId: beat.id,
            cue: videoPrompt ?? keyframePrompt!,
            provider: videoProvider,
            duration: beat.duration,
            // A keyframe beat's sheets feed the keyframe, not the clip.
            characters: keyframePrompt ? undefined : characterRefs,
            keyframe: keyframePrompt,
            keyframeSha256: keyframePrompt ? keyframeSha256(projectDir, beat.id) : undefined,
            ratio: videoRatio,
            model: videoChoices.get(beat.id)?.model,
            resolution: videoChoices.get(beat.id)?.resolution,
          })
        : null;
    const videoCache = videoKeys?.descriptor ?? null;
    // A keyframe is its clip's first frame, so it is made at the clip's ratio.
    const keyframeKeys = keyframePrompt
      ? keyframeCacheKeys({
          beatId: beat.id,
          cue: keyframePrompt,
          provider: resolved.image.resolved,
          quality: imageQuality,
          size: imageSize,
          ratio: videoRatio,
          characters: characterRefs,
          model: opts.imageModel,
        })
      : null;
    const keyframeCache = keyframeKeys?.descriptor ?? null;
    const musicCache =
      musicPrompt && !musicReference
        ? musicCacheDescriptor({
            beatId: beat.id,
            cue: musicPrompt,
            provider: resolved.music.resolved,
            duration: beat.duration,
          })
        : null;

    const narration =
      narrationCue && !opts.skipNarration
        ? assetPlan({
            kind: "narration",
            beatId: beat.id,
            cue: narrationCue,
            provider: resolved.narration.resolved,
            path:
              firstExisting(projectDir, [
                `assets/narration-${beat.id}.mp3`,
                `assets/narration-${beat.id}.wav`,
              ]) ?? `assets/narration-${beat.id}.${narrationCache?.ext ?? "mp3"}`,
            cache: narrationCache,
            reference: narrationReference,
            projectDir,
            force: forces(opts.force, "narration"),
            cost: narrationCost,
            active: includeAssets,
          })
        : null;
    const backdrop =
      backdropCue && !skipBackdrop
        ? assetPlan({
            kind: "backdrop",
            beatId: beat.id,
            cue: backdropCue,
            provider: resolved.image.resolved,
            path: `assets/backdrop-${beat.id}.png`,
            cache: backdropCache,
            reference: backdropReference,
            projectDir,
            force: forces(opts.force, "backdrop"),
            cost: buildImageCostUsd(resolved.image.resolved, opts.imageModel, imageSize),
            active: includeAssets,
          })
        : null;
    const keyframe =
      keyframePrompt && !skipKeyframe
        ? assetPlan({
            kind: "keyframe",
            beatId: beat.id,
            cue: keyframePrompt,
            provider: resolved.image.resolved,
            path: `assets/keyframe-${beat.id}.png`,
            cache: keyframeCache,
            legacyCacheKey: keyframeKeys?.legacyKey,
            reference: null,
            projectDir,
            force: forces(opts.force, "keyframe"),
            cost: buildImageCostUsd(resolved.image.resolved, opts.imageModel, imageSize),
            active: includeAssets,
          })
        : null;
    const plannedVideo =
      videoCue && !skipVideo
        ? assetPlan({
            kind: "video",
            beatId: beat.id,
            cue: videoCue,
            provider: videoProvider,
            path: `assets/video-${beat.id}.mp4`,
            cache: videoCache,
            legacyCacheKey: videoKeys?.legacyKey,
            reference: videoReference,
            projectDir,
            force: forces(opts.force, "video"),
            cost: videoCosts.get(beat.id) ?? VIDEO_COST_USD,
            active: includeAssets,
          })
        : null;
    const music =
      musicCue && !opts.skipMusic
        ? assetPlan({
            kind: "music",
            beatId: beat.id,
            cue: musicCue,
            provider: resolved.music.resolved,
            path: `assets/music-${beat.id}.mp3`,
            cache: musicCache,
            reference: musicReference,
            projectDir,
            force: forces(opts.force, "music"),
            cost: MUSIC_COST_USD,
            active: includeAssets,
          })
        : null;
    // A keyframe made again is new bytes, and its clip is keyed to them: the
    // clip cannot come from the slot or the content cache.
    const video =
      plannedVideo &&
      keyframe?.willGenerate &&
      !plannedVideo.willGenerate &&
      plannedVideo.reason !== "promoted-take" &&
      plannedVideo.reason !== "referenced-asset"
        ? {
            ...plannedVideo,
            willGenerate: true,
            willCopyFromCache: false,
            estimatedCostUsd: videoCosts.get(beat.id) ?? VIDEO_COST_USD,
            reason: "keyframe-changed" as const,
          }
        : plannedVideo;
    const compositionPath = `compositions/scene-${beat.id}.html`;
    const compositionExists = existsSync(join(projectDir, compositionPath));

    for (const asset of [narration, backdrop, keyframe, video, music]) {
      if (!asset) continue;
      if (asset.referenceError) {
        missing.add("assets");
        warnings.push(asset.referenceError);
        retryWith.push(
          `vibe storyboard set ${projectDir} ${beat.id} ${asset.kind} "<prompt-or-project-asset-path>" --json`
        );
        continue;
      }
      if (asset.willGenerate || asset.willCopyFromCache) {
        estimatedCostUsd += asset.estimatedCostUsd;
        missing.add("assets");
        providers.add(asset.provider);
      }
      if (asset.reason === "canonical-unknown") {
        warnings.push(
          `${asset.kind} asset for beat "${beat.id}" exists without freshness metadata; use --force if the cue changed.`
        );
        retryWith.push(`vibe build ${projectDir} --beat ${beat.id} --stage assets --force --json`);
      }
    }
    if (narration?.willGenerate) noteProviderNeed(resolved.narration, "Narration");
    if (backdrop?.willGenerate && isSupportedBuildImageProvider(resolved.image.resolved))
      noteProviderNeed(resolved.image, "Backdrop generation");
    if (keyframe?.willGenerate && isSupportedBuildImageProvider(resolved.image.resolved))
      noteProviderNeed(resolved.image, "Keyframe generation");
    if (video?.willGenerate) noteProviderNeed(resolved.video, "Video generation");
    if (music?.willGenerate) noteProviderNeed(resolved.music, "Music generation");
    if (!compositionExists) missing.add("compositions");
    if (includeCompose && !compositionExists && resolved.composer) {
      providers.add(resolved.composer.resolved);
    }

    return {
      id: beat.id,
      heading: beat.heading,
      durationSec: beat.duration ?? null,
      cues: cue,
      assets: { narration, backdrop, keyframe, video, music },
      composition: {
        path: compositionPath,
        exists: compositionExists,
      },
    };
  });
  // Transcript stage: word timings for each narrated beat. Nearly free
  // but modeled so `--stage transcript` reports a non-zero, faithful estimate.
  if (includeTranscript && !opts.skipNarration) {
    const narratedBeats = beats.filter((beat) => beat.assets.narration != null).length;
    estimatedCostUsd += narratedBeats * TRANSCRIPT_COST_USD;
  }

  providerResolution.push(...providerResolutionsForPlan(resolved, beats, opts, includeAssets));

  if (
    includeAssets &&
    !skipBackdrop &&
    !isSupportedBuildImageProvider(resolved.image.resolved)
  ) {
    const unsupportedBackdropBeats = beats.filter((beat) =>
      isBuildGeneratedBackdropPlan(beat.assets.backdrop)
    );
    for (const beat of unsupportedBackdropBeats) {
      validationIssues.push({
        severity: "error",
        code: "UNSUPPORTED_BUILD_IMAGE_PROVIDER",
        beatId: beat.id,
        message:
          `Build backdrop generation supports openai, gemini, and grok. Beat "${beat.id}" ` +
          `resolves image provider "${resolved.image.resolved}"; rerun with one of those or ` +
          "replace the backdrop cue with a project asset path.",
      });
    }
    if (unsupportedBackdropBeats.length > 0) {
      const beatFlag = opts.beat ? ` --beat ${opts.beat}` : "";
      retryWith.push(
        `vibe build ${projectDir}${beatFlag} --stage assets --image-provider openai --json`
      );
    }
  }
  if (includeAssets) {
    // A build never swaps an unknown video provider for another paid one.
    for (const beat of beats) {
      const provider = beat.assets.video?.provider;
      if (!provider || isBuildVideoProvider(provider)) continue;
      validationIssues.push({
        severity: "error",
        code: "UNKNOWN_BUILD_VIDEO_PROVIDER",
        beatId: beat.id,
        message: `Beat "${beat.id}": ${unknownVideoProviderMessage(provider)}`,
      });
    }
  }
  validationIssues.push(...videoSettingIssues);
  const validationOk = !validationIssues.some((issue) => issue.severity === "error");

  if (!existsSync(join(projectDir, config.config.composition.entry))) {
    missing.add("root-composition");
    if (validationOk) retryWith.push(`vibe build ${projectDir} --stage sync --json`);
  }
  if (config.legacy) {
    warnings.push(
      `Using legacy ${config.source}; write ${projectDir}/vibe.config.json to use the TO-BE project contract.`
    );
  }
  if (!validation.ok) {
    retryWith.push(
      `vibe storyboard validate ${projectDir} --json`,
      `vibe storyboard revise ${projectDir} --from "<request>" --dry-run --json`
    );
  }

  if (validationOk && includeAssets && !skipBackdrop) {
    const generatedBackdrops = beats
      .map((beat) => beat.assets.backdrop)
      .filter((asset): asset is AssetPlan => Boolean(asset?.willGenerate));
    if (generatedBackdrops.length > 0) {
      const cost = generatedBackdrops.reduce((sum, asset) => sum + asset.estimatedCostUsd, 0);
      const beatFlag = opts.beat ? ` --beat ${opts.beat}` : "";
      const skipCommand = `vibe build ${projectDir}${beatFlag} --stage ${stage} --skip-backdrop --json`;
      warnings.push(
        `Backdrop image generation will run for ${generatedBackdrops.length} beat(s), estimated $${cost.toFixed(2)}. Use --skip-backdrop for HTML/CSS-derived visuals: ${skipCommand}`
      );
      retryWith.push(skipCommand);
    }
  }

  // Character sheets are generated once per build (project-level), before
  // per-beat video and keyframes. Estimate cost for referenced, prompt-based
  // characters that are not already on disk so `--max-cost` gates them. The
  // build makes them whenever clips or keyframes run, so a stills-only run
  // (`--skip-video`) pays for them too.
  if (validationOk && includeAssets && !(skipVideo && skipKeyframe)) {
    const referenced = new Set<string>();
    for (const beat of sourceBeats) {
      for (const name of beatCharacterNames(beat.cues)) referenced.add(name);
    }
    if (referenced.size > 0) {
      const toGenerate = resolveCharacters(parsed.frontmatter).filter(
        (c) =>
          referenced.has(c.name) &&
          c.prompt &&
          (forces(opts.force, "character") || !existsSync(join(projectDir, `assets/character-${c.name}.png`)))
      );
      if (toGenerate.length > 0) {
        estimatedCostUsd += toGenerate.length * buildImageCostUsd(resolved.image.resolved, opts.imageModel, imageSize);
        missing.add("assets");
      }
    }
  }

  return finalizeBuildPlan({
    projectDir,
    config,
    stage,
    status: validationOk ? "ready" : "invalid",
    currentStage: stage,
    mode,
    beat: opts.beat ?? null,
    beats,
    missing: [...missing],
    providers: [...providers].filter(Boolean),
    providerResolution,
    estimatedCostUsd: ceilCents(estimatedCostUsd),
    warnings,
    retryWith,
    validation: {
      ok: validationOk,
      issues: validationIssues,
    },
  });
}

/**
 * A plan total in whole cents, rounded up: a cap the plan passes then covers
 * every reservation the build makes from the same unrounded estimates.
 */
function ceilCents(usd: number): number {
  return Math.max(0, Math.ceil(usd * 100 - 1e-6) / 100);
}

function finalizeBuildPlan(
  plan: Omit<BuildPlanResult, "schemaVersion" | "kind" | "summary" | "nextCommands">
): BuildPlanResult {
  const providers = [...plan.providers].filter(Boolean);
  const missing = [...plan.missing];
  const summary: BuildPlanSummary = {
    beats: plan.beats.length,
    missing,
    providers,
    estimatedCostUsd: Number(plan.estimatedCostUsd.toFixed(2)),
    validationErrors: plan.validation.issues.filter((issue) => issue.severity === "error").length,
    validationWarnings: plan.validation.issues.filter((issue) => issue.severity === "warning")
      .length,
  };
  return {
    schemaVersion: "1",
    kind: "build-plan",
    ...plan,
    providers,
    missing,
    providerResolution: plan.providerResolution,
    summary,
    nextCommands: nextCommandsForPlan({ ...plan, missing, providers, summary }),
    retryWith: unique(plan.retryWith),
  };
}

function isBuildGeneratedBackdropPlan(asset: AssetPlan | null): boolean {
  if (!asset || asset.kind !== "backdrop") return false;
  return !["referenced-asset", "invalid-reference", "stage-skipped"].includes(asset.reason);
}

function isSupportedBuildImageProvider(provider: string): boolean {
  return SUPPORTED_BUILD_IMAGE_PROVIDERS.includes(
    provider as (typeof SUPPORTED_BUILD_IMAGE_PROVIDERS)[number]
  );
}

function nextCommandsForPlan(
  plan: Omit<BuildPlanResult, "schemaVersion" | "kind" | "nextCommands">
): string[] {
  if (plan.status === "invalid") return unique(plan.retryWith);
  const commands: string[] = [];
  if (plan.missing.includes("assets"))
    commands.push(`vibe build ${plan.projectDir} --stage assets --json`);
  if (plan.missing.includes("compositions"))
    commands.push(`vibe build ${plan.projectDir} --stage compose --json`);
  if (plan.missing.includes("root-composition"))
    commands.push(`vibe build ${plan.projectDir} --stage sync --json`);
  if (commands.length === 0)
    commands.push(`vibe build ${plan.projectDir} --stage ${plan.stage} --json`);
  return unique(commands);
}

function assetPlan(opts: {
  kind: BuildAssetKind;
  beatId: string;
  cue: string;
  provider: string;
  path: string;
  cache: CacheAssetDescriptor | null;
  /** An older cache key that still counts as fresh (see `videoCacheKeys`). */
  legacyCacheKey?: string;
  reference?: AssetReferenceCandidate | null;
  projectDir: string;
  cost: number;
  active: boolean;
  force?: boolean;
}): AssetPlan {
  if (!opts.active) {
    return {
      kind: opts.kind,
      cue: opts.cue,
      provider: opts.provider,
      path: opts.path,
      cachePath: opts.cache?.path,
      cacheKey: opts.cache?.key,
      metadataPath: assetMetadataPath(opts.kind, opts.beatId),
      exists: false,
      canonicalExists: false,
      cacheHit: false,
      willCopyFromCache: false,
      willGenerate: false,
      estimatedCostUsd: 0,
      reason: "stage-skipped",
    };
  }

  if (opts.reference) {
    const ready = isReadyAssetReference(opts.reference);
    const sourcePath = opts.reference.relPath ?? opts.reference.raw;
    return {
      kind: opts.kind,
      cue: opts.cue,
      provider: "local",
      path: ready ? sourcePath : opts.path,
      sourcePath,
      referenceError: opts.reference.error,
      freshness: ready ? "referenced" : undefined,
      exists: ready,
      canonicalExists: false,
      cacheHit: false,
      willCopyFromCache: false,
      willGenerate: false,
      estimatedCostUsd: 0,
      reason: ready ? "referenced-asset" : "invalid-reference",
    };
  }

  const canonicalExists = existsSync(join(opts.projectDir, opts.path));
  const cacheHit = opts.cache ? existsSync(join(opts.projectDir, opts.cache.path)) : false;
  const freshness = assetFreshnessFromMetadata({
    projectDir: opts.projectDir,
    kind: opts.kind,
    beatId: opts.beatId,
    expectedCacheKey: opts.cache?.key,
    legacyCacheKey: opts.legacyCacheKey,
    canonicalExists,
    cue: opts.cue,
  });
  const promoted = canonicalExists && freshness === "fresh" && isPromotedSlot(readAssetMetadata(opts.projectDir, opts.kind, opts.beatId), opts.cue);
  const force = !!opts.force;
  const canonicalUsable = canonicalExists && freshness !== "stale";
  const needsAssetRefresh = !canonicalUsable;
  const willCopyFromCache = !force && needsAssetRefresh && cacheHit;
  const willGenerate = force || (needsAssetRefresh && !cacheHit);
  const reason: AssetPlanReason = force
    ? "force"
    : promoted
      ? "promoted-take"
      : canonicalExists && freshness === "stale"
      ? "canonical-stale"
      : canonicalExists && freshness === "unknown"
        ? "canonical-unknown"
        : canonicalExists
          ? "canonical-exists"
          : cacheHit
            ? "content-cache-hit"
            : "missing";
  return {
    kind: opts.kind,
    cue: opts.cue,
    provider: opts.provider,
    path: opts.path,
    cachePath: opts.cache?.path,
    cacheKey: opts.cache?.key,
    metadataPath: assetMetadataPath(opts.kind, opts.beatId),
    freshness,
    exists: canonicalExists,
    canonicalExists,
    cacheHit,
    willCopyFromCache,
    willGenerate,
    estimatedCostUsd: willGenerate ? opts.cost : 0,
    reason,
  };
}

function providerResolutionsForPlan(
  resolved: ResolvedBuildProviders,
  beats: BuildPlanBeat[],
  opts: CreateBuildPlanOptions,
  includeAssets: boolean
): ProviderResolution[] {
  const needsProvider = (kind: keyof BuildPlanBeat["assets"]) =>
    beats.some((beat) => {
      const asset = beat.assets[kind];
      return (
        asset &&
        asset.reason !== "referenced-asset" &&
        asset.reason !== "invalid-reference" &&
        asset.reason !== "stage-skipped"
      );
    });
  return [
    includeAssets && !opts.skipNarration && needsProvider("narration") ? resolved.narration : null,
    includeAssets && !opts.skipBackdrop && needsProvider("backdrop") ? resolved.image : null,
    includeAssets && !opts.skipKeyframe && needsProvider("keyframe") ? resolved.image : null,
    includeAssets && !opts.skipVideo && needsProvider("video") ? resolved.video : null,
    includeAssets && !opts.skipMusic && needsProvider("music") ? resolved.music : null,
    resolved.composer ?? null,
  ].filter((resolution): resolution is ProviderResolution => Boolean(resolution));
}

interface ResolvedBuildProviders {
  narration: ProviderResolution;
  image: ProviderResolution;
  video: ProviderResolution;
  music: ProviderResolution;
  composer?: ProviderResolution;
  voice?: string;
}

async function resolvePlanProviders(opts: {
  projectDir: string;
  config: LoadedProjectConfig;
  parsed: ParsedStoryboard;
  opts: CreateBuildPlanOptions;
  /** The deterministic composer the build will run, if any. */
  composer?: DeterministicComposer;
  /** The video tier's provider, under `--video-provider`. */
  tierProvider?: string;
}): Promise<ResolvedBuildProviders> {
  const frontmatterProviders = opts.parsed.frontmatter?.providers as
    | Record<string, unknown>
    | undefined;
  const narrationInput = providerInput({
    cli: opts.opts.ttsProvider,
    storyboard: stringOrUndefined(frontmatterProviders?.tts),
    projectConfig: opts.config.config.providers.narration,
    fallback: "auto",
  });
  const imageInput = providerInput({
    cli: opts.opts.imageProvider,
    storyboard: stringOrUndefined(frontmatterProviders?.image),
    projectConfig: opts.config.config.providers.image,
    fallback: "openai",
  });
  const videoInput = providerInput({
    cli: opts.opts.videoProvider ?? opts.tierProvider,
    storyboard: stringOrUndefined(frontmatterProviders?.video),
    projectConfig: opts.config.config.providers.video,
    fallback: "seedance",
  });
  const musicInput = providerInput({
    cli: opts.opts.musicProvider,
    storyboard: stringOrUndefined(frontmatterProviders?.music),
    projectConfig: opts.config.config.providers.music,
    fallback: "elevenlabs",
  });

  const narration = await resolveNarrationProvider(narrationInput, opts.projectDir);
  const image = await keyedProviderResolution(
    {
      kind: "backdrop",
      input: {
        ...imageInput,
        value: normalizeImageProvider(imageInput.value),
      },
      configKey: imageConfigKey(normalizeImageProvider(imageInput.value)),
    },
    opts.projectDir
  );
  // An unknown name stays as written so the plan reports it instead of
  // pricing a different provider.
  const knownVideoProvider = parseBuildVideoProvider(videoInput.value);
  const video = knownVideoProvider
    ? await keyedProviderResolution(
        {
          kind: "video",
          input: { ...videoInput, value: knownVideoProvider },
          configKey: videoConfigKey(knownVideoProvider),
        },
        opts.projectDir
      )
    : {
        // No key to name for a provider that does not exist; validation reports it.
        kind: "video" as const,
        requested: videoInput.requested,
        resolved: videoInput.value,
        source: videoInput.source,
        requiresKey: false,
        configured: false,
        retryWith: [],
      };
  const musicProvider = normalizeMusicProvider(musicInput.value);
  const music = await keyedProviderResolution(
    {
      kind: "music",
      input: {
        ...musicInput,
        value: musicProvider,
      },
      configKey: musicProvider,
    },
    opts.projectDir
  );
  const composer: ProviderResolution | undefined = opts.composer
    ? {
        kind: "composer",
        requested: stringOrUndefined(opts.opts.composer) ?? null,
        resolved: opts.composer,
        source: stringOrUndefined(opts.opts.composer) ? "cli" : "default",
        requiresKey: false,
        configured: true,
        retryWith: [],
      }
    : undefined;
  return {
    narration,
    image,
    video,
    music,
    composer,
    voice: opts.opts.voice ?? stringOrUndefined(opts.parsed.frontmatter?.voice),
  };
}

interface ProviderInput {
  value: string;
  requested: string | null;
  source: ProviderResolutionSource;
}

function providerInput(opts: {
  cli?: string | null;
  storyboard?: string | null;
  projectConfig?: string | null;
  fallback: string;
}): ProviderInput {
  const cli = stringOrUndefined(opts.cli);
  if (cli) return { value: cli, requested: cli, source: "cli" };
  const storyboard = stringOrUndefined(opts.storyboard);
  if (storyboard) return { value: storyboard, requested: storyboard, source: "storyboard" };
  const projectConfig = stringOrUndefined(opts.projectConfig);
  if (projectConfig)
    return { value: projectConfig, requested: projectConfig, source: "project-config" };
  return {
    value: opts.fallback,
    requested: null,
    source: opts.fallback === "auto" ? "auto" : "default",
  };
}

async function resolveNarrationProvider(
  input: ProviderInput,
  projectDir: string
): Promise<ProviderResolution> {
  // pickTtsProvider, as resolveTtsProvider uses it: an explicit choice wins; auto takes
  // the first speech provider with a key (ElevenLabs, Gemini, OpenAI), then
  // local Kokoro. An unknown value is treated as auto.
  const preferred = asTtsProviderName(input.value.toLowerCase()) ?? "auto";
  const hasKey = async ({ configKey }: { configKey: string }) =>
    Boolean(await getApiKeyFromConfig(configKey, { cwd: projectDir }));
  const resolved = await pickTtsProvider(preferred, hasKey);
  const key = resolved === "kokoro" ? undefined : TTS_PROVIDER_KEYS[resolved];
  const hasResolvedKey = key ? await hasKey(key) : true;
  return {
    kind: "narration",
    requested: input.requested,
    resolved,
    source: input.source,
    requiresKey: Boolean(key),
    configured: hasResolvedKey,
    ...(key ? { configKey: key.configKey } : {}),
    ...(key && !hasResolvedKey ? { missingKey: key.envVar } : {}),
    retryWith: key && !hasResolvedKey ? ["vibe setup --full"] : [],
  };
}

async function keyedProviderResolution(
  opts: {
    kind: ProviderResolutionKind;
    input: ProviderInput;
    configKey: string;
  },
  projectDir: string
): Promise<ProviderResolution> {
  const configured = Boolean(await getApiKeyFromConfig(opts.configKey, { cwd: projectDir }));
  return {
    kind: opts.kind,
    requested: opts.input.requested,
    resolved: opts.input.value,
    source: opts.input.source,
    requiresKey: true,
    configured,
    configKey: opts.configKey,
    ...(!configured ? { missingKey: providerEnvVar(opts.configKey) } : {}),
    retryWith: configured ? [] : ["vibe setup --full"],
  };
}

function firstExisting(projectDir: string, paths: string[]): string | null {
  for (const path of paths) {
    if (existsSync(join(projectDir, path))) return path;
  }
  return null;
}

function normalizeImageProvider(value: string | null | undefined): string {
  const provider = String(value ?? "openai").toLowerCase();
  return provider || "openai";
}

function normalizeMusicProvider(value: string | null | undefined): string {
  const provider = String(value ?? "elevenlabs").toLowerCase();
  return provider === "replicate" ? "replicate" : "elevenlabs";
}

function imageConfigKey(provider: string): string {
  if (provider === "grok") return "xai";
  if (provider === "gemini") return "google";
  return "openai";
}

function videoConfigKey(provider: string): string {
  return videoProviderConfigKey(provider);
}

function providerEnvVar(configKey: string): string {
  return PROVIDER_ENV_VARS[configKey] ?? `${configKey.toUpperCase()}_API_KEY`;
}

type DeterministicComposer = "template" | "footage";

/** The FFmpeg-only composers `vibe build --composer` accepts. */
export const DETERMINISTIC_COMPOSERS: readonly DeterministicComposer[] = ["template", "footage"];

function deterministicComposer(value: unknown): DeterministicComposer | undefined {
  const name = stringOrUndefined(value)?.toLowerCase();
  return DETERMINISTIC_COMPOSERS.find((composer) => composer === name);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function unique(items: string[]): string[] {
  return [...new Set(items.filter((item) => item.length > 0))];
}


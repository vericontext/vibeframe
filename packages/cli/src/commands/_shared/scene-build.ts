/**
 * @module _shared/scene-build
 *
 * v0.60 one-shot driver: read STORYBOARD.md (with frontmatter + per-beat
 * cues from C2), dispatch the AI primitives the cues call for, run
 * `compose-scenes-with-skills`, then optionally render to MP4.
 *
 * The intent is to make the storyboard the single source of truth — `vibe
 * scene build` walks it and produces an MP4. Per-beat cues drive TTS +
 * image generation; project frontmatter sets defaults. CLI flags override.
 *
 * Idempotent: assets that already exist on disk are reused unless `force`.
 *
 * Scope held tight for v0.60:
 *   - TTS via `resolveTtsProvider` (ElevenLabs / OpenAI / Kokoro auto-fallback)
 *   - T2I via OpenAI, Gemini, or Grok
 *   - No transcribe step (compose handles its own)
 *   - No root `index.html` synthesis — driver expects the project to
 *     already have one with sub-composition references.
 */

import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  createImageGenerator,
  type ImageOptions,
  type VideoJob,
  isProviderError,
} from "@vibeframe/ai-providers";

import { getAudioDuration } from "../../utils/audio.js";
import { ffmpegToolsAvailable } from "./ffmpeg-gate.js";
import { mapWithConcurrency } from "../../utils/concurrency.js";
import { composeAiVideo } from "./compose-aivideo.js";
import { executeFootageAssemble, type FootageAssembleReport } from "./footage-assemble.js";
import {
  composerDefaultForKind,
  isSceneKind,
  kindAssetPolicy,
  type SceneKind,
} from "./scene-project.js";
import type { ComposerProvider } from "./composer-resolve.js";
import { getComposePrompts, type ComposePromptsBeat } from "./compose-prompts.js";
import { getApiKeyFromConfig } from "../../config/index.js";
import { loadEnv } from "../../utils/api-key.js";
import { transcribeNarrationWords, beatTranscriptRelPath } from "./transcribe-narration.js";
import { findSttProvider } from "./transcription.js";
import { executeSceneRender, type SceneRenderResult } from "./scene-render.js";
import {
  beatCharacterNames,
  parseStoryboard,
  resolveCharacters,
  type Beat,
  type StoryboardCueKey,
  type ResolvedCharacter,
} from "./storyboard-parse.js";
import { loadStoryboardMarkdown } from "./storyboard-source.js";
import { selectBeats } from "./beat-selection.js";
import { forces, type BuildForce } from "./build-force.js";
import type { ReviewAction } from "./review-report.js";
import { checkClip, type ClipCheck } from "./clip-check.js";
import { chooseBeatVideo, resolveVideoTier, type VideoTierSettings } from "./build-video-settings.js";
import { videoModelFlagsFor } from "../../utils/model-lifecycle.js";
import { scaffoldSceneProject } from "./scene-project.js";
import {
  buildVideoCostUsd,
  createBuildPlan,
  narrationCostUsd,
  type BuildPlanResult,
  type BuildStage,
} from "./build-plan.js";
import {
  isReadyAssetReference,
  resolveGenericAssetReference,
  resolveTypedAssetReference,
  type AssetReferenceCandidate,
} from "./build-asset-reference.js";
import {
  syncRootComposition,
  resolveSyncedBeatDuration,
  type RootSyncBeatInput,
} from "./root-sync.js";
import {
  backdropCacheDescriptor,
  characterCacheDescriptor,
  keyframeCacheKeys,
  type BuildAssetKind,
  imageRatioForSize,
  musicCacheDescriptor,
  narrationCacheDescriptor,
  normalizeMusicDuration,
  defaultImageSize,
  keyframeSha256,
  normalizeVideoDuration,
  videoAspectRatio,
  videoCacheKeys,
  type VideoAspectRatio,
} from "./build-cache.js";
import {
  assetMetadataPath,
  isFreshCanonicalAsset,
  isPromotedSlot,
  recordAssetCheck,
  readAssetMetadata,
  slotCue,
  writeAssetMetadata,
  type AssetFreshness,
} from "./build-asset-metadata.js";
import { augmentBackdropPrompt } from "./build-backdrop-prompt.js";
import { executeVideoGenerate } from "../ai-video.js";
import { executeMusic } from "../generate/music.js";
import {
  BuildBudget,
  OVER_BUDGET,
  describeRefusals,
  failedUnbilled,
  costCapRetries,
  resolveCostCap,
  selectionFlags,
  type BudgetedCall,
} from "./build-budget.js";
import {
  createAndWriteJobRecord,
  listJobRecords,
  refreshJobRecord,
  writeJobRecord,
  type JobRecord,
} from "./status-jobs.js";
import { contractQuality } from "./image-jobs.js";
import { executeSceneRepair, type SceneRepairResult } from "./scene-repair.js";
import { resolveTtsProvider, TtsKeyMissingError, type TtsProviderName } from "./tts-resolve.js";
import { resolveSceneBuildMode, type SceneBuildMode } from "./scene-build-mode.js";
import { writeImageFile } from "../../utils/image-file.js";
import { estimateImageCostUsd } from "./image-cost.js";
import { buildSpend } from "../../takes/query.js";
import { withTake, type TakeContext } from "../../takes/record.js";
import type { TakeSlot } from "../../takes/take.js";
import {
  resolveBuildVideoProvider,
  videoProviderConfigKey,
  type BuildVideoProvider,
} from "./build-video-providers.js";

export { resolveSceneBuildMode, type SceneBuildMode } from "./scene-build-mode.js";

export type BuildImageProvider = "openai" | "gemini" | "grok";

/**
 * Cap on concurrent per-beat primitive dispatch. ElevenLabs subscriptions
 * allow 5 concurrent requests; a 6+ beat build firing all narrations at once
 * hits 429 too_many_concurrent_requests and fails the assets stage. 4 leaves
 * headroom for other ElevenLabs traffic while keeping image/video dispatch
 * effectively parallel.
 */
const BEAT_PRIMITIVES_CONCURRENCY = 4;

// ── Public types ─────────────────────────────────────────────────────────

export type SceneBuildProgressEvent =
  | { type: "phase-start"; phase: "primitives" | "compose" | "render" }
  | { type: "character-cached"; name: string; path: string }
  | { type: "character-generated"; name: string; path: string; provider: string }
  | { type: "character-failed"; name: string; error: string }
  | { type: "narration-cached"; beatId: string; path: string }
  | { type: "narration-generated"; beatId: string; path: string; provider: string }
  | { type: "narration-failed"; beatId: string; error: string }
  | { type: "narration-skipped"; beatId: string; reason: string }
  | { type: "transcript-generated"; beatId: string; path: string; wordCount: number }
  | { type: "transcript-cached"; beatId: string; path: string }
  | { type: "transcript-skipped"; beatId: string; reason: string }
  | { type: "backdrop-cached"; beatId: string; path: string }
  | { type: "backdrop-generated"; beatId: string; path: string; provider: string }
  | { type: "backdrop-failed"; beatId: string; error: string }
  | { type: "backdrop-skipped"; beatId: string; reason: string }
  | { type: "keyframe-cached"; beatId: string; path: string }
  | { type: "keyframe-generated"; beatId: string; path: string; provider: string }
  | { type: "keyframe-failed"; beatId: string; error: string }
  | { type: "keyframe-skipped"; beatId: string; reason: string }
  | { type: "video-cached"; beatId: string; path: string }
  | { type: "video-generated"; beatId: string; path: string; provider: string }
  | { type: "video-pending"; beatId: string; jobId: string; provider: string }
  | { type: "video-failed"; beatId: string; error: string }
  | { type: "video-fallback"; beatId: string; from: string; to: string; reason: string }
  | { type: "video-skipped"; beatId: string; reason: string }
  | { type: "music-cached"; beatId: string; path: string }
  | { type: "music-generated"; beatId: string; path: string; provider: string }
  | { type: "music-pending"; beatId: string; jobId: string; provider: string }
  | { type: "music-failed"; beatId: string; error: string }
  | { type: "music-skipped"; beatId: string; reason: string }
  | { type: "render-start" }
  | { type: "render-done"; outputPath: string };

export type PrimitiveStatus =
  | "generated"
  | "cached"
  | "referenced"
  | "pending"
  | "skipped"
  | "failed"
  | "no-cue";

export interface BeatBuildOutcome {
  beatId: string;
  narrationStatus: PrimitiveStatus;
  narrationPath?: string;
  narrationError?: string;
  narrationDurationSec?: number;
  sceneDurationSec?: number;
  narrationText?: string;
  narrationVoice?: string;
  narrationProvider?: string;
  narrationCachePath?: string;
  narrationCacheKey?: string;
  narrationMetadataPath?: string;
  narrationFreshness?: AssetFreshness;
  narrationSourcePath?: string;
  backdropStatus: PrimitiveStatus;
  backdropPath?: string;
  backdropError?: string;
  backdropPrompt?: string;
  backdropProvider?: string;
  backdropCachePath?: string;
  backdropCacheKey?: string;
  backdropMetadataPath?: string;
  backdropFreshness?: AssetFreshness;
  backdropSourcePath?: string;
  videoStatus: PrimitiveStatus;
  videoPath?: string;
  videoJobId?: string;
  videoError?: string;
  videoPrompt?: string;
  videoProvider?: string;
  /** The build's check of the clip in the slot; see `clip-check.ts`. */
  videoCheck?: ClipCheck;
  videoCachePath?: string;
  videoCacheKey?: string;
  videoMetadataPath?: string;
  videoFreshness?: AssetFreshness;
  videoSourcePath?: string;
  /** Keyframe still status when the beat uses keyframe → image-to-video mode. */
  keyframeStatus?: PrimitiveStatus;
  keyframePath?: string;
  musicStatus: PrimitiveStatus;
  musicPath?: string;
  musicJobId?: string;
  musicError?: string;
  musicPrompt?: string;
  musicProvider?: string;
  musicCachePath?: string;
  musicCacheKey?: string;
  musicMetadataPath?: string;
  musicFreshness?: AssetFreshness;
  musicSourcePath?: string;
  musicDurationSec?: number;
}

export type { BuildVideoProvider } from "./build-video-providers.js";
export type BuildMusicProvider = "elevenlabs" | "replicate";

/**
 * Build mode dispatch (Phase H3 / Plan H).
 *
 * - `agent` — host agent (Claude Code, Cursor, Codex, Aider …) is the
 *   sole reasoner. The CLI runs primitives + render, but skips its own
 *   LLM compose call. If any `compositions/scene-<id>.html` is missing,
 *   `vibe scene build` returns a structured "needs author" plan from
 *   `getComposePrompts()` and exits successfully — the host agent is
 *   expected to fill the missing files and re-invoke. Otherwise lint +
 *   render proceed.
 * - `batch` — current internal-LLM path (PR #176, multi-provider). The
 *   CLI calls Claude / OpenAI / Gemini directly to produce HTML. Right
 *   choice for CI, headless automation, and "no agent host" contexts.
 * - `auto` (default) — pick `agent` when (a) `VIBE_BUILD_MODE=agent`
 *   forces it, OR (b) any agent host is detected via
 *   `detectedAgentHosts()`. Falls back to `batch`.
 */
export interface SceneBuildOptions {
  /** Project directory containing STORYBOARD.md, DESIGN.md, index.html. */
  projectDir: string;
  /**
   * Build mode dispatch. See {@link SceneBuildMode}. Default: `auto`.
   */
  mode?: SceneBuildMode;
  /**
   * Composer LLM provider. Defaults to whatever `resolveComposer()` picks
   * based on env keys (claude > gemini > openai). Pass an explicit value
   * to require that provider's key.
   */
  composer?: ComposerProvider | "template" | "footage";
  skipNarration?: boolean;
  skipBackdrop?: boolean;
  skipRender?: boolean;
  /** Override frontmatter providers.tts. Defaults to "auto". */
  ttsProvider?: TtsProviderName;
  /** Voice override (TTS-provider-specific id). */
  voice?: string;
  /** Override frontmatter providers.image. */
  imageProvider?: BuildImageProvider;
  /** Video provider for per-beat `video` cues. */
  videoProvider?: BuildVideoProvider;
  /** `draft` or `final`: the project's `build.video.<tier>` settings. */
  videoTier?: string;
  /** Video model for every beat (`--video-model`), under a beat's `videoModel:` cue. */
  videoModel?: string;
  /** Video resolution for every beat (`--resolution`), under a beat's `resolution:` cue. */
  videoResolution?: string;
  /**
   * How many clips run at once (`--video-concurrency`, else
   * `build.video.concurrency`, else 4). Clips submitted together can each
   * bill past their estimate before the cost cap sees it, so this is also
   * how far a build can overrun.
   */
  videoConcurrency?: number;
  /** Music provider for per-beat `music` cues. */
  musicProvider?: BuildMusicProvider;
  /** Skip AI video generation even when beats declare video cues. */
  skipVideo?: boolean;
  /** Skip keyframe-still generation even when beats declare keyframe cues. */
  skipKeyframe?: boolean;
  /** Skip music generation even when beats declare music cues. */
  skipMusic?: boolean;
  /**
   * Skip word-level transcription of generated narration. Default is to
   * transcribe whenever narration exists and an ElevenLabs or OpenAI key is
   * configured (Scribe first, as `--stt auto`),
   * writing `assets/transcript-<beat>.json` so the composer can sync caption /
   * kinetic-type reveals to speech. Pass true to opt out (no transcribe cost).
   */
  skipTranscript?: boolean;
  /**
   * Provider-specific image model for backdrops/keyframes/character sheets
   * (e.g. gemini `flash` | `pro`, openai `gpt-image-2.5-sunburst`). Provider default when
   * omitted; grok has a single model and ignores it.
   */
  imageModel?: string;
  /** OpenAI image quality — see `vibe generate image --quality`. */
  imageQuality?: "standard" | "hd";
  /** OpenAI image size. Default 1536x1024 for cinematic 16:9-ish framing. */
  imageSize?: ImageOptions["size"];
  /** Remake existing assets: `true` for all, or the kinds listed (see `build-force.ts`). */
  force?: BuildForce;
  /** Stage to run. `all` preserves the historical full build behavior. */
  stage?: BuildStage;
  /** Restrict asset/compose work to these beats: ids and first..last ranges, comma separated. */
  beatId?: string;
  /** Hard USD cap checked before provider spend. */
  maxCostUsd?: number;
  /** How long each video job is waited on before the build reports it pending. Default 15 minutes. */
  videoWaitMs?: number;
  /** Compose-scenes cache override (tests). */
  cacheDir?: string;
  /** Progress callback. */
  onProgress?: (e: SceneBuildProgressEvent) => void;
}

/**
 * Resulting state after dispatch. `phase` makes the agent contract
 * explicit:
 *   - `done` — render succeeded, MP4 at {@link outputPath}.
 *   - `compose-only` — `--skip-render` was set; compositions written.
 *   - `needs-author` — agent mode and one or more `compositions/*.html`
 *     missing. {@link composePrompts} carries the plan the host agent
 *     needs to author. Re-invoke `vibe scene build` after writing.
 *   - `failed` — primitives, compose, or render errored. {@link error}
 *     carries the message; {@link beats} reflects partial state.
 */
export type SceneBuildPhase =
  | "done"
  | "assets-only"
  | "transcript-only"
  | "pending-jobs"
  | "compose-only"
  | "sync-only"
  | "render-only"
  | "needs-author"
  | "failed";
export type BuildWorkflowStatus = "done" | "running" | "needs-author" | "failed" | "ready";
export type BuildCurrentStage = "assets" | "transcript" | "compose" | "sync" | "render" | "done";

export interface BuildBeatSummary {
  total: number;
  assetsReady: number;
  compositionsReady: number;
  needsAuthor: string[];
}

export interface StageReport {
  status: "pending" | "skipped" | "done" | "failed" | "needs-author" | "pending-jobs";
  costUsd: number;
  /** False when every figure in `costUsd` is a provider charge or metered usage. */
  costEstimated?: boolean;
  warnings: string[];
  retryWith: string[];
}

export type BuildSceneRepairStage = "compose" | "sync";

export interface BuildSceneRepairSummary {
  ran: boolean;
  stage: BuildSceneRepairStage | null;
  status: "skipped" | SceneRepairResult["status"];
  score: number | null;
  fixed: SceneRepairResult["fixed"];
  remainingIssues: SceneRepairResult["remainingIssues"];
  retryWith: string[];
}

export interface SceneBuildResult {
  success: boolean;
  /** Final phase reached — see {@link SceneBuildPhase}. */
  phase: SceneBuildPhase;
  /** Mode the dispatcher actually ran (after auto-resolve). */
  mode: "agent" | "batch";
  code?: string;
  error?: string;
  message?: string;
  suggestion?: string;
  recoverable?: boolean;
  validation?: BuildPlanResult["validation"];
  providerResolution?: BuildPlanResult["providerResolution"];
  beats: BeatBuildOutcome[];
  /** MP4 path when `skipRender` is false and render succeeded. */
  outputPath?: string;
  renderResult?: SceneRenderResult;
  /**
   * The footage composer's cut anatomy (offsets, extensions, clamps) — also
   * persisted as `assemble-report.json`. Present only when
   * `composer === "footage"` reached the render phase.
   */
  footageReport?: FootageAssembleReport;
  /**
   * Populated only in agent mode when {@link phase} === `"needs-author"`.
   * The host agent should consume this to write each beat's HTML, then
   * re-run `vibe scene build`.
   */
  composePrompts?: {
    skillReference: string | null;
    designReference: string;
    compositionReference: string | null;
    storyboardReference: string;
    compositionsDir: string;
    instructions: string[];
    beats: ComposePromptsBeat[];
    warnings: string[];
  };
  selectedStage?: BuildStage;
  status?: BuildWorkflowStatus;
  currentStage?: BuildCurrentStage;
  beatSummary?: BuildBeatSummary;
  estimatedCostUsd?: number;
  costUsd?: number;
  stageReports?: Record<"assets" | "transcript" | "compose" | "sync" | "render", StageReport>;
  sceneRepair?: BuildSceneRepairSummary;
  jobs?: JobRecord[];
  warnings?: string[];
  retryWith?: string[];
  reportPath?: string;
  /** Wall-clock total. */
  totalLatencyMs: number;
  /** What to do about what the build found (e.g. a clip that is mostly black). */
  nextActions?: ReviewAction[];
}

// ── Driver ───────────────────────────────────────────────────────────────

/** Read the persisted project kind from vibe.config.json (default `cinema`). */
function readProjectKindSync(projectDir: string): SceneKind {
  try {
    const raw = readFileSync(join(projectDir, "vibe.config.json"), "utf-8");
    const k = (JSON.parse(raw) as { kind?: unknown }).kind;
    return typeof k === "string" && isSceneKind(k) ? k : "cinema";
  } catch {
    return "cinema";
  }
}

export async function executeSceneBuild(opts: SceneBuildOptions): Promise<SceneBuildResult> {
  const startedAt = Date.now();
  const projectDir = resolve(opts.projectDir);
  const onProgress = opts.onProgress ?? (() => {});

  // Project kind drives the default composer and per-kind asset skips. Explicit
  // `--composer`/`--skip-*` flags always win over the kind defaults.
  const projectKind = readProjectKindSync(projectDir);
  const kindPolicy = kindAssetPolicy(projectKind);
  const composer = opts.composer ?? composerDefaultForKind(projectKind);
  // The footage composer never renders HTML, so backdrops (composition
  // backgrounds) would be paid images nothing ever shows. Explicit flag wins.
  const skipBackdrop =
    opts.skipBackdrop ?? (composer === "footage" ? true : (kindPolicy.skipBackdrop ?? false));
  const skipKeyframe = opts.skipKeyframe ?? kindPolicy.skipKeyframe ?? false;
  // Asset-stage video skip (don't generate i2v clips). Distinct from the
  // explicit `--skip-video` render-stop below: a `product`/`motion` kind has no
  // i2v but still RENDERS (backdrops / graphics), so only the explicit flag
  // stops the render.
  const skipVideoAssets = opts.skipVideo ?? kindPolicy.skipVideo ?? false;
  // The footage cut has no caption layer, so word timings default off there.
  const skipTranscript = opts.skipTranscript ?? composer === "footage";

  // The deterministic template/footage composers are batch (CLI-authored) paths
  // — they must not route to agent/needs-author even when an agent host is
  // detected.
  const mode =
    composer === "template" || composer === "footage" ? "batch" : resolveSceneBuildMode(opts);
  const selectedStage = opts.stage ?? (opts.skipRender ? "sync" : "all");
  // --skip-video produces keyframe stills (an image storyboard) for review, not
  // a final video. The composition would reference <video> clips that were never
  // generated, so capture can't run. Keep the full pipeline (assets → compose →
  // sync) so the keyframes ARE generated, and skip ONLY the render stage.
  const skipVideoStopsRender =
    (opts.skipVideo ?? false) && (selectedStage === "all" || selectedStage === "render");
  const effectiveSkipRender = (opts.skipRender ?? false) || skipVideoStopsRender;
  const stageReports = createEmptyStageReports();
  const warnings: string[] = [];
  const retryWith: string[] = [];
  if (skipVideoStopsRender) {
    warnings.push(
      "--skip-video: skipped render (no clips to capture). Review assets/keyframe-*.png, then build without --skip-video to animate them."
    );
  }
  let sceneRepair = skippedSceneRepairSummary();

  const storyboardPath = join(projectDir, "STORYBOARD.md");
  const buildPlan = await createBuildPlan({
    projectDir,
    stage: selectedStage,
    beat: opts.beatId,
    mode,
    skipNarration: opts.skipNarration,
    skipBackdrop,
    skipVideo: skipVideoAssets,
    skipKeyframe,
    skipMusic: opts.skipMusic,
    ttsProvider: opts.ttsProvider,
    voice: opts.voice,
    imageProvider: opts.imageProvider,
    imageQuality: opts.imageQuality,
    imageSize: opts.imageSize,
    imageModel: opts.imageModel,
    videoProvider: opts.videoProvider,
    videoTier: opts.videoTier,
    videoModel: opts.videoModel,
    videoResolution: opts.videoResolution,
    musicProvider: opts.musicProvider,
    skipTranscript,
    composer,
    force: opts.force,
  });
  warnings.push(...buildPlan.warnings);
  retryWith.push(...buildPlan.retryWith);
  const finishBuildResult = async (result: SceneBuildResult) => {
    const clips = clipFindings(result.beats ?? [], projectDir);
    const withResolution: SceneBuildResult = {
      providerResolution: buildPlan.providerResolution,
      ...result,
      ...(clips.actions.length > 0
        ? {
            warnings: unique([...(result.warnings ?? []), ...clips.warnings]),
            nextActions: [...(result.nextActions ?? []), ...clips.actions],
          }
        : {}),
    };
    // A --beat run must not shrink build-report.json to that one beat: the
    // report is the host loop's state, and the success path preserves the
    // other beats by reconstructing them from disk during sync. Failure
    // paths return before sync, so do the same reconstruction here - a
    // failed per-beat retry used to overwrite a four-beat report with a
    // single failed beat (hybrid-brew dogfood, 2026-07-26). The merge is
    // applied to the WRITTEN report only: the returned envelope keeps
    // describing what this run did, i.e. the one beat.
    let reportResult = withResolution;
    if (opts.beatId && result.beats?.length) {
      try {
        const parsedAll = parseStoryboard(await loadStoryboardMarkdown(projectDir));
        reportResult = {
          ...withResolution,
          beats: mergeBeatOutcomes(
            collectExistingBeatOutcomes(parsedAll.beats, projectDir),
            result.beats
          ),
          beatSummary: undefined, // recomputed from the merged beats
        };
      } catch {
        // Reconstruction is best-effort; a scoped report beats no report.
      }
    }
    return finalizeBuildResult(projectDir, startedAt, withResolution, reportResult);
  };

  // ffprobe powers every narration-duration probe. Without it the assets
  // and sync stages would "succeed" with storyboard durations and the final
  // video truncates audio at every clip boundary — fail loudly instead.
  if (shouldRunStage(selectedStage, "assets") || shouldRunStage(selectedStage, "sync")) {
    if (!ffmpegToolsAvailable()) {
      return finishBuildResult({
        success: false,
        phase: "failed",
        mode,
        selectedStage,
        code: "FFMPEG_MISSING",
        error:
          "ffprobe (part of FFmpeg) was not found on PATH. Narration-synced durations cannot be computed without it.",
        message: "ffprobe not found on PATH.",
        suggestion: "Install FFmpeg (macOS: `brew install ffmpeg`), then re-run the build.",
        recoverable: true,
        beats: [],
        stageReports,
        warnings,
        retryWith,
        status: "failed",
        currentStage: "assets",
        totalLatencyMs: Date.now() - startedAt,
      });
    }
  }

  if (!buildPlan.validation.ok) {
    let invalidBeats: Beat[] = [];
    if (existsSync(storyboardPath)) {
      invalidBeats = parseStoryboard(await loadStoryboardMarkdown(projectDir)).beats;
    }
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      code: "STORYBOARD_VALIDATION_FAILED",
      error: `${buildPlan.summary.validationErrors} storyboard validation error(s).`,
      message: `${buildPlan.summary.validationErrors} storyboard validation error(s).`,
      suggestion:
        "Run storyboard validate, then fix STORYBOARD.md or use storyboard revise --dry-run.",
      recoverable: true,
      validation: buildPlan.validation,
      beats: collectExistingBeatOutcomes(invalidBeats, projectDir),
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: 0,
      stageReports,
      warnings,
      retryWith,
      status: "failed",
      currentStage: "assets",
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  if (!existsSync(storyboardPath)) {
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      error: `STORYBOARD.md not found at ${storyboardPath}. Run \`vibe init <dir>\` to create a starter, or add STORYBOARD.md with per-beat cues.`,
      beats: [],
      stageReports,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }
  const storyboardMd = await loadStoryboardMarkdown(projectDir);
  const parsed = parseStoryboard(storyboardMd);
  if (parsed.beats.length === 0) {
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      error: `STORYBOARD.md at ${storyboardPath} has no \`## Beat …\` headings.`,
      beats: [],
      stageReports,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }
  const selection = selectBeats(parsed.beats, opts.beatId);
  if (selection.error) {
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      error: selection.error,
      beats: [],
      stageReports,
      warnings,
      retryWith: [...retryWith, `vibe storyboard list ${projectDir} --json`],
      totalLatencyMs: Date.now() - startedAt,
    });
  }
  const activeBeats = selection.beats;
  // What this run was asked to make, carried into any retry it suggests.
  const buildSelection = {
    beat: opts.beatId,
    tier: opts.videoTier,
    videoModel: opts.videoModel,
    resolution: opts.videoResolution,
    videoProvider: opts.videoProvider,
    composer: opts.composer,
  };
  // The cost cap: `--max-cost`, else the project's `build.maxCostUsd`.
  const costCap = resolveCostCap(opts.maxCostUsd, buildPlan.config.config.build.maxCostUsd);
  if (costCap && buildPlan.estimatedCostUsd > costCap.usd) {
    retryWith.push(
      ...costCapRetries({
        command: "build",
        projectDir,
        stage: selectedStage,
        selection: buildSelection,
        estimateUsd: buildPlan.estimatedCostUsd,
        makesBackdrops: buildPlan.beats.some((beat) => beat.assets.backdrop?.willGenerate === true),
      })
    );
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      code: "COST_CAP_EXCEEDED",
      error: `Estimated cost $${buildPlan.estimatedCostUsd.toFixed(2)} exceeds ${costCap.source} $${costCap.usd.toFixed(2)}.`,
      beats: [],
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: 0,
      stageReports,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  // Resolve providers — CLI flags > frontmatter > defaults.
  const frontmatterProviders = parsed.frontmatter?.providers as Record<string, unknown> | undefined;
  const ttsProvider =
    opts.ttsProvider ??
    (stringOrUndefined(frontmatterProviders?.tts) as TtsProviderName | undefined) ??
    buildPlan.config.config.providers.narration ??
    "auto";
  const imageProvider = (opts.imageProvider ??
    stringOrUndefined(frontmatterProviders?.image) ??
    buildPlan.config.config.providers.image ??
    "openai") as BuildImageProvider;
  // The plan already refused an unset tier; here it only supplies settings.
  const videoTier = resolveVideoTier(opts.videoTier, buildPlan.config.config.build.video);
  const videoConcurrency = opts.videoConcurrency ?? buildPlan.config.config.build.video?.concurrency ?? 4;
  if (!Number.isInteger(videoConcurrency) || videoConcurrency < 1) {
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      code: "USAGE_ERROR",
      error: `Invalid video concurrency ${String(videoConcurrency)}: use a whole number of 1 or more.`,
      beats: [],
      stageReports,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }
  const videoProvider = resolveBuildVideoProvider(
    opts.videoProvider ??
      videoTier.settings?.provider ??
      stringOrUndefined(frontmatterProviders?.video) ??
      buildPlan.config.config.providers.video
  );
  const musicProvider = resolveBuildMusicProvider(
    opts.musicProvider ??
      stringOrUndefined(frontmatterProviders?.music) ??
      buildPlan.config.config.providers.music
  );
  const voice = opts.voice ?? parsed.frontmatter?.voice;

  let beatOutcomes: BeatBuildOutcome[] = collectExistingBeatOutcomes(parsed.beats, projectDir);
  let pendingJobs: JobRecord[] = [];
  const budget = new BuildBudget(costCap?.usd);
  // Stills and clips follow the project: flags first, then vibe.config.json,
  // then what the project's aspect implies.
  const projectSettings = buildPlan.config.config;
  const imageSize = opts.imageSize ?? projectSettings.build.imageSize ?? defaultImageSize(projectSettings.aspect);
  const imageQuality = opts.imageQuality ?? projectSettings.build.imageQuality ?? "hd";
  const videoRatio = videoAspectRatio(projectSettings.aspect);
  if (shouldRunStage(selectedStage, "assets")) {
    onProgress({ type: "phase-start", phase: "primitives" });
    const assetsStartedAt = new Date();
    const planned = new Map<string, number>();
    for (const beat of buildPlan.beats) {
      for (const asset of Object.values(beat.assets)) {
        if (asset) planned.set(`${beat.id}:${asset.kind}`, asset.estimatedCostUsd);
      }
    }
    const estimateUsd = (beatId: string, kind: string) => planned.get(`${beatId}:${kind}`) ?? 0;

    // Generate the character sheets referenced by any beat once, up front, so
    // both reference-to-video (dispatchVideo) and keyframe edits
    // (dispatchKeyframe) can use them. Needed whenever video OR keyframe runs —
    // only skip when both are skipped.
    const characterPaths = new Map<string, string>();
    if (!(skipVideoAssets && skipKeyframe)) {
      const referenced = new Set<string>();
      for (const beat of activeBeats) {
        for (const name of beatCharacterNames(beat.cues)) referenced.add(name);
      }
      if (referenced.size > 0) {
        const charResult = await buildCharacters(
          resolveCharacters(parsed.frontmatter).filter((c) => referenced.has(c.name)),
          {
            projectDir,
            imageProvider,
            imageSize,
            imageQuality,
            imageModel: opts.imageModel,
            force: opts.force ?? false,
            budget,
            onProgress,
          }
        );
        for (const [name, path] of charResult.paths) characterPaths.set(name, path);
        warnings.push(...charResult.failures);
      }
    }

    const primitiveResults = await buildAllBeatPrimitives(
      activeBeats,
      (beat) => ({
          projectDir,
          ttsProvider,
          voice: beat.cues?.voice ? String(beat.cues.voice) : voice,
          imageProvider,
          videoProvider,
          musicProvider,
          imageQuality,
          imageSize,
          videoRatio,
          videoTier: videoTier.settings,
          videoFlags: { model: opts.videoModel, resolution: opts.videoResolution },
          imageModel: opts.imageModel,
          skipNarration: opts.skipNarration ?? false,
          skipBackdrop,
          skipVideo: skipVideoAssets,
          skipKeyframe,
          skipMusic: opts.skipMusic ?? false,
          force: opts.force ?? false,
          videoWaitMs: opts.videoWaitMs,
          budget,
          estimateUsd,
          onProgress,
          characterPaths,
        }),
      videoConcurrency
    );
    beatOutcomes = primitiveResults.map((result) => result.outcome);
    pendingJobs = primitiveResults.flatMap((result) => result.jobs);
    const assetFailed = beatOutcomes.some(
      (beat) =>
        beat.narrationStatus === "failed" ||
        beat.backdropStatus === "failed" ||
        beat.videoStatus === "failed" ||
        beat.musicStatus === "failed"
    );
    stageReports.assets.status = assetFailed
      ? "failed"
      : pendingJobs.length > 0
        ? "pending-jobs"
        : "done";
    // What this run's generations cost is what their takes recorded: the
    // provider's charge where it reported one, else the take's estimate.
    const spent = await buildSpend(projectDir, assetsStartedAt);
    // With takes off, the budget's own measure: billed where metered, else the estimate.
    stageReports.assets.costUsd = spent?.usd ?? Number(budget.committedUsd.toFixed(4));
    stageReports.assets.costEstimated = spent ? spent.estimated : true;
    stageReports.assets.retryWith = pendingJobs.map(
      (job) => `vibe status job ${job.id} --project ${projectDir} --json`
    );
  } else {
    stageReports.assets.status = "skipped";
  }

  if (stageReports.assets.status === "pending-jobs") {
    const statusRetry = [
      ...retryWith,
      `vibe status project ${projectDir} --refresh --json`,
      ...pendingJobs.map((job) => `vibe status job ${job.id} --project ${projectDir} --json`),
      `vibe build ${projectDir} --stage assets --json`,
    ];
    return finishBuildResult({
      success: true,
      phase: "pending-jobs",
      mode,
      selectedStage,
      beats: beatOutcomes,
      jobs: pendingJobs,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd,
      stageReports,
      warnings,
      retryWith: statusRetry,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  const refused = describeRefusals(budget);
  if (refused && costCap) {
    // Calls the cap stopped are not provider failures: say so, and how to go on.
    stageReports.assets.status = "failed";
    const needed = Number((costCap.usd + budget.refusals.reduce((sum, r) => sum + r.estimateUsd, 0)).toFixed(2));
    const raise = `vibe build ${projectDir} --stage ${selectedStage}${selectionFlags(buildSelection)} --max-cost ${needed} --json`;
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      code: "COST_CAP_EXCEEDED",
      error: refused,
      message: refused,
      suggestion: `Raise ${costCap.source}, or build fewer beats with --beat.`,
      recoverable: true,
      beats: beatOutcomes,
      jobs: pendingJobs,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd,
      stageReports,
      warnings,
      retryWith: unique([...retryWith, raise]),
      status: "failed",
      currentStage: "assets",
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  if (stageReports.assets.status === "failed") {
    const failure = summarizeAssetFailure(beatOutcomes, projectDir);
    stageReports.assets.retryWith = unique([
      ...stageReports.assets.retryWith,
      ...failure.retryWith,
    ]);
    return finishBuildResult({
      success: false,
      phase: "failed",
      mode,
      selectedStage,
      code: failure.code,
      error: failure.message,
      message: failure.message,
      suggestion: failure.suggestion,
      recoverable: true,
      beats: beatOutcomes,
      jobs: pendingJobs,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd,
      stageReports,
      warnings,
      retryWith: unique([...retryWith, ...failure.retryWith]),
      status: "failed",
      currentStage: "assets",
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  if (selectedStage === "assets") {
    return finishBuildResult({
      success: true,
      phase: "assets-only",
      mode,
      selectedStage,
      beats: beatOutcomes,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd,
      stageReports,
      jobs: pendingJobs,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  // ── Phase 1.5: transcript ─────────────────────────────────────────────
  // Word-level narration timings feed caption / kinetic-type sync in compose.
  // Best-effort: a missing key or no words leaves a beat without timings but
  // never fails the build. Narration paths/freshness come from `beatOutcomes`
  // (fresh asset run OR `collectExistingBeatOutcomes` on disk), so this works
  // standalone via `--stage transcript`.
  if (shouldRunStage(selectedStage, "transcript") && !skipTranscript) {
    const { statuses } = await runTranscriptStage(activeBeats, beatOutcomes, {
      projectDir,
      // A transcript follows its narration: remade when the narration is.
      force: forces(opts.force, "narration"),
      onProgress,
    });
    const produced = statuses.some((s) => s === "generated" || s === "cached");
    stageReports.transcript.status = produced ? "done" : "skipped";
  } else {
    stageReports.transcript.status = "skipped";
  }

  if (selectedStage === "transcript") {
    return finishBuildResult({
      success: true,
      phase: "transcript-only",
      mode,
      selectedStage,
      beats: beatOutcomes,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd + stageReports.transcript.costUsd,
      stageReports,
      jobs: pendingJobs,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  // ── Phase 2: compose ──────────────────────────────────────────────────
  // Mode dispatch: agent mode hands authorship to the host agent. We
  // check whether each beat's compositions/scene-<id>.html exists and,
  // if any are missing, return a `needs-author` plan from
  // `getComposePrompts()`. The host agent fills in the files and
  // re-invokes `vibe scene build`; this branch then sees all files
  // present and skips straight to lint+render.
  if (shouldRunStage(selectedStage, "compose")) {
    if (mode === "agent") {
      const compositionsDir = join(projectDir, "compositions");
      const missingBeats = activeBeats.filter(
        (b) => !existsSync(join(compositionsDir, `scene-${b.id}.html`))
      );
      if (missingBeats.length > 0) {
        const plan = await getComposePrompts({ projectDir, beatId: opts.beatId });
        stageReports.compose.status = "needs-author";
        return finishBuildResult({
          success: true,
          phase: "needs-author",
          mode,
          selectedStage,
          beats: beatOutcomes,
          composePrompts: plan.success
            ? {
                skillReference: plan.skillReference,
                designReference: plan.designReference,
                compositionReference: plan.compositionReference,
                storyboardReference: plan.storyboardReference,
                compositionsDir: plan.compositionsDir,
                instructions: plan.instructions,
                beats: plan.beats,
                warnings: plan.warnings,
              }
            : undefined,
          estimatedCostUsd: buildPlan.estimatedCostUsd,
          costUsd: stageReports.assets.costUsd,
          stageReports,
          warnings,
          retryWith: [
            ...retryWith,
            `vibe scene compose-prompts ${projectDir}${opts.beatId ? ` --beat ${opts.beatId}` : ""} --json`,
          ],
          totalLatencyMs: Date.now() - startedAt,
        });
      }
      // All compositions present — fall through to render (no compose call).
      onProgress({ type: "phase-start", phase: "compose" });
      stageReports.compose.status = "done";
    } else if (composer === "footage") {
      // Footage composer: no HTML is authored at all — the cut is assembled
      // straight from the generated clips in the render phase.
      stageReports.compose.status = "skipped";
    } else if (composer === "template") {
      // Deterministic AI-video composer: concat clips → one bg video +
      // transparent lower-third overlays. No LLM, no multi-video render race.
      onProgress({ type: "phase-start", phase: "compose" });
      try {
        await composeAiVideo({ projectDir });
        stageReports.compose.status = "done";
      } catch (err) {
        stageReports.compose.status = "failed";
        const reason = err instanceof Error ? err.message : String(err);
        return finishBuildResult({
          success: false,
          phase: "failed",
          mode,
          selectedStage,
          code: "COMPOSE_FAILED",
          error: `template compose failed: ${reason}`,
          message: `template compose failed: ${reason}`,
          suggestion: "Ensure every beat has a generated clip (run --stage assets) and ffmpeg is installed.",
          recoverable: true,
          beats: beatOutcomes,
          estimatedCostUsd: buildPlan.estimatedCostUsd,
          costUsd: stageReports.assets.costUsd,
          stageReports,
          warnings,
          retryWith: unique([
            ...retryWith,
            `vibe build ${projectDir} --stage assets --json`,
          ]),
          status: "failed",
          currentStage: "compose",
          totalLatencyMs: Date.now() - startedAt,
        });
      }
    }
  } else {
    stageReports.compose.status = "skipped";
  }

  if (stageReports.compose.status === "done") {
    // A beat with a generated clip whose composition never references it would
    // silently drop the clip from the render. Warn (don't mutate the
    // LLM-authored HTML) and offer a targeted recompose. The deterministic
    // template composer intentionally references one concatenated bg video
    // (not per-beat clips), so this check does not apply there.
    for (const beat of composer === "template" ? [] : activeBeats) {
      const videoRel = `assets/video-${beat.id}.mp4`;
      const compositionAbs = join(projectDir, "compositions", `scene-${beat.id}.html`);
      if (!existsSync(join(projectDir, videoRel)) || !existsSync(compositionAbs)) continue;
      const html = readFileSync(compositionAbs, "utf-8");
      if (!html.includes(videoRel)) {
        warnings.push(
          `Beat "${beat.id}" has a generated clip (${videoRel}) but its composition does not reference it, so the clip will not appear. Recompose the beat.`
        );
        retryWith.push(`vibe build ${projectDir} --beat ${beat.id} --stage compose --force --json`);
      }
    }
    const repair = await runBuildSceneRepair(projectDir, "compose", false);
    sceneRepair = mergeSceneRepairSummaries(sceneRepair, repair);
    applySceneRepairToStage(stageReports.compose, repair);
    warnings.push(...sceneRepairWarnings(repair));
    retryWith.push(...repair.retryWith);
    if (repair.status === "fail") {
      stageReports.compose.status = "failed";
      return finishBuildResult({
        success: false,
        phase: "failed",
        mode,
        selectedStage,
        code: "SCENE_REPAIR_FAILED",
        error: "Scene repair failed after compose stage.",
        message: "Scene repair failed after compose stage.",
        suggestion:
          "Run `vibe scene repair <project> --json`, then edit remaining scene HTML findings.",
        recoverable: true,
        beats: beatOutcomes,
        estimatedCostUsd: buildPlan.estimatedCostUsd,
        costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
        stageReports,
        sceneRepair,
        warnings,
        retryWith,
        status: "failed",
        currentStage: "compose",
        totalLatencyMs: Date.now() - startedAt,
      });
    }
  }

  if (selectedStage === "compose") {
    return finishBuildResult({
      success: true,
      phase: "compose-only",
      mode,
      selectedStage,
      beats: beatOutcomes,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
      stageReports,
      sceneRepair,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  // ── Phase 2.5: ensure render scaffold + wire scene compositions ──────
  // Both batch and agent modes need this — agents that just authored
  // composition HTML still need them referenced from the root index for
  // the producer to find them.
  if (composer !== "footage" && shouldRunStage(selectedStage, "sync")) {
    if (!existsSync(join(projectDir, "index.html"))) {
      await scaffoldSceneProject({
        dir: projectDir,
        name: projectDir.split(/[\\/]/).filter(Boolean).pop(),
        profile: "full",
      });
    }
    const allOutcomes = mergeBeatOutcomes(
      collectExistingBeatOutcomes(parsed.beats, projectDir),
      beatOutcomes
    );
    await syncRootComposition({
      projectDir,
      beats: rootSyncBeatsFromOutcomes(parsed.beats, allOutcomes),
    });
    stageReports.sync.status = "done";
    beatOutcomes = mergeBeatOutcomes(allOutcomes, beatOutcomes);
  } else {
    stageReports.sync.status = "skipped";
  }

  if (stageReports.sync.status === "done") {
    const repair = await runBuildSceneRepair(projectDir, "sync", true);
    sceneRepair = mergeSceneRepairSummaries(sceneRepair, repair);
    applySceneRepairToStage(stageReports.sync, repair);
    warnings.push(...sceneRepairWarnings(repair));
    retryWith.push(...repair.retryWith);
    if (repair.status === "fail") {
      stageReports.sync.status = "failed";
      return finishBuildResult({
        success: false,
        phase: "failed",
        mode,
        selectedStage,
        code: "SCENE_REPAIR_FAILED",
        error: "Scene repair failed after sync stage.",
        message: "Scene repair failed after sync stage.",
        suggestion:
          "Run `vibe scene repair <project> --json`, then edit remaining scene HTML findings.",
        recoverable: true,
        beats: beatOutcomes,
        estimatedCostUsd: buildPlan.estimatedCostUsd,
        costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
        stageReports,
        sceneRepair,
        warnings,
        retryWith,
        status: "failed",
        currentStage: "sync",
        totalLatencyMs: Date.now() - startedAt,
      });
    }
  }

  if (selectedStage === "sync" || effectiveSkipRender) {
    return finishBuildResult({
      success: true,
      phase: "sync-only",
      mode,
      selectedStage,
      beats: beatOutcomes,
      estimatedCostUsd: buildPlan.estimatedCostUsd,
      costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
      stageReports,
      sceneRepair,
      warnings,
      retryWith,
      totalLatencyMs: Date.now() - startedAt,
    });
  }

  // ── Phase 3: render (optional) ────────────────────────────────────────
  let outputPath: string | undefined;
  let renderResult: SceneRenderResult | undefined;
  let footageReport: FootageAssembleReport | undefined;
  if (composer === "footage" && shouldRunStage(selectedStage, "render")) {
    // Footage composer: the render IS the one-pass FFmpeg assembly — no HTML,
    // no browser capture. assemble-report.json carries the cut's anatomy.
    // The finish pass (vignette + grain) is on by default here: this composer
    // encodes the cinematic playbook; run `vibe assemble --footage` directly
    // for an unfinished cut.
    onProgress({ type: "phase-start", phase: "render" });
    onProgress({ type: "render-start" });
    const assembled = await executeFootageAssemble({ projectDir, finish: true });
    if (!assembled.success) {
      stageReports.render.status = "failed";
      const renderRetryWith = unique([
        ...retryWith,
        `vibe build ${projectDir} --stage assets --json`,
        `vibe assemble ${projectDir} --footage --dry-run --json`,
      ]);
      stageReports.render.retryWith = unique([
        ...stageReports.render.retryWith,
        ...renderRetryWith,
      ]);
      return finishBuildResult({
        success: false,
        phase: "failed",
        mode,
        selectedStage,
        code: "FOOTAGE_ASSEMBLE_FAILED",
        error: `footage assemble failed: ${assembled.error ?? "unknown"}`,
        message: `footage assemble failed: ${assembled.error ?? "unknown"}`,
        suggestion:
          assembled.suggestion ??
          "Ensure every beat has a generated clip (run --stage assets), then retry.",
        recoverable: true,
        beats: beatOutcomes,
        estimatedCostUsd: buildPlan.estimatedCostUsd,
        costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
        stageReports,
        sceneRepair,
        warnings,
        retryWith: renderRetryWith,
        status: "failed",
        currentStage: "render",
        totalLatencyMs: Date.now() - startedAt,
      });
    }
    outputPath = assembled.outputPath;
    footageReport = assembled.report;
    warnings.push(...(assembled.report?.warnings ?? []));
    onProgress({ type: "render-done", outputPath });
    stageReports.render.status = "done";
  } else if (shouldRunStage(selectedStage, "render")) {
    onProgress({ type: "phase-start", phase: "render" });
    onProgress({ type: "render-start" });
    renderResult = await executeSceneRender({ projectDir });
    if (!renderResult.success) {
      stageReports.render.status = "failed";
      const renderRetryWith = unique([
        ...retryWith,
        ...(renderResult.retryWith ?? []),
        `vibe inspect project ${projectDir} --json`,
        `vibe build ${projectDir} --stage sync --json`,
        `vibe build ${projectDir} --stage render --json`,
        `vibe render ${projectDir} --json`,
      ]);
      stageReports.render.retryWith = unique([
        ...stageReports.render.retryWith,
        ...renderRetryWith,
      ]);
      return finishBuildResult({
        success: false,
        phase: "failed",
        mode,
        selectedStage,
        code: renderResult.code ?? "RENDER_FAILED",
        error: `render failed: ${renderResult.error ?? "unknown"}`,
        message: `render failed: ${renderResult.error ?? "unknown"}`,
        suggestion: "Inspect project readiness, rerun sync if needed, then retry render.",
        recoverable: true,
        beats: beatOutcomes,
        renderResult,
        estimatedCostUsd: buildPlan.estimatedCostUsd,
        costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
        stageReports,
        sceneRepair,
        warnings,
        retryWith: renderRetryWith,
        status: "failed",
        currentStage: "render",
        totalLatencyMs: Date.now() - startedAt,
      });
    }
    outputPath = renderResult.outputPath;
    if (outputPath) onProgress({ type: "render-done", outputPath });
    stageReports.render.status = "done";
  } else {
    stageReports.render.status = "skipped";
  }

  return finishBuildResult({
    success: true,
    phase: selectedStage === "render" ? "render-only" : "done",
    mode,
    selectedStage,
    beats: beatOutcomes,
    outputPath,
    renderResult,
    footageReport,
    estimatedCostUsd: buildPlan.estimatedCostUsd,
    costUsd: stageReports.assets.costUsd + stageReports.compose.costUsd,
    stageReports,
    sceneRepair,
    warnings,
    retryWith,
    totalLatencyMs: Date.now() - startedAt,
  });
}

// ── Per-beat primitive dispatch ──────────────────────────────────────────

interface BeatDispatchContext {
  projectDir: string;
  ttsProvider: TtsProviderName;
  voice?: string;
  imageProvider: BuildImageProvider;
  videoProvider: BuildVideoProvider;
  musicProvider: BuildMusicProvider;
  imageQuality: "standard" | "hd";
  imageSize: ImageOptions["size"];
  imageModel?: string;
  skipNarration: boolean;
  skipBackdrop: boolean;
  skipVideo: boolean;
  skipKeyframe: boolean;
  skipMusic: boolean;
  force: BuildForce;
  /** The clip ratio the project's aspect calls for. */
  videoRatio: VideoAspectRatio;
  /** The video tier's settings, when the build runs at one. */
  videoTier?: VideoTierSettings;
  /** `--video-model` / `--resolution`. */
  videoFlags: { model?: string; resolution?: string };
  videoWaitMs?: number;
  /** The build's spend ceiling; every paid call reserves its estimate here. */
  budget: BuildBudget;
  /** The plan's estimate for one beat asset, in USD. */
  estimateUsd: (beatId: string, kind: "narration" | "video" | "music") => number;
  onProgress: (e: SceneBuildProgressEvent) => void;
  /** name → relative path of generated/supplied character reference images. */
  characterPaths?: Map<string, string>;
}

interface BeatPrimitiveResult {
  outcome: BeatBuildOutcome;
  jobs: JobRecord[];
}

/** A beat's assets other than its clip. */
interface BeatStills {
  keyframe: PrimitiveOutcome;
  narration: PrimitiveOutcome;
  backdrop: PrimitiveOutcome;
  music: PrimitiveOutcome;
}

/**
 * A beat's assets other than its clip. The keyframe comes first, as a
 * first-class asset: the clip animates it (image-to-video), and
 * `--skip-video` lets the keyframe storyboard be reviewed before any paid
 * video. `onKeyframe` hands it to the video pool as soon as it exists.
 */
async function buildBeatStills(
  beat: Beat,
  ctx: BeatDispatchContext,
  onKeyframe: (keyframe: PrimitiveOutcome) => void
): Promise<BeatStills> {
  const keyframe = ctx.skipKeyframe
    ? await skipped("keyframe", beat.id, "--skip-keyframe", ctx)
    : await dispatchKeyframe(beat, ctx);
  onKeyframe(keyframe);
  const [narration, backdrop, music] = await Promise.all([
    ctx.skipNarration
      ? skipped("narration", beat.id, "--skip-narration", ctx)
      : dispatchNarration(beat, ctx),
    ctx.skipBackdrop
      ? skipped("backdrop", beat.id, "--skip-backdrop", ctx)
      : dispatchBackdrop(beat, ctx),
    ctx.skipMusic ? skipped("music", beat.id, "--skip-music", ctx) : dispatchMusic(beat, ctx),
  ]);
  return { keyframe, narration, backdrop, music };
}

/**
 * Every beat's assets: stills `BEAT_PRIMITIVES_CONCURRENCY` beats at a time
 * (an ElevenLabs account takes five concurrent requests), and clips in their
 * own pool, `videoConcurrency` wide. A clip waits only for its own beat's
 * keyframe, so a long film's clips start while later beats' narration and
 * images are still being made.
 */
async function buildAllBeatPrimitives(
  beats: Beat[],
  ctxFor: (beat: Beat) => BeatDispatchContext,
  videoConcurrency: number
): Promise<BeatPrimitiveResult[]> {
  const keyframes = new Map(beats.map((beat) => [beat.id, deferred<PrimitiveOutcome>()]));
  const stillsRun = mapWithConcurrency(beats, BEAT_PRIMITIVES_CONCURRENCY, (beat) =>
    buildBeatStills(beat, ctxFor(beat), (keyframe) => keyframes.get(beat.id)!.resolve(keyframe))
  ).finally(() => {
    // A stills run that stopped early must not leave clips waiting forever.
    for (const pending of keyframes.values()) pending.reject(new Error("The beat's assets did not finish."));
  });
  const videosRun = mapWithConcurrency(beats, videoConcurrency, async (beat) => {
    const ctx = ctxFor(beat);
    const keyframe = await keyframes.get(beat.id)!.promise;
    if (ctx.skipVideo) return skipped("video", beat.id, "--skip-video", ctx);
    return checkedVideo(beat, ctx, await dispatchVideo(beat, ctx, keyframe));
  });
  const [stills, videos] = await Promise.all([stillsRun, videosRun]);
  return Promise.all(beats.map((beat, i) => beatPrimitiveResult(beat, ctxFor(beat), stills[i], videos[i])));
}

/**
 * The clip in a beat's slot, with the build's check of it: the one recorded
 * for this file, else a new check (a clip just made, collected from a job,
 * or promoted), which is recorded for the next build.
 */
async function checkedVideo(beat: Beat, ctx: BeatDispatchContext, video: PrimitiveOutcome): Promise<PrimitiveOutcome> {
  if ((video.status !== "generated" && video.status !== "cached") || !video.path) return video;
  const abs = join(ctx.projectDir, video.path);
  if (!existsSync(abs)) return video;
  const metadata = readAssetMetadata(ctx.projectDir, "video", beat.id);
  if (metadata?.check) return { ...video, check: metadata.check };
  const check = await checkClip(abs, { expectedDurationSec: normalizeVideoDuration(beat.duration) });
  await recordAssetCheck(ctx.projectDir, "video", beat.id, check);
  return { ...video, check };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let settled = false;
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => {
      if (!settled) res(value);
      settled = true;
    };
    reject = (error) => {
      if (!settled) rej(error);
      settled = true;
    };
  });
  // Rejection after every consumer is gone is expected; do not report it as unhandled.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

async function beatPrimitiveResult(
  beat: Beat,
  ctx: BeatDispatchContext,
  stills: BeatStills,
  video: PrimitiveOutcome
): Promise<BeatPrimitiveResult> {
  const { keyframe, narration, backdrop, music } = stills;
  // Word-level transcript runs as its own stage (`--stage transcript`) after
  // the asset fan-out — see `runTranscriptStage` in `executeSceneBuild`.
  return {
    outcome: {
      beatId: beat.id,
      narrationStatus: narration.status,
      narrationPath: narration.path,
      narrationError: narration.error,
      narrationDurationSec: narration.durationSec,
      sceneDurationSec: narration.path
        ? await resolveSyncedBeatDuration({
            beatDuration: beat.duration,
            narrationPath: narration.path,
            projectDir: ctx.projectDir,
          })
        : beat.duration,
      narrationText: stringOrUndefined(beat.cues?.narration),
      narrationVoice: stringOrUndefined(beat.cues?.voice) ?? ctx.voice,
      narrationProvider: narration.provider,
      narrationCachePath: narration.cachePath,
      narrationCacheKey: narration.cacheKey,
      narrationMetadataPath: narration.metadataPath,
      narrationFreshness: narration.freshness,
      narrationSourcePath: narration.sourcePath,
      backdropStatus: backdrop.status,
      backdropPath: backdrop.path,
      backdropError: backdrop.error,
      backdropPrompt: stringOrUndefined(beat.cues?.backdrop),
      backdropProvider: backdrop.provider,
      backdropCachePath: backdrop.cachePath,
      backdropCacheKey: backdrop.cacheKey,
      backdropMetadataPath: backdrop.metadataPath,
      backdropFreshness: backdrop.freshness,
      backdropSourcePath: backdrop.sourcePath,
      videoStatus: video.status,
      videoPath: video.path,
      videoJobId: video.job?.id,
      videoError: video.error,
      videoPrompt: stringOrUndefined(beat.cues?.video),
      videoProvider: video.provider,
      videoCachePath: video.cachePath,
      videoCacheKey: video.cacheKey,
      videoMetadataPath: video.metadataPath,
      videoFreshness: video.freshness,
      videoSourcePath: video.sourcePath,
      ...(video.check ? { videoCheck: video.check } : {}),
      keyframeStatus: keyframe.status,
      keyframePath: keyframe.path,
      musicStatus: music.status,
      musicPath: music.path,
      musicJobId: music.job?.id,
      musicError: music.error,
      musicPrompt: stringOrUndefined(beat.cues?.music),
      musicProvider: music.provider,
      musicCachePath: music.cachePath,
      musicCacheKey: music.cacheKey,
      musicMetadataPath: music.metadataPath,
      musicFreshness: music.freshness,
      musicSourcePath: music.sourcePath,
      musicDurationSec: music.durationSec,
    },
    jobs: [video.job, music.job].filter((job): job is JobRecord => Boolean(job)),
  };
}

interface PrimitiveOutcome {
  status: PrimitiveStatus;
  path?: string;
  error?: string;
  durationSec?: number;
  job?: JobRecord;
  provider?: string;
  cachePath?: string;
  cacheKey?: string;
  metadataPath?: string;
  freshness?: AssetFreshness;
  sourcePath?: string;
  /** The build's check of the clip in the slot. */
  check?: ClipCheck;
}

/**
 * A slot `vibe take promote` filled: kept as is while the beat's cue is the
 * one it was promoted under, unless `--force`. Undefined when the slot is
 * not promoted, or its cue has since been edited, so the build regenerates.
 */
async function promotedPrimitiveOutcome(
  kind: TakeSlot,
  beat: Beat,
  ctx: BeatDispatchContext
): Promise<PrimitiveOutcome | undefined> {
  if (forces(ctx.force, kind)) return undefined;
  const metadata = readAssetMetadata(ctx.projectDir, kind, beat.id);
  if (!metadata || !isPromotedSlot(metadata, slotCue(beat.cues, kind))) return undefined;
  const path = metadata.canonicalPath;
  const abs = join(ctx.projectDir, path);
  if (!existsSync(abs)) return undefined;
  ctx.onProgress({ type: `${kind}-cached`, beatId: beat.id, path });
  return {
    status: "cached",
    path,
    provider: metadata.provider,
    cacheKey: metadata.cacheKey,
    metadataPath: assetMetadataPath(kind, beat.id),
    freshness: "fresh",
    ...(kind === "narration" || kind === "music" ? { durationSec: await safeAudioDuration(abs) } : {}),
  };
}

async function referencePrimitiveOutcome(
  kind: BuildAssetKind,
  beat: Beat,
  ctx: BeatDispatchContext,
  reference: AssetReferenceCandidate
): Promise<PrimitiveOutcome> {
  const sourcePath = reference.relPath ?? reference.raw;
  if (!isReadyAssetReference(reference)) {
    const error = reference.error ?? `Invalid ${kind} asset reference "${reference.raw}".`;
    emitPrimitiveFailed(kind, beat.id, error, ctx);
    return { status: "failed", error, provider: "local", sourcePath };
  }

  return {
    status: "referenced",
    path: reference.relPath,
    sourcePath,
    provider: "local",
    freshness: "referenced",
    durationSec:
      kind === "narration" || kind === "music"
        ? await safeAudioDuration(reference.absPath)
        : undefined,
  };
}

/**
 * `kind` is narrowed to the asset kinds that are also cue keys. The wider
 * `BuildAssetKind` includes `"character"`, which is not a cue - the cue is
 * `characters` (plural) - so `cue[kind]` would have been a permanent miss for
 * that member. Nothing called it that way, but the old index signature on
 * `BeatCues` let the mistake typecheck.
 */
function assetReferenceForBeat(
  projectDir: string,
  kind: Extract<BuildAssetKind, StoryboardCueKey>,
  beat: Beat
): AssetReferenceCandidate | null {
  const cue = beat.cues ?? {};
  const typed = resolveTypedAssetReference(projectDir, kind, cue[kind]);
  if (typed) return typed;
  if (stringOrUndefined(cue[kind])) return null;
  const generic = resolveGenericAssetReference(projectDir, cue.asset);
  return generic?.kind === kind ? generic : null;
}

function emitPrimitiveFailed(
  kind: BuildAssetKind,
  beatId: string,
  error: string,
  ctx: BeatDispatchContext
): void {
  switch (kind) {
    case "narration":
      ctx.onProgress({ type: "narration-failed", beatId, error });
      return;
    case "backdrop":
      ctx.onProgress({ type: "backdrop-failed", beatId, error });
      return;
    case "video":
      ctx.onProgress({ type: "video-failed", beatId, error });
      return;
    case "music":
      ctx.onProgress({ type: "music-failed", beatId, error });
      return;
  }
}

async function dispatchNarration(beat: Beat, ctx: BeatDispatchContext): Promise<PrimitiveOutcome> {
  const reference = assetReferenceForBeat(ctx.projectDir, "narration", beat);
  if (reference) return referencePrimitiveOutcome("narration", beat, ctx, reference);
  const promoted = await promotedPrimitiveOutcome("narration", beat, ctx);
  if (promoted) return promoted;

  const text = stringOrUndefined(beat.cues?.narration);
  if (!text) return { status: "no-cue" };
  const metadataPath = assetMetadataPath("narration", beat.id);
  const voice = ctx.voice ?? stringOrUndefined(beat.cues?.voice);

  const existingRel = firstExisting(ctx.projectDir, [
    `assets/narration-${beat.id}.mp3`,
    `assets/narration-${beat.id}.wav`,
  ]);
  if (existingRel && !forces(ctx.force, "narration")) {
    const metadata = readAssetMetadata(ctx.projectDir, "narration", beat.id);
    if (!metadata || (metadata.cue === text && (!voice || metadata.options?.voice === voice))) {
      ctx.onProgress({ type: "narration-cached", beatId: beat.id, path: existingRel });
      return {
        status: "cached",
        path: existingRel,
        durationSec: await safeAudioDuration(join(ctx.projectDir, existingRel)),
        provider: metadata?.provider,
        cachePath: metadata?.cachePath,
        cacheKey: metadata?.cacheKey,
        metadataPath,
        freshness: metadata ? "fresh" : "unknown",
      };
    }
  }

  let resolution;
  try {
    resolution = await resolveTtsProvider(ctx.ttsProvider);
  } catch (err) {
    const error = err instanceof TtsKeyMissingError ? err.message : (err as Error).message;
    ctx.onProgress({ type: "narration-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }

  const cache = narrationCacheDescriptor({
    beatId: beat.id,
    cue: text,
    provider: resolution.provider,
    voice,
    ext: resolution.audioExtension,
  });
  const cacheAbs = join(ctx.projectDir, cache.path);
  const rel = `assets/narration-${beat.id}.${resolution.audioExtension}`;
  const abs = join(ctx.projectDir, rel);
  if (
    existingRel &&
    !forces(ctx.force, "narration") &&
    isFreshCanonicalAsset({
      projectDir: ctx.projectDir,
      kind: "narration",
      beatId: beat.id,
      cue: text,
      provider: resolution.provider,
      options: { voice },
      cacheKey: cache.key,
    })
  ) {
    ctx.onProgress({ type: "narration-cached", beatId: beat.id, path: existingRel });
    return {
      status: "cached",
      path: existingRel,
      durationSec: await safeAudioDuration(join(ctx.projectDir, existingRel)),
      provider: resolution.provider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }
  if (existsSync(cacheAbs) && !forces(ctx.force, "narration")) {
    await mkdir(dirname(abs), { recursive: true });
    await copyFile(cacheAbs, abs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "narration",
      beatId: beat.id,
      cue: text,
      provider: resolution.provider,
      options: { voice },
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
    });
    ctx.onProgress({ type: "narration-cached", beatId: beat.id, path: rel });
    return {
      status: "cached",
      path: rel,
      durationSec: await safeAudioDuration(abs),
      provider: resolution.provider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }

  const speak = () => withTake(
    buildTake(ctx.projectDir, beat.id, "narration"),
    { kind: "audio", operation: "generate", prompt: text, params: { voice }, inputs: [] },
    async () => {
      const spoken = await resolution.call(text, { voice });
      if (spoken.success && spoken.audioBuffer) {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, spoken.audioBuffer);
      }
      return spoken;
    },
    (spoken) => ({
      reached: spoken.success,
      status: "completed",
      provider: resolution.provider,
      model: spoken.model,
      outputs: spoken.success && spoken.audioBuffer ? [abs] : [],
      error: spoken.error ? { message: spoken.error, ...(spoken.errorKind ? { kind: spoken.errorKind } : {}) } : undefined,
      fallbackCost: () => ({ usd: narrationCostUsd(resolution.provider), basis: "estimate" }),
    }),
  );
  const paid = { beatId: beat.id, asset: "narration" };
  const result = await ctx.budget.spend(
    { ...paid, estimateUsd: narrationCostUsd(resolution.provider) },
    speak,
    failedUnbilled
  );
  if (result === OVER_BUDGET) {
    const error = overBudgetError(paid, ctx.budget);
    ctx.onProgress({ type: "narration-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }
  if (!result.success || !result.audioBuffer) {
    const error = result.error ?? "unknown TTS failure";
    ctx.onProgress({ type: "narration-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }
  // Remove stale narration of the OTHER extension so a TTS-provider switch
  // (e.g. kokoro .wav → openai .mp3) doesn't leave a file that shadows this one
  // in the root composition and keeps the old voice in the render.
  for (const otherExt of ["mp3", "wav"]) {
    const sibling = join(ctx.projectDir, `assets/narration-${beat.id}.${otherExt}`);
    if (sibling !== abs && existsSync(sibling)) await rm(sibling, { force: true });
  }
  await mkdir(dirname(cacheAbs), { recursive: true });
  await writeFile(cacheAbs, result.audioBuffer);
  await writeAssetMetadata({
    projectDir: ctx.projectDir,
    kind: "narration",
    beatId: beat.id,
    cue: text,
    provider: resolution.provider,
    options: { voice },
    cacheKey: cache.key,
    canonicalPath: rel,
    cachePath: cache.path,
    takeId: result.takeId,
  });
  ctx.onProgress({
    type: "narration-generated",
    beatId: beat.id,
    path: rel,
    provider: resolution.provider,
  });
  return {
    status: "generated",
    path: rel,
    durationSec: await safeAudioDuration(abs),
    provider: resolution.provider,
    cachePath: cache.path,
    cacheKey: cache.key,
    metadataPath,
    freshness: "fresh",
  };
}

/** Per-beat outcome of {@link dispatchTranscript}. */
type TranscriptStatus = "generated" | "cached" | "skipped" | "failed";

/** Minimal context the transcript stage needs (a slice of {@link BeatDispatchContext}). */
interface TranscriptDispatchContext {
  projectDir: string;
  force: boolean;
  onProgress: (e: SceneBuildProgressEvent) => void;
}

/**
 * Word-level transcription (Scribe or Whisper) of a beat's narration. Writes
 * `assets/transcript-<beat>.json` (the same shape `vibe scene add` produces),
 * which the compose stage reads to drive word-synced caption / kinetic-type
 * animations. Entirely best-effort — it never fails the build:
 *   - no narration audio → nothing to transcribe (`skipped`).
 *   - no OpenAI key → skip with a hint (`skipped`); narration still plays.
 *   - transcript exists + narration not freshly regenerated + not forced →
 *     reuse the cached file (`cached`, no re-transcribe cost).
 *   - API failure / no words → `skipped`; the composer just omits word-sync.
 *   - write error → `failed` (surfaced as a warning, still non-fatal).
 *
 * Takes the narration audio path + a freshness hint rather than the in-memory
 * `PrimitiveOutcome`, so it works both inline after the asset fan-out AND as a
 * standalone `--stage transcript` pass that re-resolves narration from disk.
 */
async function dispatchTranscript(
  beat: Beat,
  narrationPath: string | undefined,
  narrationFresh: boolean,
  ctx: TranscriptDispatchContext
): Promise<TranscriptStatus> {
  if (!narrationPath) return "skipped";

  const relPath = beatTranscriptRelPath(beat.id);
  const abs = join(ctx.projectDir, relPath);
  if (existsSync(abs) && !ctx.force && !narrationFresh) {
    ctx.onProgress({ type: "transcript-cached", beatId: beat.id, path: relPath });
    return "cached";
  }

  const stt = await findSttProvider("auto", { cwd: ctx.projectDir });
  if (!stt) {
    ctx.onProgress({
      type: "transcript-skipped",
      beatId: beat.id,
      reason: "neither ELEVENLABS_API_KEY nor OPENAI_API_KEY set - narration plays but word-sync timings unavailable",
    });
    return "skipped";
  }

  const words = await transcribeNarrationWords(join(ctx.projectDir, narrationPath), stt);
  if (words.length === 0) {
    ctx.onProgress({
      type: "transcript-skipped",
      beatId: beat.id,
      reason: "transcription returned no word timings",
    });
    return "skipped";
  }

  try {
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, JSON.stringify(words, null, 2), "utf-8");
  } catch (err) {
    ctx.onProgress({
      type: "transcript-skipped",
      beatId: beat.id,
      reason: `failed to write transcript: ${err instanceof Error ? err.message : String(err)}`,
    });
    return "failed";
  }
  ctx.onProgress({
    type: "transcript-generated",
    beatId: beat.id,
    path: relPath,
    wordCount: words.length,
  });
  return "generated";
}

/**
 * Run the transcript stage across all active beats. Resolves each beat's
 * narration audio path + freshness from its build outcome (which is populated
 * either by a fresh asset run or {@link collectExistingBeatOutcomes} on disk),
 * then transcribes concurrently. Best-effort: aggregates statuses for the stage
 * report but never throws.
 */
async function runTranscriptStage(
  beats: Beat[],
  outcomes: BeatBuildOutcome[],
  ctx: TranscriptDispatchContext
): Promise<{ statuses: TranscriptStatus[] }> {
  const byId = new Map(outcomes.map((o) => [o.beatId, o]));
  const statuses = await mapWithConcurrency(beats, BEAT_PRIMITIVES_CONCURRENCY, (beat) => {
    const outcome = byId.get(beat.id);
    return dispatchTranscript(
      beat,
      outcome?.narrationPath,
      outcome?.narrationStatus === "generated",
      ctx
    );
  });
  return { statuses };
}

interface CharacterBuildResult {
  /** name → relative path of the resolved reference image. */
  paths: Map<string, string>;
  failures: string[];
}

/** Turnaround character-sheet prompt — leads with a frontal face close-up so
 * downstream scene edits have a strong identity anchor (faces in a pure
 * turnaround are too small to hold identity across scenes). */
function characterSheetPrompt(name: string, description: string): string {
  return [
    `Character reference sheet of an original fictional character named ${name}: ${description}.`,
    "Top row: ONE large, sharp, evenly-lit frontal close-up of the FACE (head and shoulders) as the primary identity anchor — clear eyes, nose, jawline, and skin detail.",
    "Bottom row: three full-body views side by side — front, side profile, and back.",
    "The face, facial features, hairstyle, hair color, outfit, and body proportions must be IDENTICAL across the close-up and all three views.",
    "Plain light-grey studio background, even neutral lighting, no props.",
    "Photorealistic, professional concept-art character sheet layout.",
  ].join(" ");
}

/**
 * Generate (or reuse) the project's referenced character sheets once per build,
 * before per-beat assets. Each generated sheet lands at
 * `assets/character-<name>.png` and is cached like a backdrop; `image:` entries
 * are referenced in place. Returns name → path so `dispatchVideo` can pass them
 * as Seedance references.
 */
async function buildCharacters(
  characters: ResolvedCharacter[],
  ctx: ImageGenContext & { force: BuildForce; onProgress: (e: SceneBuildProgressEvent) => void }
): Promise<CharacterBuildResult> {
  const paths = new Map<string, string>();
  const failures: string[] = [];
  const size = ctx.imageSize ?? "1536x1024";

  for (const character of characters) {
    // Bring-your-own image: reference it directly when present.
    if (character.imagePath) {
      if (existsSync(join(ctx.projectDir, character.imagePath))) {
        paths.set(character.name, character.imagePath);
        ctx.onProgress({ type: "character-cached", name: character.name, path: character.imagePath });
      } else {
        const error = `character "${character.name}" image not found: ${character.imagePath}`;
        failures.push(error);
        ctx.onProgress({ type: "character-failed", name: character.name, error });
      }
      continue;
    }
    if (!character.prompt) continue;

    const prompt = characterSheetPrompt(character.name, character.prompt);
    const rel = `assets/character-${character.name}.png`;
    const abs = join(ctx.projectDir, rel);
    const metadataOptions = { quality: ctx.imageQuality, size };
    const cache = characterCacheDescriptor({
      name: character.name,
      cue: prompt,
      provider: ctx.imageProvider,
      quality: ctx.imageQuality,
      size,
      model: ctx.imageModel,
    });

    if (existsSync(abs) && !forces(ctx.force, "character")) {
      const metadata = readAssetMetadata(ctx.projectDir, "character", character.name);
      if (
        !metadata ||
        isFreshCanonicalAsset({
          projectDir: ctx.projectDir,
          kind: "character",
          beatId: character.name,
          cue: prompt,
          provider: ctx.imageProvider,
          options: metadataOptions,
          cacheKey: cache.key,
        })
      ) {
        paths.set(character.name, rel);
        ctx.onProgress({ type: "character-cached", name: character.name, path: rel });
        continue;
      }
    }
    const cacheAbs = join(ctx.projectDir, cache.path);
    if (existsSync(cacheAbs) && !forces(ctx.force, "character")) {
      await mkdir(dirname(abs), { recursive: true });
      await copyFile(cacheAbs, abs);
      await writeAssetMetadata({
        projectDir: ctx.projectDir,
        kind: "character",
        beatId: character.name,
        cue: prompt,
        provider: ctx.imageProvider,
        options: metadataOptions,
        cacheKey: cache.key,
        canonicalPath: rel,
        cachePath: cache.path,
      });
      paths.set(character.name, rel);
      ctx.onProgress({ type: "character-cached", name: character.name, path: rel });
      continue;
    }

    const generated = await buildImage({
      prompt,
      ctx: {
        projectDir: ctx.projectDir,
        imageProvider: ctx.imageProvider,
        imageSize: size,
        imageQuality: ctx.imageQuality,
        imageModel: ctx.imageModel,
        budget: ctx.budget,
      },
      ratio: imageRatioForSize(size),
      output: abs,
      paid: { asset: `character:${character.name}` },
      take: buildTake(ctx.projectDir, undefined, undefined),
    });
    if (!generated.success) {
      failures.push(`character "${character.name}": ${generated.error}`);
      ctx.onProgress({ type: "character-failed", name: character.name, error: generated.error });
      continue;
    }
    await mkdir(dirname(cacheAbs), { recursive: true });
    await copyFile(abs, cacheAbs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "character",
      beatId: character.name,
      cue: prompt,
      provider: ctx.imageProvider,
      options: metadataOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
      takeId: generated.takeId,
    });
    paths.set(character.name, rel);
    ctx.onProgress({
      type: "character-generated",
      name: character.name,
      path: rel,
      provider: ctx.imageProvider,
    });
  }

  return { paths, failures };
}

async function dispatchBackdrop(beat: Beat, ctx: BeatDispatchContext): Promise<PrimitiveOutcome> {
  const reference = assetReferenceForBeat(ctx.projectDir, "backdrop", beat);
  if (reference) return referencePrimitiveOutcome("backdrop", beat, ctx, reference);
  const promoted = await promotedPrimitiveOutcome("backdrop", beat, ctx);
  if (promoted) return promoted;

  const cue = stringOrUndefined(beat.cues?.backdrop);
  if (!cue) return { status: "no-cue" };
  const prompt = augmentBackdropPrompt(cue);

  const rel = `assets/backdrop-${beat.id}.png`;
  const abs = join(ctx.projectDir, rel);
  const size = ctx.imageSize ?? "1536x1024";
  const ratio = imageRatioForSize(size);
  const metadataOptions = { quality: ctx.imageQuality, size, ratio };
  const cache = backdropCacheDescriptor({
    beatId: beat.id,
    cue: prompt,
    provider: ctx.imageProvider,
    quality: ctx.imageQuality,
    size,
    ratio,
    model: ctx.imageModel,
  });
  const metadataPath = assetMetadataPath("backdrop", beat.id);
  if (existsSync(abs) && !forces(ctx.force, "backdrop")) {
    const metadata = readAssetMetadata(ctx.projectDir, "backdrop", beat.id);
    if (
      !metadata ||
      isFreshCanonicalAsset({
        projectDir: ctx.projectDir,
        kind: "backdrop",
        beatId: beat.id,
        cue: prompt,
        provider: ctx.imageProvider,
        options: metadataOptions,
        cacheKey: cache.key,
      })
    ) {
      ctx.onProgress({ type: "backdrop-cached", beatId: beat.id, path: rel });
      return {
        status: "cached",
        path: rel,
        provider: metadata?.provider ?? ctx.imageProvider,
        cachePath: metadata?.cachePath ?? cache.path,
        cacheKey: metadata?.cacheKey ?? cache.key,
        metadataPath,
        freshness: metadata ? "fresh" : "unknown",
      };
    }
  }
  const cacheAbs = join(ctx.projectDir, cache.path);
  if (existsSync(cacheAbs) && !forces(ctx.force, "backdrop")) {
    await mkdir(dirname(abs), { recursive: true });
    await copyFile(cacheAbs, abs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "backdrop",
      beatId: beat.id,
      cue: prompt,
      provider: ctx.imageProvider,
      options: metadataOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
    });
    ctx.onProgress({ type: "backdrop-cached", beatId: beat.id, path: rel });
    return {
      status: "cached",
      path: rel,
      provider: ctx.imageProvider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }

  const generated = await buildImage({
    prompt,
    ctx,
    ratio,
    output: abs,
    take: buildTake(ctx.projectDir, beat.id, "backdrop"),
    paid: { beatId: beat.id, asset: "backdrop" },
  });
  if (!generated.success) {
    const error = generated.error;
    ctx.onProgress({ type: "backdrop-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }

  await mkdir(dirname(cacheAbs), { recursive: true });
  await copyFile(abs, cacheAbs);
  await writeAssetMetadata({
    projectDir: ctx.projectDir,
    kind: "backdrop",
    beatId: beat.id,
    cue: prompt,
    provider: ctx.imageProvider,
    options: metadataOptions,
    cacheKey: cache.key,
    canonicalPath: rel,
    cachePath: cache.path,
    takeId: generated.takeId,
  });
  ctx.onProgress({
    type: "backdrop-generated",
    beatId: beat.id,
    path: rel,
    provider: ctx.imageProvider,
  });
  return {
    status: "generated",
    path: rel,
    provider: ctx.imageProvider,
    cachePath: cache.path,
    cacheKey: cache.key,
    metadataPath,
    freshness: "fresh",
  };
}

type GeneratedImageResult =
  | { success: true; takeId?: string }
  | { success: false; error: string };

/** Minimal context for raw image generation — shared by backdrops and characters. */
interface ImageGenContext {
  projectDir: string;
  imageProvider: BuildImageProvider;
  imageSize: ImageOptions["size"];
  imageQuality: "standard" | "hd";
  imageModel?: string;
  budget?: BuildBudget;
}

/** The take a build records for one beat slot (or a character sheet, which fills no slot). */
function buildTake(projectDir: string, beatId: string | undefined, asset: TakeSlot | undefined): TakeContext {
  return {
    via: "build",
    command: "build",
    cwd: projectDir,
    ...(beatId ? { beatId } : {}),
    ...(asset ? { asset } : {}),
  };
}

/**
 * One image through the image contract, with the build's project-scoped key,
 * written to `output` and recorded as a take. With `sheets`, the image edits
 * those character sheets (as many as the provider accepts; Grok edits one).
 */
async function buildImage(opts: {
  prompt: string;
  ctx: ImageGenContext;
  ratio: string;
  output: string;
  take: TakeContext;
  sheets?: string[];
  /** What this image is, for the build's cost cap (it is priced from the catalog). */
  paid: Omit<BudgetedCall, "estimateUsd">;
}): Promise<GeneratedImageResult> {
  const { prompt, ctx, ratio, output } = opts;
  loadEnv(ctx.projectDir);
  const keyInfo = imageProviderKeyInfo(ctx.imageProvider);
  const apiKey =
    (await getApiKeyFromConfig(keyInfo.configKey, { cwd: ctx.projectDir })) ??
    process.env[keyInfo.envVar] ??
    "";
  if (!apiKey) {
    return {
      success: false,
      error: `${keyInfo.envVar} not set — cannot generate ${opts.sheets ? "keyframe" : "backdrop"} with ${ctx.imageProvider}`,
    };
  }
  let generator: Awaited<ReturnType<typeof createImageGenerator>>;
  try {
    generator = await createImageGenerator(ctx.imageProvider, apiKey);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  const sheets = opts.sheets?.slice(0, opts.sheets ? generator.maxEditImages(ctx.imageModel) : 0) ?? [];
  const generate = () => withTake(
    opts.take,
    {
      kind: "image",
      operation: sheets.length > 0 ? "edit" : "generate",
      prompt,
      params: { model: ctx.imageModel, ratio, size: ctx.imageSize, quality: ctx.imageQuality },
      inputs: sheets.map((path) => ({ role: "reference-image" as const, path })),
    },
    async (): Promise<{ success: true; model?: string } | { success: false; error: string; errorKind?: string }> => {
      try {
        const images = await Promise.all(sheets.map(async (path) => ({ bytes: new Uint8Array(await readFile(path)), mimeType: "image/png" })));
        const created = await generator.createImage({
          prompt,
          model: ctx.imageModel,
          aspectRatio: ratio,
          quality: contractQuality(ctx.imageQuality),
          providerOptions: ctx.imageSize ? { size: ctx.imageSize } : undefined,
          images: opts.sheets ? images : undefined,
        });
        await mkdir(dirname(output), { recursive: true });
        await writeImageFile(output, Buffer.from(created.images[0].bytes));
        return { success: true, model: created.model };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), ...(isProviderError(error) ? { errorKind: error.kind } : {}) };
      }
    },
    (done) => ({
      reached: done.success,
      status: "completed",
      provider: ctx.imageProvider,
      model: done.success ? done.model : undefined,
      outputs: done.success ? [output] : [],
      fallbackCost: () => {
        const cost = estimateImageCostUsd(ctx.imageProvider, (done.success ? done.model : undefined) ?? ctx.imageModel, 1, undefined, ctx.imageSize);
        return { usd: cost.costUsd, basis: cost.basis };
      },
    }),
  );
  const estimateUsd = estimateImageCostUsd(ctx.imageProvider, ctx.imageModel, 1, undefined, ctx.imageSize).costUsd;
  const result = ctx.budget
    ? await ctx.budget.spend({ ...opts.paid, estimateUsd }, generate, failedUnbilled)
    : await generate();
  if (result === OVER_BUDGET) return { success: false, error: overBudgetError(opts.paid, ctx.budget) };
  if (!result.success) return { success: false, error: result.error };
  return { success: true, ...(result.takeId ? { takeId: result.takeId } : {}) };
}

/** Why a paid call was not made: the build's cost cap. */
function overBudgetError(paid: Omit<BudgetedCall, "estimateUsd">, budget: BuildBudget | undefined): string {
  const cap = budget?.capUsd !== undefined ? `$${budget.capUsd.toFixed(2)}` : "the";
  return `Not generated: ${paid.asset} would take this build past ${cap} cost cap.`;
}

/**
 * Ensure `assets/keyframe-<beatId>.png` exists for keyframe → image-to-video
 * mode. Edits the character sheet(s) with the keyframe prompt when present,
 * else text-to-image. Cached like a backdrop.
 */
async function ensureKeyframe(
  beat: Beat,
  ctx: BeatDispatchContext,
  keyframeCue: string,
  characterRefsRel: string[]
): Promise<{ status: "generated" | "cached"; rel: string } | { status: "failed"; error: string }> {
  const rel = `assets/keyframe-${beat.id}.png`;
  const abs = join(ctx.projectDir, rel);
  const size = ctx.imageSize ?? "1536x1024";
  // A keyframe is its clip's first frame, so it is made at the clip's ratio.
  const ratio = ctx.videoRatio;
  const metadataOptions = { quality: ctx.imageQuality, size, ratio };
  const { descriptor: cache, legacyKey } = keyframeCacheKeys({
    beatId: beat.id,
    cue: keyframeCue,
    provider: ctx.imageProvider,
    quality: ctx.imageQuality,
    size,
    ratio,
    characters: characterRefsRel,
    model: ctx.imageModel,
  });

  if (existsSync(abs) && !forces(ctx.force, "keyframe")) {
    const metadata = readAssetMetadata(ctx.projectDir, "keyframe", beat.id);
    if (
      !metadata ||
      isFreshCanonicalAsset({
        projectDir: ctx.projectDir,
        kind: "keyframe",
        beatId: beat.id,
        cue: keyframeCue,
        provider: ctx.imageProvider,
        options: metadataOptions,
        cacheKey: cache.key,
        legacyCacheKey: legacyKey,
      })
    ) {
      return { status: "cached", rel };
    }
  }
  const cacheAbs = join(ctx.projectDir, cache.path);
  if (existsSync(cacheAbs) && !forces(ctx.force, "keyframe")) {
    await mkdir(dirname(abs), { recursive: true });
    await copyFile(cacheAbs, abs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "keyframe",
      beatId: beat.id,
      cue: keyframeCue,
      provider: ctx.imageProvider,
      options: metadataOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
    });
    return { status: "cached", rel };
  }

  const sheets = characterRefsRel
    .map((relPath) => join(ctx.projectDir, relPath))
    .filter((sheetAbs) => existsSync(sheetAbs));
  const imgCtx: ImageGenContext = {
    projectDir: ctx.projectDir,
    imageProvider: ctx.imageProvider,
    imageSize: size,
    imageQuality: ctx.imageQuality,
    imageModel: ctx.imageModel,
    budget: ctx.budget,
  };
  // Identity-lock prefix: editing a scene from the character sheet drifts the
  // face unless we explicitly pin the facial features. Only applies when we have
  // a character reference to edit from.
  const identityLock =
    "Keep the EXACT same person and face as the reference image(s): identical facial features (eyes, nose shape, jawline), skin tone and complexion, hairstyle, hair color, and wardrobe. Do not restyle or change the face. Change only the scene, pose, framing, and lighting. ";
  const generated = await buildImage({
    prompt: sheets.length > 0 ? `${identityLock}${keyframeCue}` : keyframeCue,
    ctx: imgCtx,
    ratio,
    output: abs,
    take: buildTake(ctx.projectDir, beat.id, "keyframe"),
    paid: { beatId: beat.id, asset: "keyframe" },
    ...(sheets.length > 0 ? { sheets } : {}),
  });
  if (!generated.success) return { status: "failed", error: generated.error };

  await mkdir(dirname(cacheAbs), { recursive: true });
  await copyFile(abs, cacheAbs);
  await writeAssetMetadata({
    projectDir: ctx.projectDir,
    kind: "keyframe",
    beatId: beat.id,
    cue: keyframeCue,
    provider: ctx.imageProvider,
    options: metadataOptions,
    cacheKey: cache.key,
    canonicalPath: rel,
    cachePath: cache.path,
    takeId: generated.takeId,
  });
  return { status: "generated", rel };
}

function imageProviderKeyInfo(provider: BuildImageProvider): { configKey: string; envVar: string } {
  if (provider === "gemini") return { configKey: "google", envVar: "GOOGLE_API_KEY" };
  if (provider === "grok") return { configKey: "xai", envVar: "XAI_API_KEY" };
  return { configKey: "openai", envVar: "OPENAI_API_KEY" };
}

/**
 * Generate (or reuse) this beat's keyframe still as a first-class asset, so it
 * can be reviewed via `vibe build --skip-video` before any paid image-to-video.
 * The video step consumes the result.
 */
async function dispatchKeyframe(beat: Beat, ctx: BeatDispatchContext): Promise<PrimitiveOutcome> {
  const keyframeCue = stringOrUndefined(beat.cues?.keyframe);
  if (!keyframeCue) return { status: "no-cue" };
  const promoted = await promotedPrimitiveOutcome("keyframe", beat, ctx);
  if (promoted) return promoted;

  const characterRefsRel = beatCharacterNames(beat.cues)
    .map((name) => ctx.characterPaths?.get(name))
    .filter((p): p is string => typeof p === "string");

  const kf = await ensureKeyframe(beat, ctx, keyframeCue, characterRefsRel);
  if (kf.status === "failed") {
    ctx.onProgress({ type: "keyframe-failed", beatId: beat.id, error: kf.error });
    return { status: "failed", error: kf.error };
  }
  ctx.onProgress(
    kf.status === "cached"
      ? { type: "keyframe-cached", beatId: beat.id, path: kf.rel }
      : { type: "keyframe-generated", beatId: beat.id, path: kf.rel, provider: ctx.imageProvider }
  );
  return { status: kf.status, path: kf.rel, provider: ctx.imageProvider };
}

async function dispatchVideo(
  beat: Beat,
  ctx: BeatDispatchContext,
  keyframe: PrimitiveOutcome
): Promise<PrimitiveOutcome> {
  const reference = assetReferenceForBeat(ctx.projectDir, "video", beat);
  if (reference) return referencePrimitiveOutcome("video", beat, ctx, reference);
  const promoted = await promotedPrimitiveOutcome("video", beat, ctx);
  if (promoted) return promoted;

  const keyframeCue = stringOrUndefined(beat.cues?.keyframe);
  // Motion prompt: explicit `video:` cue, else fall back to the keyframe prompt.
  const prompt = stringOrUndefined(beat.cues?.video) ?? keyframeCue;
  if (!prompt) return { status: "no-cue" };

  // Per-beat override: a `provider:` cue pins this beat's video provider (e.g.
  // route a face-visible keyframe straight to runway instead of tripping
  // Seedance's likeness filter). Falls back to the build-level provider.
  const providerCue = stringOrUndefined(beat.cues?.provider);
  const requestedProvider = providerCue
    ? resolveBuildVideoProvider(providerCue)
    : ctx.videoProvider;
  // Model and resolution: the beat's cues, the flags, then the tier. The plan
  // has already refused a beat whose settings its provider does not offer.
  const { choice } = chooseBeatVideo({
    beatId: beat.id,
    provider: requestedProvider,
    cues: beat.cues ?? {},
    flags: ctx.videoFlags,
    tier: ctx.videoTier,
  });

  // Resolve this beat's character sheets (generated up front by buildCharacters)
  // into Seedance reference-to-video inputs. Relative paths key the cache (stable
  // across machines); absolute paths are handed to the generator.
  const characterRefsRel = beatCharacterNames(beat.cues)
    .map((name) => ctx.characterPaths?.get(name))
    .filter((p): p is string => typeof p === "string");
  const characterRefsAbs = characterRefsRel.map((p) => join(ctx.projectDir, p));

  const rel = `assets/video-${beat.id}.mp4`;
  const abs = join(ctx.projectDir, rel);
  // Keyframe mode keys the clip to the keyframe (its prompt and its bytes,
  // already on disk: the keyframe is dispatched first); refs feed the
  // keyframe, not the clip directly.
  const { descriptor: cache, legacyKey } = videoCacheKeys({
    beatId: beat.id,
    cue: prompt,
    provider: requestedProvider,
    duration: normalizeVideoDuration(beat.duration),
    characters: keyframeCue ? undefined : characterRefsRel,
    keyframe: keyframeCue,
    keyframeSha256: keyframeCue ? keyframeSha256(ctx.projectDir, beat.id) : undefined,
    ratio: ctx.videoRatio,
    model: choice.model,
    resolution: choice.resolution,
  });
  const videoOptions = {
    duration: normalizeVideoDuration(beat.duration),
    ratio: ctx.videoRatio,
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.resolution ? { resolution: choice.resolution } : {}),
  };
  const metadataPath = assetMetadataPath("video", beat.id);
  if (existsSync(abs) && !forces(ctx.force, "video")) {
    const metadata = readAssetMetadata(ctx.projectDir, "video", beat.id);
    if (
      !metadata ||
      isFreshCanonicalAsset({
        projectDir: ctx.projectDir,
        kind: "video",
        beatId: beat.id,
        cue: prompt,
        provider: requestedProvider,
        options: videoOptions,
        cacheKey: cache.key,
        legacyCacheKey: legacyKey,
      })
    ) {
      ctx.onProgress({ type: "video-cached", beatId: beat.id, path: rel });
      return {
        status: "cached",
        path: rel,
        provider: metadata?.provider ?? requestedProvider,
        cachePath: metadata?.cachePath ?? cache.path,
        cacheKey: metadata?.cacheKey ?? cache.key,
        metadataPath,
        freshness: metadata ? "fresh" : "unknown",
      };
    }
  }
  const cacheAbs = join(ctx.projectDir, cache.path);
  if (existsSync(cacheAbs) && !forces(ctx.force, "video")) {
    await mkdir(dirname(abs), { recursive: true });
    await copyFile(cacheAbs, abs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "video",
      beatId: beat.id,
      cue: prompt,
      provider: requestedProvider,
      options: videoOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
    });
    ctx.onProgress({ type: "video-cached", beatId: beat.id, path: rel });
    return {
      status: "cached",
      path: rel,
      provider: requestedProvider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }

  // A job this beat already submitted for the same clip may still be running:
  // a build whose wait ran out, or one that stopped. Poll it instead of paying
  // for the clip again. Only a job that ended without a clip is submitted anew.
  const earlier = forces(ctx.force, "video") ? undefined : await runningVideoJob(ctx.projectDir, beat.id, cache.key);
  if (earlier) {
    const { job: polled } = await refreshJobRecord(earlier);
    const where = { path: rel, provider: polled.provider, cachePath: cache.path, cacheKey: cache.key, metadataPath };
    if (polled.status === "completed" && existsSync(abs)) {
      ctx.onProgress({ type: "video-generated", beatId: beat.id, path: rel, provider: polled.provider });
      return { status: "generated", ...where, freshness: "fresh" };
    }
    if (polled.status === "completed") {
      const error = `Job ${polled.id} finished but its clip was not saved; run \`vibe status job ${polled.id}\` to download it.`;
      ctx.onProgress({ type: "video-failed", beatId: beat.id, error });
      return { status: "failed", error };
    }
    if (polled.status === "running" || polled.status === "queued") {
      ctx.onProgress({ type: "video-pending", beatId: beat.id, jobId: polled.id, provider: polled.provider });
      return { status: "pending", ...where, job: polled };
    }
  }

  // Keyframe → image-to-video: the still is produced up front by
  // dispatchKeyframe. It must be ready to animate; if it was skipped
  // (--skip-keyframe) or failed, we can't run image-to-video for this beat.
  const keyframeImageRel =
    keyframeCue && (keyframe.status === "generated" || keyframe.status === "cached")
      ? keyframe.path
      : undefined;
  if (keyframeCue && !keyframeImageRel) {
    const reason =
      keyframe.status === "failed"
        ? `keyframe unavailable: ${keyframe.error ?? "generation failed"}`
        : "keyframe not generated (build without --skip-keyframe first)";
    ctx.onProgress({ type: "video-skipped", beatId: beat.id, reason });
    return { status: "skipped" };
  }
  const keyframeImageAbs = keyframeImageRel ? join(ctx.projectDir, keyframeImageRel) : undefined;

  loadEnv(ctx.projectDir);
  // The job is recorded the moment the provider accepts it, then waited on
  // inline. A crash or a wait that runs out leaves a record `vibe status job`
  // can still poll, download, and cache.
  let job: JobRecord | undefined;
  const recordJob = async (provider: BuildVideoProvider, submitted: VideoJob) => {
    job = await createAndWriteJobRecord({
      jobType: "generate-video",
      provider,
      providerTaskId: submitted.id,
      providerJob: submitted,
      status: "running",
      projectDir: ctx.projectDir,
      workingDirectory: ctx.projectDir,
      command: "build --stage assets",
      prompt,
      beatId: beat.id,
      outputPath: abs,
      cachePath: cacheAbs,
      assetKind: "video",
      assetCue: prompt,
      assetOptions: videoOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      metadataPath,
    });
  };
  const settleJob = async (status: "completed" | "failed", error?: string) => {
    if (!job) return;
    job = { ...job, status, updatedAt: new Date().toISOString(), ...(error ? { error } : {}) };
    await writeJobRecord(job);
  };
  // The beat's model and resolution are for its own provider; a fallback
  // provider runs at its defaults.
  const generateWith = (provider: BuildVideoProvider, apiKey: string | undefined) =>
    executeVideoGenerate({
      take: buildTake(ctx.projectDir, beat.id, "video"),
      prompt,
      provider,
      duration: normalizeVideoDuration(beat.duration),
      ratio: ctx.videoRatio,
      ...(provider === requestedProvider
        ? { resolution: choice.resolution, ...videoModelFlagsFor(provider, choice.model) }
        : {}),
      output: abs,
      wait: true,
      waitTimeoutMs: ctx.videoWaitMs,
      onSubmitted: (submitted) => recordJob(provider, submitted),
      // Keyframe mode → single init frame (image-to-video); otherwise character
      // reference-to-video.
      image: keyframeImageAbs,
      refImages: keyframeImageAbs
        ? undefined
        : characterRefsAbs.length > 0
          ? characterRefsAbs
          : undefined,
      // Build clips are always muted in the composition (a separate narration/music
      // track carries audio), so the model's generated audio is never used. Disable
      // it: it's wasted, and Seedance's audio moderation can spuriously fail a beat.
      generateAudio: false,
      apiKey,
    });
  // Each submission reserves its estimate against the build's cost cap; a
  // job that failed without a charge gives it back.
  const paid = { beatId: beat.id, asset: "video" };
  const overBudget = () => {
    const error = overBudgetError(paid, ctx.budget);
    ctx.onProgress({ type: "video-failed", beatId: beat.id, error });
    return { status: "failed" as const, error };
  };
  const submit = async (provider: BuildVideoProvider, apiKey: string | undefined, estimateUsd: number) =>
    ctx.budget.spend({ ...paid, estimateUsd }, () => generateWith(provider, apiKey), failedUnbilled);
  let activeProvider = requestedProvider;
  const first = await submit(
    activeProvider,
    await apiKeyForVideoProvider(activeProvider, ctx.projectDir),
    ctx.estimateUsd(beat.id, "video")
  );
  if (first === OVER_BUDGET) return overBudget();
  let result = first;
  if (!result.success || !result.taskId) {
    const error = result.error ?? "video generation did not return a task id";
    await settleJob("failed", error);
    // ByteDance rejects face-visible i2v inputs with a deterministic likeness
    // 422 — retrying the same provider is useless, but Runway accepts the same
    // keyframe. Fall back automatically when a Runway key is configured.
    const likeness = result.errorKind === "likeness" || isLikenessRejection(error);
    const runwayKey =
      likeness && activeProvider !== "runway"
        ? await apiKeyForVideoProvider("runway", ctx.projectDir)
        : undefined;
    if (!runwayKey) {
      ctx.onProgress({ type: "video-failed", beatId: beat.id, error });
      return { status: "failed", error };
    }
    ctx.onProgress({
      type: "video-fallback",
      beatId: beat.id,
      from: activeProvider,
      to: "runway",
      reason: error,
    });
    activeProvider = "runway";
    const fallback = await submit(
      activeProvider,
      runwayKey,
      await buildVideoCostUsd("runway", {
        prompt,
        durationSec: normalizeVideoDuration(beat.duration),
        fromKeyframe: Boolean(keyframeImageAbs),
      })
    );
    if (fallback === OVER_BUDGET) return overBudget();
    result = fallback;
    if (!result.success || !result.taskId) {
      const fallbackError = result.error ?? "video generation did not return a task id";
      await settleJob("failed", fallbackError);
      ctx.onProgress({ type: "video-failed", beatId: beat.id, error: fallbackError });
      return { status: "failed", error: fallbackError };
    }
  }

  if (result.status === "completed" && existsSync(abs)) {
    await settleJob("completed");
    await mkdir(dirname(cacheAbs), { recursive: true });
    await copyFile(abs, cacheAbs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "video",
      beatId: beat.id,
      cue: prompt,
      provider: result.provider ?? activeProvider,
      options: videoOptions,
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
      takeId: result.takeId,
    });
    ctx.onProgress({
      type: "video-generated",
      beatId: beat.id,
      path: rel,
      provider: result.provider ?? activeProvider,
    });
    return {
      status: "generated",
      path: rel,
      provider: result.provider ?? activeProvider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }

  // Still running after the wait: hand back the recorded job to poll later.
  if (!job) {
    await recordJob(activeProvider, result.job ?? { provider: activeProvider, id: result.taskId, model: "", submittedAt: "" });
  }
  // The take was written after submission; name it so `vibe status job` settles it.
  if (result.takeId && job!.takeId !== result.takeId) {
    job = { ...job!, takeId: result.takeId };
    await writeJobRecord(job);
  }
  const pendingJob = job!;
  ctx.onProgress({ type: "video-pending", beatId: beat.id, jobId: pendingJob.id, provider: pendingJob.provider });
  return {
    status: "pending",
    path: rel,
    job: pendingJob,
    provider: pendingJob.provider,
    cachePath: cache.path,
    cacheKey: cache.key,
    metadataPath,
  };
}

/** This beat's latest video job for the same clip (cache key) that has not finished. */
async function runningVideoJob(
  projectDir: string,
  beatId: string,
  cacheKey: string
): Promise<JobRecord | undefined> {
  return (await listJobRecords(projectDir)).find(
    (job) =>
      job.jobType === "generate-video" &&
      job.beatId === beatId &&
      job.cacheKey === cacheKey &&
      (job.status === "running" || job.status === "queued")
  );
}

async function dispatchMusic(beat: Beat, ctx: BeatDispatchContext): Promise<PrimitiveOutcome> {
  const reference = assetReferenceForBeat(ctx.projectDir, "music", beat);
  if (reference) return referencePrimitiveOutcome("music", beat, ctx, reference);
  const promoted = await promotedPrimitiveOutcome("music", beat, ctx);
  if (promoted) return promoted;

  const prompt = stringOrUndefined(beat.cues?.music);
  if (!prompt) return { status: "no-cue" };

  const rel = `assets/music-${beat.id}.mp3`;
  const abs = join(ctx.projectDir, rel);
  const duration = normalizeMusicDuration(beat.duration);
  const cache = musicCacheDescriptor({
    beatId: beat.id,
    cue: prompt,
    provider: ctx.musicProvider,
    duration,
  });
  const metadataPath = assetMetadataPath("music", beat.id);
  if (existsSync(abs) && !forces(ctx.force, "music")) {
    const metadata = readAssetMetadata(ctx.projectDir, "music", beat.id);
    if (
      !metadata ||
      isFreshCanonicalAsset({
        projectDir: ctx.projectDir,
        kind: "music",
        beatId: beat.id,
        cue: prompt,
        provider: ctx.musicProvider,
        options: { duration },
        cacheKey: cache.key,
      })
    ) {
      ctx.onProgress({ type: "music-cached", beatId: beat.id, path: rel });
      return {
        status: "cached",
        path: rel,
        provider: metadata?.provider ?? ctx.musicProvider,
        durationSec: await safeAudioDuration(abs),
        cachePath: metadata?.cachePath ?? cache.path,
        cacheKey: metadata?.cacheKey ?? cache.key,
        metadataPath,
        freshness: metadata ? "fresh" : "unknown",
      };
    }
  }
  const cacheAbs = join(ctx.projectDir, cache.path);
  if (existsSync(cacheAbs) && !forces(ctx.force, "music")) {
    await mkdir(dirname(abs), { recursive: true });
    await copyFile(cacheAbs, abs);
    await writeAssetMetadata({
      projectDir: ctx.projectDir,
      kind: "music",
      beatId: beat.id,
      cue: prompt,
      provider: ctx.musicProvider,
      options: { duration },
      cacheKey: cache.key,
      canonicalPath: rel,
      cachePath: cache.path,
    });
    ctx.onProgress({ type: "music-cached", beatId: beat.id, path: rel });
    return {
      status: "cached",
      path: rel,
      provider: ctx.musicProvider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
      freshness: "fresh",
    };
  }

  loadEnv(ctx.projectDir);
  const paid = { beatId: beat.id, asset: "music" };
  const result = await ctx.budget.spend(
    { ...paid, estimateUsd: ctx.estimateUsd(beat.id, "music") },
    () =>
      executeMusic({
        take: buildTake(ctx.projectDir, beat.id, "music"),
        prompt,
        provider: ctx.musicProvider,
        duration,
        output: abs,
        wait: ctx.musicProvider === "replicate" ? false : true,
      }),
    failedUnbilled
  );
  if (result === OVER_BUDGET) {
    const error = overBudgetError(paid, ctx.budget);
    ctx.onProgress({ type: "music-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }
  if (!result.success) {
    const error = result.error ?? "music generation failed";
    ctx.onProgress({ type: "music-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }

  if (ctx.musicProvider === "replicate" && result.taskId) {
    const job = await createAndWriteJobRecord({
      jobType: "generate-music",
      provider: "replicate",
      providerTaskId: result.taskId,
      status: "running",
      projectDir: ctx.projectDir,
      workingDirectory: ctx.projectDir,
      command: "build --stage assets",
      prompt,
      takeId: result.takeId,
      beatId: beat.id,
      outputPath: abs,
      cachePath: cacheAbs,
      assetKind: "music",
      assetCue: prompt,
      assetOptions: { duration },
      cacheKey: cache.key,
      canonicalPath: rel,
      metadataPath,
    });
    ctx.onProgress({
      type: "music-pending",
      beatId: beat.id,
      jobId: job.id,
      provider: job.provider,
    });
    return {
      status: "pending",
      path: rel,
      job,
      provider: job.provider,
      cachePath: cache.path,
      cacheKey: cache.key,
      metadataPath,
    };
  }

  if (!existsSync(abs)) {
    const error = result.outputPath
      ? `music output was not written at ${abs}`
      : "music generation did not return an output file";
    ctx.onProgress({ type: "music-failed", beatId: beat.id, error });
    return { status: "failed", error };
  }

  await mkdir(dirname(cacheAbs), { recursive: true });
  await copyFile(abs, cacheAbs);
  await writeAssetMetadata({
    projectDir: ctx.projectDir,
    kind: "music",
    beatId: beat.id,
    cue: prompt,
    provider: result.provider ?? ctx.musicProvider,
    options: { duration },
    cacheKey: cache.key,
    canonicalPath: rel,
    cachePath: cache.path,
    takeId: result.takeId,
  });
  ctx.onProgress({
    type: "music-generated",
    beatId: beat.id,
    path: rel,
    provider: result.provider ?? ctx.musicProvider,
  });
  return {
    status: "generated",
    path: rel,
    durationSec: duration,
    provider: result.provider ?? ctx.musicProvider,
    cachePath: cache.path,
    cacheKey: cache.key,
    metadataPath,
    freshness: "fresh",
  };
}


async function skipped(
  kind: "narration" | "backdrop" | "keyframe" | "video" | "music",
  beatId: string,
  reason: string,
  ctx: BeatDispatchContext
): Promise<PrimitiveOutcome> {
  ctx.onProgress({ type: `${kind}-skipped` as const, beatId, reason });
  return { status: "skipped" };
}

function createEmptyStageReports(): Record<
  "assets" | "transcript" | "compose" | "sync" | "render",
  StageReport
> {
  return {
    assets: { status: "pending", costUsd: 0, warnings: [], retryWith: [] },
    transcript: { status: "pending", costUsd: 0, warnings: [], retryWith: [] },
    compose: { status: "pending", costUsd: 0, warnings: [], retryWith: [] },
    sync: { status: "pending", costUsd: 0, warnings: [], retryWith: [] },
    render: { status: "pending", costUsd: 0, warnings: [], retryWith: [] },
  };
}

function skippedSceneRepairSummary(): BuildSceneRepairSummary {
  return {
    ran: false,
    stage: null,
    status: "skipped",
    score: null,
    fixed: [],
    remainingIssues: [],
    retryWith: [],
  };
}

function summarizeAssetFailure(
  outcomes: BeatBuildOutcome[],
  projectDir: string
): { code: string; message: string; suggestion: string; retryWith: string[] } {
  const failure = firstAssetFailure(outcomes);
  const error = failure?.error ?? "Asset generation failed.";
  const code = classifyAssetFailure(error);
  const beatClause = failure?.beatId ? ` for beat "${failure.beatId}"` : "";
  const retryBeat = failure?.beatId ? ` --beat ${failure.beatId}` : "";
  if (code === "ASSET_REFERENCE_INVALID") {
    return {
      code,
      message: `Asset reference failed${beatClause}: ${error}`,
      suggestion:
        "Fix the storyboard asset reference so it points inside the project, then rebuild assets.",
      retryWith: [
        `vibe storyboard validate ${projectDir} --json`,
        `vibe build ${projectDir}${retryBeat} --stage assets --json`,
      ],
    };
  }
  if (code === "MISSING_API_KEY") {
    return {
      code,
      message: `Asset provider credentials are missing${beatClause}: ${error}`,
      suggestion: "Configure the missing provider key, then rebuild assets.",
      retryWith: [
        "vibe setup --full",
        `vibe build ${projectDir}${retryBeat} --stage assets --json`,
      ],
    };
  }
  return {
    code,
    message: `Asset generation failed${beatClause}: ${error}`,
    suggestion:
      "Retry the assets stage; use --force if cached partial outputs should be regenerated.",
    retryWith: [`vibe build ${projectDir}${retryBeat} --stage assets --force --json`],
  };
}

function firstAssetFailure(
  outcomes: BeatBuildOutcome[]
): { beatId: string; kind: BuildAssetKind; error: string } | null {
  for (const outcome of outcomes) {
    for (const kind of ["narration", "backdrop", "video", "music"] as const) {
      const status = outcome[`${kind}Status`];
      const error = outcome[`${kind}Error`];
      if (status === "failed") {
        return {
          beatId: outcome.beatId,
          kind,
          error: typeof error === "string" && error.length > 0 ? error : `${kind} failed`,
        };
      }
    }
  }
  return null;
}

function classifyAssetFailure(error: string): string {
  if (/asset reference/i.test(error)) return "ASSET_REFERENCE_INVALID";
  if (/(api[_ -]?key|missing.*key|set .*key|no .*key|credentials?)/i.test(error)) {
    return "MISSING_API_KEY";
  }
  return "ASSET_GENERATION_FAILED";
}

async function runBuildSceneRepair(
  projectDir: string,
  stage: BuildSceneRepairStage,
  includeRoot: boolean
): Promise<BuildSceneRepairSummary> {
  const result = await executeSceneRepair({
    projectDir,
    includeRoot,
  });
  const retryWith = unique([
    ...result.retryWith,
    ...(result.status === "fail"
      ? [`vibe scene repair ${projectDir} --json`, `vibe scene lint --project ${projectDir} --json`]
      : []),
  ]);
  return {
    ran: true,
    stage,
    status: result.status,
    score: result.score,
    fixed: result.fixed,
    remainingIssues: result.remainingIssues,
    retryWith,
  };
}

function mergeSceneRepairSummaries(
  previous: BuildSceneRepairSummary,
  next: BuildSceneRepairSummary
): BuildSceneRepairSummary {
  return {
    ran: previous.ran || next.ran,
    stage: next.stage,
    status: next.status,
    score: next.score,
    fixed: [...previous.fixed, ...next.fixed],
    remainingIssues: next.remainingIssues,
    retryWith: unique([...previous.retryWith, ...next.retryWith]),
  };
}

function applySceneRepairToStage(report: StageReport, repair: BuildSceneRepairSummary): void {
  report.warnings.push(...sceneRepairWarnings(repair));
  report.retryWith = unique([...report.retryWith, ...repair.retryWith]);
}

function sceneRepairWarnings(repair: BuildSceneRepairSummary): string[] {
  if (!repair.ran || repair.status === "skipped" || repair.status === "pass") return [];
  const stage = repair.stage ?? "compose";
  const count = repair.remainingIssues.length;
  if (repair.status === "fail") {
    return [`Scene repair failed after ${stage} stage with ${count} remaining issue(s).`];
  }
  return [`Scene repair left ${count} warning/info issue(s) after ${stage} stage.`];
}

function unique(items: Array<string | undefined | null>): string[] {
  return [
    ...new Set(items.filter((item): item is string => typeof item === "string" && item.length > 0)),
  ];
}

function shouldRunStage(selected: BuildStage, stage: Exclude<BuildStage, "all">): boolean {
  if (selected === "all") return true;
  return selected === stage;
}

function collectExistingBeatOutcomes(beats: Beat[], projectDir: string): BeatBuildOutcome[] {
  return beats.map((beat) => {
    const narrationReference = assetReferenceForBeat(projectDir, "narration", beat);
    const backdropReference = assetReferenceForBeat(projectDir, "backdrop", beat);
    const videoReference = assetReferenceForBeat(projectDir, "video", beat);
    const musicReference = assetReferenceForBeat(projectDir, "music", beat);
    const narrationPath = firstExisting(projectDir, [
      `assets/narration-${beat.id}.mp3`,
      `assets/narration-${beat.id}.wav`,
    ]);
    const backdropPath = firstExisting(projectDir, [`assets/backdrop-${beat.id}.png`]);
    const videoPath = firstExisting(projectDir, [`assets/video-${beat.id}.mp4`]);
    const musicPath = firstExisting(projectDir, [
      `assets/music-${beat.id}.mp3`,
      `assets/music-${beat.id}.wav`,
    ]);
    const narrationReferencePath = isReadyAssetReference(narrationReference)
      ? narrationReference.relPath
      : null;
    const backdropReferencePath = isReadyAssetReference(backdropReference)
      ? backdropReference.relPath
      : null;
    const videoReferencePath = isReadyAssetReference(videoReference)
      ? videoReference.relPath
      : null;
    const musicReferencePath = isReadyAssetReference(musicReference)
      ? musicReference.relPath
      : null;
    return {
      beatId: beat.id,
      narrationStatus: narrationReference
        ? narrationReferencePath
          ? "referenced"
          : "failed"
        : narrationPath
          ? "cached"
          : beat.cues?.narration
            ? "skipped"
            : "no-cue",
      narrationPath: narrationReferencePath ?? narrationPath ?? undefined,
      narrationError:
        narrationReference && !narrationReferencePath ? narrationReference.error : undefined,
      narrationSourcePath: narrationReferencePath ?? undefined,
      narrationProvider: narrationReference ? "local" : undefined,
      narrationText: stringOrUndefined(beat.cues?.narration),
      narrationVoice: stringOrUndefined(beat.cues?.voice),
      sceneDurationSec: beat.duration,
      backdropStatus: backdropReference
        ? backdropReferencePath
          ? "referenced"
          : "failed"
        : backdropPath
          ? "cached"
          : beat.cues?.backdrop
            ? "skipped"
            : "no-cue",
      backdropPath: backdropReferencePath ?? backdropPath ?? undefined,
      backdropError:
        backdropReference && !backdropReferencePath ? backdropReference.error : undefined,
      backdropSourcePath: backdropReferencePath ?? undefined,
      backdropProvider: backdropReference ? "local" : undefined,
      backdropPrompt: stringOrUndefined(beat.cues?.backdrop),
      videoStatus: videoReference
        ? videoReferencePath
          ? "referenced"
          : "failed"
        : videoPath
          ? "cached"
          : beat.cues?.video
            ? "skipped"
            : "no-cue",
      videoPath: videoReferencePath ?? videoPath ?? undefined,
      videoError: videoReference && !videoReferencePath ? videoReference.error : undefined,
      videoSourcePath: videoReferencePath ?? undefined,
      videoProvider: videoReference ? "local" : undefined,
      videoPrompt: stringOrUndefined(beat.cues?.video),
      musicStatus: musicReference
        ? musicReferencePath
          ? "referenced"
          : "failed"
        : musicPath
          ? "cached"
          : beat.cues?.music
            ? "skipped"
            : "no-cue",
      musicPath: musicReferencePath ?? musicPath ?? undefined,
      musicError: musicReference && !musicReferencePath ? musicReference.error : undefined,
      musicSourcePath: musicReferencePath ?? undefined,
      musicProvider: musicReference ? "local" : undefined,
      musicPrompt: stringOrUndefined(beat.cues?.music),
    };
  });
}

function mergeBeatOutcomes(
  base: BeatBuildOutcome[],
  updates: BeatBuildOutcome[]
): BeatBuildOutcome[] {
  const byId = new Map(base.map((outcome) => [outcome.beatId, outcome]));
  for (const update of updates) {
    byId.set(update.beatId, { ...(byId.get(update.beatId) ?? {}), ...update });
  }
  return [...byId.values()];
}

function firstExisting(projectDir: string, relPaths: string[]): string | null {
  for (const rel of relPaths) {
    if (existsSync(join(projectDir, rel))) return rel;
  }
  return null;
}

async function safeAudioDuration(absPath: string): Promise<number | undefined> {
  try {
    return Number((await getAudioDuration(absPath)).toFixed(2));
  } catch {
    return undefined;
  }
}

function resolveBuildMusicProvider(value: unknown): BuildMusicProvider {
  const provider = String(value ?? "elevenlabs").toLowerCase();
  return provider === "replicate" ? "replicate" : "elevenlabs";
}

/**
 * ByteDance's platform-wide moderation rejects i2v inputs showing a
 * recognizable face with a deterministic 422 ("likenesses of real people") —
 * it applies to AI-generated photoreal faces too, and retrying never helps.
 */
export function isLikenessRejection(error: string | undefined): boolean {
  return typeof error === "string" && /likeness(es)? of real people/i.test(error);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

async function apiKeyForVideoProvider(
  provider: BuildVideoProvider,
  projectDir: string
): Promise<string | undefined> {
  return getApiKeyFromConfig(videoProviderConfigKey(provider), { cwd: projectDir });
}

async function finalizeBuildResult(
  projectDir: string,
  startedAt: number,
  result: SceneBuildResult,
  /**
   * What gets WRITTEN to build-report.json. Defaults to `result`; a
   * beat-scoped run passes a variant whose beats are merged with the other
   * beats reconstructed from disk, so the on-disk loop state stays whole
   * while the returned envelope still describes only this run.
   */
  reportResult: SceneBuildResult = result
): Promise<SceneBuildResult> {
  const reportPath = join(projectDir, "build-report.json");
  for (const source of new Set([result, reportResult])) {
    if (source.stageReports) {
      for (const report of Object.values(source.stageReports)) {
        if (report.status === "pending") report.status = "skipped";
      }
    }
  }
  const decorate = (base: SceneBuildResult): SceneBuildResult => ({
    ...base,
    status: base.status ?? buildWorkflowStatus(base),
    currentStage: base.currentStage ?? buildCurrentStage(base),
    beatSummary: base.beatSummary ?? summarizeBuildBeats(projectDir, base.beats),
    sceneRepair: base.sceneRepair ?? skippedSceneRepairSummary(),
    reportPath,
    totalLatencyMs: Date.now() - startedAt,
  });
  const withMeta = decorate(result);
  const reportMeta = reportResult === result ? withMeta : decorate(reportResult);
  try {
    await writeFile(
      reportPath,
      JSON.stringify(toBuildReport(projectDir, reportMeta), null, 2) + "\n",
      "utf-8"
    );
  } catch {
    // Report writing should not hide the underlying build result.
  }
  return withMeta;
}

export type BuildReport = ReturnType<typeof toBuildReport>;

function toBuildReport(projectDir: string, result: SceneBuildResult) {
  let beatCursor = 0;
  return {
    schemaVersion: "1",
    kind: "build",
    project: projectDir,
    phase: result.phase,
    status: result.status ?? buildWorkflowStatus(result),
    currentStage: result.currentStage ?? buildCurrentStage(result),
    mode: result.mode,
    selectedStage: result.selectedStage ?? "all",
    success: result.success,
    code: result.code,
    error: result.error,
    message: result.message,
    suggestion: result.suggestion,
    recoverable: result.recoverable,
    validation: result.validation,
    providerResolution: result.providerResolution ?? [],
    estimatedCostUsd: result.estimatedCostUsd ?? 0,
    costUsd: result.costUsd ?? 0,
    beats: result.beats.map((beat) => {
      const composition = buildReportComposition(projectDir, result, beat.beatId);
      const sceneDurationSec = normalizeReportDuration(beat.sceneDurationSec);
      const startSec = Number(beatCursor.toFixed(3));
      const endSec = Number((beatCursor + sceneDurationSec).toFixed(3));
      beatCursor = endSec;
      return {
        id: beat.beatId,
        startSec,
        endSec,
        sceneDurationSec,
        narration: {
          text: beat.narrationText,
          voice: beat.narrationVoice,
          provider: beat.narrationProvider,
          path: beat.narrationPath,
          sourcePath: beat.narrationSourcePath,
          durationSec: beat.narrationDurationSec,
          sceneDurationSec,
          status: beat.narrationStatus,
          error: beat.narrationError,
          cachePath: beat.narrationCachePath,
          cacheKey: beat.narrationCacheKey,
          metadataPath: beat.narrationMetadataPath,
          freshness: beat.narrationFreshness,
        },
        backdrop: {
          prompt: beat.backdropPrompt,
          provider: beat.backdropProvider,
          path: beat.backdropPath,
          sourcePath: beat.backdropSourcePath,
          status: beat.backdropStatus,
          error: beat.backdropError,
          cachePath: beat.backdropCachePath,
          cacheKey: beat.backdropCacheKey,
          metadataPath: beat.backdropMetadataPath,
          freshness: beat.backdropFreshness,
        },
        video: {
          prompt: beat.videoPrompt,
          provider: beat.videoProvider,
          path: beat.videoPath,
          sourcePath: beat.videoSourcePath,
          status: beat.videoStatus,
          jobId: beat.videoJobId,
          error: beat.videoError,
          cachePath: beat.videoCachePath,
          cacheKey: beat.videoCacheKey,
          metadataPath: beat.videoMetadataPath,
          freshness: beat.videoFreshness,
        },
        music: {
          prompt: beat.musicPrompt,
          provider: beat.musicProvider,
          path: beat.musicPath,
          sourcePath: beat.musicSourcePath,
          durationSec: beat.musicDurationSec,
          status: beat.musicStatus,
          jobId: beat.musicJobId,
          error: beat.musicError,
          cachePath: beat.musicCachePath,
          cacheKey: beat.musicCacheKey,
          metadataPath: beat.musicMetadataPath,
          freshness: beat.musicFreshness,
        },
        composition,
        narrationPath: beat.narrationPath,
        narrationDurationSec: beat.narrationDurationSec,
        backdropPath: beat.backdropPath,
        videoPath: beat.videoPath,
        musicPath: beat.musicPath,
        compositionPath: composition.path,
        narrationStatus: beat.narrationStatus,
        backdropStatus: beat.backdropStatus,
        videoStatus: beat.videoStatus,
        videoJobId: beat.videoJobId,
        musicStatus: beat.musicStatus,
        musicJobId: beat.musicJobId,
        narrationError: beat.narrationError,
        backdropError: beat.backdropError,
        videoError: beat.videoError,
        musicError: beat.musicError,
      };
    }),
    beatSummary: result.beatSummary ?? summarizeBuildBeats(projectDir, result.beats),
    jobs: (result.jobs ?? []).map((job) => ({
      id: job.id,
      jobType: job.jobType,
      status: job.status,
      provider: job.provider,
      providerTaskId: job.providerTaskId,
      providerTaskType: job.providerTaskType,
      beatId: job.beatId,
      outputPath: job.outputPath,
      cachePath: job.cachePath,
      cacheKey: job.cacheKey,
      canonicalPath: job.canonicalPath,
      metadataPath: job.metadataPath,
      retryWith: job.retryWith,
    })),
    outputPath: result.outputPath,
    sceneRepair: result.sceneRepair ?? skippedSceneRepairSummary(),
    stageReports: result.stageReports,
    warnings: result.warnings ?? [],
    retryWith: result.retryWith ?? [],
    totalLatencyMs: result.totalLatencyMs,
  };
}

function normalizeReportDuration(value: number | undefined): number {
  return Number((value ?? 0).toFixed(3));
}

type BuildReportCompositionStatus = "exists" | "needs-author" | "skipped" | "failed";

function buildReportComposition(
  projectDir: string,
  result: SceneBuildResult,
  beatId: string
): {
  path: string;
  exists: boolean;
  status: BuildReportCompositionStatus;
} {
  const path = `compositions/scene-${beatId}.html`;
  const exists = existsSync(join(projectDir, path));
  if (result.stageReports?.compose.status === "failed") return { path, exists, status: "failed" };
  if (result.phase === "needs-author" && !exists) return { path, exists, status: "needs-author" };
  if (exists) return { path, exists, status: "exists" };
  if (result.stageReports?.compose.status === "skipped") return { path, exists, status: "skipped" };
  return { path, exists, status: "needs-author" };
}

function buildWorkflowStatus(result: SceneBuildResult): BuildWorkflowStatus {
  if (!result.success || result.phase === "failed") return "failed";
  if (result.phase === "pending-jobs") return "running";
  if (result.phase === "needs-author") return "needs-author";
  if (result.phase === "done") return "done";
  return "ready";
}

function buildCurrentStage(result: SceneBuildResult): BuildCurrentStage {
  const reports = result.stageReports;
  if (reports?.assets.status === "pending-jobs" || reports?.assets.status === "failed")
    return "assets";
  if (reports?.compose.status === "needs-author" || reports?.compose.status === "failed")
    return "compose";
  if (reports?.sync.status === "failed") return "sync";
  if (reports?.render.status === "failed") return "render";

  switch (result.phase) {
    case "pending-jobs":
      return "assets";
    case "assets-only":
      return "transcript";
    case "transcript-only":
    case "needs-author":
      return "compose";
    case "compose-only":
      return "sync";
    case "sync-only":
      return "render";
    case "done":
    case "render-only":
      return "done";
    case "failed":
      return result.selectedStage && result.selectedStage !== "all"
        ? result.selectedStage
        : "assets";
  }
}

function summarizeBuildBeats(projectDir: string, beats: BeatBuildOutcome[]): BuildBeatSummary {
  const needsAuthor: string[] = [];
  let assetsReady = 0;
  let compositionsReady = 0;

  for (const beat of beats) {
    if (beatAssetsReady(beat)) assetsReady += 1;
    const compositionPath = join(projectDir, "compositions", `scene-${beat.beatId}.html`);
    if (existsSync(compositionPath)) {
      compositionsReady += 1;
    } else {
      needsAuthor.push(beat.beatId);
    }
  }

  return {
    total: beats.length,
    assetsReady,
    compositionsReady,
    needsAuthor,
  };
}

function beatAssetsReady(beat: BeatBuildOutcome): boolean {
  return [beat.narrationStatus, beat.backdropStatus, beat.videoStatus, beat.musicStatus].every(
    (status) => status !== "pending" && status !== "failed"
  );
}

function rootSyncBeatsFromOutcomes(
  beats: Beat[],
  outcomes: BeatBuildOutcome[]
): RootSyncBeatInput[] {
  return beats.map((beat) => {
    const outcome = outcomes.find((item) => item.beatId === beat.id);
    return {
      id: beat.id,
      duration: beat.duration,
      narrationPath: outcome?.narrationPath,
      musicPath: outcome?.musicPath,
      sceneDurationSec:
        outcome?.narrationDurationSec !== undefined || outcome?.sceneDurationSec !== beat.duration
          ? outcome?.sceneDurationSec
          : undefined,
    };
  });
}

/**
 * Warnings and next actions for clips the build's check flagged. Looking at
 * a beat's takes is free; making the clip again is a paid build, so it asks
 * first.
 */
function clipFindings(beats: BeatBuildOutcome[], projectDir: string): { warnings: string[]; actions: ReviewAction[] } {
  const warnings: string[] = [];
  const actions: ReviewAction[] = [];
  for (const beat of beats) {
    const issues = beat.videoCheck?.issues ?? [];
    if (issues.length === 0) continue;
    const reason = issues.map((issue) => issue.message).join(" ");
    const codes = [...new Set(issues.map((issue) => issue.code))];
    warnings.push(`Beat "${beat.beatId}" clip: ${reason}`);
    actions.push(
      {
        id: `clip-takes-${beat.beatId}`,
        kind: "command",
        label: `See beat ${beat.beatId}'s video takes`,
        command: `vibe take list --project ${projectDir} --beat ${beat.beatId} --kind video --json`,
        fixOwner: "host-agent",
        costTier: "free",
        safeToAutoRun: true,
        requiresConfirmation: false,
        reason,
        sourceIssueCodes: codes,
      },
      {
        id: `clip-redo-${beat.beatId}`,
        kind: "agent",
        label: `Replace beat ${beat.beatId}'s clip`,
        agentPrompt:
          `Beat "${beat.beatId}"'s clip: ${reason} ` +
          `Make another take from the same keyframe (vibe build ${projectDir} --beat ${beat.beatId} --stage assets --force video --dry-run, then without --dry-run), ` +
          `promote a better take (vibe take promote <take-id>), or revise the beat's video cue ` +
          `(vibe storyboard set ${projectDir} ${beat.beatId} video "<prompt>") first.`,
        fixOwner: "host-agent",
        costTier: "very-high",
        safeToAutoRun: false,
        requiresConfirmation: true,
        reason,
        sourceIssueCodes: codes,
      }
    );
  }
  return { warnings, actions };
}

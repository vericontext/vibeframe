/**
 * @module ai-video
 * @description Video generation, status, cancel, and extension on the video
 * job contract. Powers the manifest tools `generate_video`,
 * `generate_video_cancel`, `generate_video_extend`, and job refreshes in
 * `vibe status`; every provider goes through `VideoGenerator`, so nothing
 * here branches on provider names.
 *
 * @see docs/models.md for AI model configuration
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  isProviderError,
  recordUsage,
  waitForVideoJob,
  type MediaReference,
  type ProviderErrorKind,
  type VideoContinuation,
  type VideoGenerator,
  type VideoJob,
  type VideoJobState,
  type VideoRequest,
  type VideoUsage,
} from "@vibeframe/ai-providers";
import { resolveProvider } from "../utils/provider-resolver.js";
import { withTake, type TakeContext, type TakeOutcome } from "../takes/record.js";
import { realRunCost } from "./_shared/video-cost.js";
import { lookupCostEstimateUpperBound } from "./output.js";
import { ApiKeyError } from "../utils/api-key.js";
import { videoModelFlag, videoModelSpec } from "../utils/model-lifecycle.js";
import {
  fileToUrlOrDataUri,
  jobFromTaskId,
  openVideoGenerator,
  videoImageInput,
} from "./_shared/video-jobs.js";

/** How long a waiting call polls before handing back the job to check later. */
const WAIT_TIMEOUT_MS = 15 * 60_000;

/** Write a downloaded video to `output` (relative to cwd), creating its directory. */
async function saveOutput(output: string, bytes: Uint8Array): Promise<string> {
  const outputPath = resolve(process.cwd(), output);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, bytes);
  return outputPath;
}

/** A failed result from a thrown error, keeping the provider error kind. */
function failure(error: unknown, prefix: string): { success: false; error: string; errorKind?: ProviderErrorKind } {
  // A missing key is not a provider failure; the caller reports it as API_KEY_MISSING.
  if (error instanceof ApiKeyError) throw error;
  if (isProviderError(error)) return { success: false, error: error.message, errorKind: error.kind };
  return { success: false, error: `${prefix}: ${error instanceof Error ? error.message : String(error)}` };
}

/**
 * Wait for a job (or read it once), then download the video when asked.
 * With `recordUsage`, a charge the provider reports for the finished job is
 * metered: set it only where this call is the first to see the job finish
 * (right after submitting it), never on a later status read.
 */
async function settle(
  generator: VideoGenerator,
  job: VideoJob,
  opts: {
    wait: boolean;
    waitTimeoutMs?: number;
    output?: string;
    onProgress?: (state: VideoJobState) => void;
    recordUsage?: boolean;
  }
): Promise<{ state: VideoJobState; outputPath?: string }> {
  const state = opts.wait
    ? await waitForVideoJob(generator, job, { timeoutMs: opts.waitTimeoutMs ?? WAIT_TIMEOUT_MS, onProgress: opts.onProgress })
    : await generator.getVideoJob(job);
  if (opts.recordUsage && state.usage) recordUsage(state.usage);
  const outputPath =
    opts.output && state.status === "completed"
      ? await saveOutput(opts.output, await generator.downloadVideo(job, state))
      : undefined;
  return { state, outputPath };
}

// ============================================================================
// Video Generation
// ============================================================================

export interface VideoGenerateOptions {
  prompt: string;
  /** Default: the configured or first available video provider. */
  provider?: "grok" | "runway" | "kling" | "seedance" | "omni";
  image?: string;
  /** Ending frame for providers that interpolate between two frames. */
  endImage?: string;
  refImages?: string[];
  refVideos?: string[];
  refAudio?: string[];
  duration?: number;
  ratio?: string;
  seed?: number;
  mode?: string;
  negative?: string;
  resolution?: string;
  runwayModel?: string;
  seedanceModel?: string;
  grokModel?: string;
  klingModel?: string;
  generateAudio?: boolean;
  output?: string;
  wait?: boolean;
  /** How long a waiting call polls before handing the job back. Default 15 minutes. */
  waitTimeoutMs?: number;
  apiKey?: string;
  /**
   * Called as soon as the provider accepts the job, before waiting, so the
   * caller can record it: a crash or timeout mid-wait then leaves a job that
   * can still be polled and downloaded.
   */
  onSubmitted?: (job: VideoJob) => void | Promise<void>;
  /** Called after every poll while waiting. */
  onProgress?: (state: VideoJobState) => void;
  /** Who is asking, for the take this generation records. */
  take?: TakeContext;
}

export interface VideoGenerateResult {
  success: boolean;
  taskId?: string;
  /** The provider job handle; store it to poll, cancel, or extend later. */
  job?: VideoJob;
  status?: string;
  videoUrl?: string;
  duration?: number;
  outputPath?: string;
  provider?: string;
  /**
   * The provider recorded the job's billed usage (`recordUsage`) when it
   * accepted it, so callers report the metered cost instead of an estimate.
   */
  metered?: boolean;
  error?: string;
  errorKind?: ProviderErrorKind;
  /** The take this generation recorded (see takes/take.ts). */
  takeId?: string;
  /** Why the take could not be written; the generation itself succeeded or failed on its own. */
  takeError?: string;
}

/** The take a finished video call leaves: completed, submitted (still running), or failed after the provider took it. */
function videoOutcome(
  result: { success: boolean; job?: VideoJob; status?: string; outputPath?: string; provider?: string; error?: string; errorKind?: ProviderErrorKind },
  provider: string,
  fallback: () => { usd: number; basis: "estimate" | "upper-bound" },
): TakeOutcome {
  const status = result.status === "completed" ? "completed" : result.success ? "submitted" : "failed";
  return {
    reached: result.job !== undefined,
    status,
    provider: result.job?.provider ?? result.provider ?? provider,
    model: result.job?.model,
    session: result.job,
    outputs: result.outputPath ? [result.outputPath] : [],
    ...(status === "failed" ? { error: { message: result.error ?? "Video generation failed", ...(result.errorKind ? { kind: result.errorKind } : {}) } } : {}),
    // Providers do not bill a failed job unless they report a charge, which is
    // metered and priced instead; without one the failure cost nothing.
    fallbackCost: status === "failed" ? () => ({ usd: 0, basis: "estimate" }) : fallback,
  };
}

function videoFallbackCost(provider: string, options: { duration?: number; resolution?: string; ratio?: string; seedanceModel?: string; refVideos?: string[] }) {
  return () => {
    const cost = realRunCost(provider, {
      duration: options.duration !== undefined ? String(options.duration) : undefined,
      resolution: options.resolution,
      ratio: options.ratio,
      seedanceModel: options.seedanceModel,
      refVideos: options.refVideos,
    });
    return { usd: cost.costUsd, basis: provider === "seedance" ? ("estimate" as const) : ("upper-bound" as const) };
  };
}

/** Generate a video and record its take. */
export async function executeVideoGenerate(options: VideoGenerateOptions): Promise<VideoGenerateResult> {
  const provider = (options.provider ?? resolveProvider("video")?.name ?? "seedance").toLowerCase();
  const inputs = [
    ...(options.image ? [{ role: "image" as const, path: options.image }] : []),
    ...(options.endImage ? [{ role: "end-image" as const, path: options.endImage }] : []),
    ...(options.refImages ?? []).map((path) => ({ role: "reference-image" as const, path })),
    ...(options.refVideos ?? []).map((path) => ({ role: "reference-video" as const, path })),
    ...(options.refAudio ?? []).map((path) => ({ role: "reference-audio" as const, path })),
  ];
  return withTake(
    options.take ?? { via: "cli", command: "generate video" },
    {
      kind: "video",
      operation: "generate",
      prompt: options.prompt,
      params: {
        duration: options.duration,
        ratio: options.ratio,
        resolution: options.resolution,
        seed: options.seed,
        mode: options.mode,
        negative: options.negative,
        generateAudio: options.generateAudio,
        // The provider that runs picks its own flag: the CLI passes every
        // provider's flag default (--runway-model gen4.5) whichever one runs.
        model: videoModelSpec(provider, options)?.id ?? videoModelFlag(provider, options),
      },
      inputs,
    },
    () => runVideoGenerate({ ...options, provider: provider as VideoGenerateOptions["provider"] }),
    (result) => videoOutcome(result, provider, videoFallbackCost(provider, options)),
  );
}

async function runVideoGenerate(options: VideoGenerateOptions): Promise<VideoGenerateResult> {
  const provider = (options.provider ?? resolveProvider("video")?.name ?? "seedance").toLowerCase();
  try {
    const generator = await openVideoGenerator(provider, options.apiKey);
    // A provider that meters its submissions records what the job billed.
    let metered = typeof generator.usageFor === "function";
    const references: MediaReference[] = [];
    for (const [kind, paths, mime] of [
      ["image", options.refImages, "image/png"],
      ["video", options.refVideos, "video/mp4"],
      ["audio", options.refAudio, "audio/mpeg"],
    ] as const) {
      for (const sourcePath of paths ?? []) {
        references.push({ kind, url: await fileToUrlOrDataUri(sourcePath, mime), sourcePath });
      }
    }
    const request: VideoRequest = {
      prompt: options.prompt,
      // An unknown alias goes to the provider as given, which refuses it
      // (invalid-request) instead of silently running its default model.
      model: videoModelSpec(provider, options)?.id ?? videoModelFlag(provider, options),
      durationSec: options.duration ?? 5,
      aspectRatio: (options.ratio ?? "16:9") as VideoRequest["aspectRatio"],
      resolution: options.resolution,
      image: options.image ? await videoImageInput(generator, options.image) : undefined,
      lastFrame: options.endImage ? await videoImageInput(generator, options.endImage) : undefined,
      references: references.length > 0 ? references : undefined,
      negativePrompt: options.negative,
      seed: options.seed,
      generateAudio: options.generateAudio,
      providerOptions: options.mode ? { mode: options.mode } : undefined,
    };

    const job = await generator.submitVideo(request);
    await options.onSubmitted?.(job);
    if (options.wait === false) {
      return { success: true, taskId: job.id, job, status: "processing", provider, metered };
    }
    let settled: Awaited<ReturnType<typeof settle>>;
    try {
      settled = await settle(generator, job, {
        wait: true,
        waitTimeoutMs: options.waitTimeoutMs,
        output: options.output,
        onProgress: options.onProgress,
        recordUsage: true,
      });
    } catch (error) {
      // Running out of wait time is not a failure: the job may still finish.
      if (isProviderError(error) && error.kind === "timeout") {
        return { success: true, taskId: job.id, job, status: "processing", provider, metered };
      }
      throw error;
    }
    const { state, outputPath } = settled;
    // A provider that reports the finished job's charge was metered just now.
    if (state.usage) metered = true;
    if (state.status !== "completed") {
      return {
        success: false,
        taskId: job.id,
        job,
        provider,
        metered,
        status: state.status,
        error: state.error?.message ?? `${provider} generation ${state.status}`,
        errorKind: state.error?.kind,
      };
    }
    return {
      success: true,
      taskId: job.id,
      job,
      status: "completed",
      videoUrl: state.videoUrl,
      duration: state.durationSec,
      outputPath,
      provider,
      metered,
    };
  } catch (error) {
    return { ...failure(error, "Video generation failed"), provider };
  }
}

// ============================================================================
// Video Status
// ============================================================================

export interface VideoStatusOptions {
  taskId: string;
  provider?: string;
  /** The stored job handle; preferred over `taskId` + `taskType`. */
  job?: VideoJob;
  /** Kling task type, for a bare task ID. */
  taskType?: "text2video" | "image2video";
  wait?: boolean;
  output?: string;
  apiKey?: string;
}

export interface VideoStatusResult {
  success: boolean;
  taskId?: string;
  status?: string;
  progress?: number;
  videoUrl?: string;
  duration?: number;
  outputPath?: string;
  error?: string;
  errorKind?: ProviderErrorKind;
  /** What the provider says the job charged, on a terminal job that reports it. Not metered here. */
  usage?: VideoUsage;
}

export async function executeVideoStatus(options: VideoStatusOptions): Promise<VideoStatusResult> {
  const job =
    options.job ?? jobFromTaskId(options.provider ?? "runway", options.taskId, { taskType: options.taskType });
  try {
    const generator = await openVideoGenerator(job.provider, options.apiKey);
    const { state, outputPath } = await settle(generator, job, { wait: options.wait ?? false, output: options.output });
    return {
      success: true,
      taskId: job.id,
      status: state.status,
      progress: state.progress,
      videoUrl: state.videoUrl,
      duration: state.durationSec,
      outputPath,
      error: state.error?.message,
      errorKind: state.error?.kind,
      usage: state.usage,
    };
  } catch (error) {
    return failure(error, "Status check failed");
  }
}

// ============================================================================
// Video Cancel
// ============================================================================

export interface VideoCancelOptions {
  taskId: string;
  /** Default: runway. */
  provider?: string;
  job?: VideoJob;
  apiKey?: string;
}

export interface VideoCancelResult {
  success: boolean;
  error?: string;
  errorKind?: ProviderErrorKind;
}

export async function executeVideoCancel(options: VideoCancelOptions): Promise<VideoCancelResult> {
  const job = options.job ?? jobFromTaskId(options.provider ?? "runway", options.taskId);
  try {
    const generator = await openVideoGenerator(job.provider, options.apiKey);
    if (!generator.cancelVideoJob) {
      return { success: false, error: `${job.provider} has no cancel API.`, errorKind: "unsupported" };
    }
    await generator.cancelVideoJob(job);
    return { success: true };
  } catch (error) {
    return failure(error, "Cancel failed");
  }
}

// ============================================================================
// Video Extend
// ============================================================================

export interface VideoExtendOptions {
  /** The task ID of the video to extend. */
  videoId: string;
  /** Default: kling. */
  provider?: string;
  job?: VideoJob;
  prompt?: string;
  duration?: number;
  negative?: string;
  output?: string;
  wait?: boolean;
  apiKey?: string;
  /** Who is asking, and the take being extended, for the take this records. */
  take?: TakeContext;
}

export interface VideoExtendResult {
  success: boolean;
  taskId?: string;
  job?: VideoJob;
  status?: string;
  videoUrl?: string;
  duration?: number;
  outputPath?: string;
  /** The provider reported the extension's charge, which was metered. */
  metered?: boolean;
  error?: string;
  errorKind?: ProviderErrorKind;
  takeId?: string;
  takeError?: string;
}

/** Extend a video and record its take. */
export async function executeVideoExtend(options: VideoExtendOptions): Promise<VideoExtendResult> {
  return executeVideoContinue({ ...options, continuation: "extend" });
}

export interface VideoContinueOptions extends VideoExtendOptions {
  continuation: VideoContinuation;
}

/**
 * Continue an earlier job (extend it or edit it) and record the new take.
 * The provider decides whether it can; one that cannot refuses with
 * `unsupported` before anything is billed.
 */
export async function executeVideoContinue(options: VideoContinueOptions): Promise<VideoExtendResult> {
  const provider = (options.job?.provider ?? options.provider ?? "kling").toLowerCase();
  return withTake(
    options.take ?? { via: "cli", command: "generate video-extend" },
    {
      kind: "video",
      operation: options.continuation,
      prompt: options.prompt ?? "",
      params: { duration: options.duration, negative: options.negative, source: options.job?.id ?? options.videoId },
      inputs: [],
    },
    () => runVideoContinue(options),
    (result) =>
      videoOutcome(result, provider, () => ({ usd: lookupCostEstimateUpperBound("generate video-extend"), basis: "upper-bound" })),
  );
}

async function runVideoContinue(options: VideoContinueOptions): Promise<VideoExtendResult> {
  const source = options.job ?? jobFromTaskId(options.provider ?? "kling", options.videoId);
  const verb = options.continuation === "extend" ? "extension" : "edit";
  try {
    const generator = await openVideoGenerator(source.provider, options.apiKey);
    const job = await generator.submitVideo({
      prompt: options.prompt ?? "",
      durationSec: options.duration,
      negativePrompt: options.negative,
      from: { job: source, kind: options.continuation },
    });
    if (options.wait === false) return { success: true, taskId: job.id, job, status: "processing" };
    const { state, outputPath } = await settle(generator, job, { wait: true, output: options.output, recordUsage: true });
    const metered = state.usage !== undefined;
    if (state.status !== "completed") {
      return {
        success: false,
        taskId: job.id,
        job,
        metered,
        status: state.status,
        error: state.error?.message ?? `${source.provider} ${verb} ${state.status}`,
        errorKind: state.error?.kind,
      };
    }
    return {
      success: true,
      taskId: job.id,
      job,
      status: "completed",
      videoUrl: state.videoUrl,
      duration: state.durationSec,
      outputPath,
      metered,
    };
  } catch (error) {
    return failure(error, `Video ${verb} failed`);
  }
}

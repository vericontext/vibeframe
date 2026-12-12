import type { AIProvider, AICapability, ProviderConfig } from "../interface/types.js";
import type { VideoContinuation, VideoDownload, VideoGenerator, VideoJob, VideoJobState, VideoRequest } from "../video/contract.js";
import { ProviderError, classifyProviderError } from "../shared/errors.js";
import { fetchDeclaredBytes, providerRequest } from "../shared/http.js";
import { resolveVideoModel } from "../video/models.js";

/**
 * Runway model versions
 * - gen4.5: Latest flagship model (text-to-video + image-to-video, 12 credits/sec)
 * - gen4_turbo: Previous model (image-to-video only)
 */
export type RunwayModel = "gen4_turbo" | "gen4.5";

interface RunwayTaskResponse {
  id: string;
  name?: string;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "THROTTLED";
  createdAt?: string;
  progress?: number;
  output?: string[];
  failure?: string;
  failureCode?: string;
  /** What the task charged; 1 credit = $0.01 (docs). */
  cost?: { credits?: number };
}

/** Runway credits are a cent each (docs). */
const USD_PER_CREDIT = 0.01;

const RATIOS: Record<string, string> = {
  "16:9": "1280:720",
  "9:16": "720:1280",
  "1:1": "960:960",
};

const STATUS: Record<RunwayTaskResponse["status"], VideoJobState["status"]> = {
  PENDING: "pending",
  RUNNING: "processing",
  SUCCEEDED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
  // THROTTLED means queued behind the account's concurrency limit; the
  // task starts on its own, so keep polling.
  THROTTLED: "pending",
};

/**
 * Runway video provider (Gen-4.5 text- and image-to-video), implementing
 * the `VideoGenerator` contract.
 */
export class RunwayProvider implements AIProvider, VideoGenerator {
  id = "runway";
  name = "Runway";
  description = "Professional AI video generation with Gen-4.5";
  capabilities: AICapability[] = ["text-to-video", "image-to-video"];
  iconUrl = "/icons/runway.svg";
  isAvailable = true;
  readonly imageInput = "either" as const;

  continuations(): readonly VideoContinuation[] {
    return [];
  }

  private static readonly API_VERSION = "2024-11-06";
  private apiKey?: string;
  private baseUrl = "https://api.dev.runwayml.com/v1";

  async initialize(config: ProviderConfig): Promise<void> {
    this.apiKey = config.apiKey;
    if (config.baseUrl) {
      this.baseUrl = config.baseUrl;
    }
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  // ── VideoGenerator ────────────────────────────────────────────────────

  async submitVideo(request: VideoRequest): Promise<VideoJob> {
    const apiKey = this.requireKey();
    if (request.from) {
      throw new ProviderError({
        kind: "unsupported",
        provider: this.id,
        message: `Runway cannot ${request.from.kind} an earlier video.`,
      });
    }
    const model = resolveVideoModel(this.id, request.model).id as RunwayModel;
    const hasImage = !!request.image;
    const ratio = RATIOS[request.aspectRatio ?? "16:9"];
    if (!ratio) {
      throw this.invalid(`Runway does not support aspect ratio ${request.aspectRatio}. Use 16:9, 9:16, or 1:1 with an image.`);
    }
    // gen4_turbo requires an image; gen4.5 supports text-to-video.
    if (!hasImage && model !== "gen4.5") {
      throw this.invalid(`Runway ${model} requires an input image. Use -i <image> or switch to gen4.5 for text-to-video.`);
    }
    // Gen-4.5 text-to-video only renders 1280:720 and 720:1280; square
    // output needs an input image.
    if (!hasImage && ratio === RATIOS["1:1"]) {
      throw this.invalid(
        "Runway text-to-video supports 16:9 and 9:16 only. Use 16:9 or 9:16, or pass an image (-i) for square output."
      );
    }

    const body: Record<string, unknown> = {
      model,
      promptText: request.prompt,
      ratio,
      duration: this.clampDuration(request.durationSec, model),
    };
    if (hasImage) body.promptImage = request.image;
    if (request.seed !== undefined) body.seed = request.seed;

    const endpoint = hasImage ? "image_to_video" : "text_to_video";
    const response = await providerRequest(this.id, `${this.baseUrl}/${endpoint}`, {
      method: "POST",
      headers: { ...this.headers(apiKey), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as { id: string };
    return { provider: this.id, id: data.id, model, submittedAt: new Date().toISOString() };
  }

  async getVideoJob(job: VideoJob): Promise<VideoJobState> {
    const apiKey = this.requireKey();
    const response = await providerRequest(this.id, `${this.baseUrl}/tasks/${job.id}`, {
      headers: this.headers(apiKey),
    });
    const task = (await response.json()) as RunwayTaskResponse;
    const state: VideoJobState = {
      status: STATUS[task.status] ?? "pending",
      // Runway reports progress as a 0-1 fraction; the contract uses 0-100.
      progress: typeof task.progress === "number" ? Math.round(task.progress * 100) : undefined,
    };
    if (task.status === "SUCCEEDED" && task.output?.length) {
      state.videoUrl = task.output[0];
    }
    if (task.status === "FAILED") {
      // failureCode tells callers whether a retry can help: SAFETY.INPUT.*
      // never succeeds on retry (and is billed), INTERNAL.* may.
      const reason = task.failure || "Generation failed";
      state.error = classifyProviderError({
        provider: this.id,
        code: task.failureCode,
        message: task.failureCode ? `${reason} (${task.failureCode})` : reason,
      }).toJSON();
    }
    // A failed task can be billed too (SAFETY.INPUT.*), so the charge is read on any terminal task.
    const credits = task.cost?.credits;
    if (typeof credits === "number" && Number.isFinite(credits) && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(task.status)) {
      state.usage = {
        provider: this.id,
        kind: "video",
        model: job.model,
        amount: { unit: "usd", amount: Number((credits * USD_PER_CREDIT).toFixed(6)) },
      };
    }
    return state;
  }

  /**
   * Cancel a pending or running task. Runway documents cancellation as
   * `DELETE /v1/tasks/{id}` (there is no `/cancel` route).
   */
  async cancelVideoJob(job: VideoJob): Promise<void> {
    const apiKey = this.requireKey();
    await providerRequest(this.id, `${this.baseUrl}/tasks/${job.id}`, {
      method: "DELETE",
      headers: this.headers(apiKey),
    });
  }

  async downloadVideo(job: VideoJob, state: VideoJobState): Promise<Uint8Array> {
    return (await this.fetchVideo(job, state)).bytes;
  }

  async fetchVideo(_job: VideoJob, state: VideoJobState): Promise<VideoDownload> {
    if (!state.videoUrl) {
      throw new ProviderError({ kind: "not-found", provider: this.id, message: "Runway job has no video to download." });
    }
    return fetchDeclaredBytes(this.id, state.videoUrl);
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  private requireKey(): string {
    if (!this.apiKey) {
      throw new ProviderError({
        kind: "auth",
        provider: this.id,
        message: "Runway API key not configured. Set RUNWAY_API_SECRET environment variable.",
      });
    }
    return this.apiKey;
  }

  private headers(apiKey: string): Record<string, string> {
    return { Authorization: `Bearer ${apiKey}`, "X-Runway-Version": RunwayProvider.API_VERSION };
  }

  private invalid(message: string): ProviderError {
    return new ProviderError({ kind: "invalid-request", provider: this.id, message });
  }

  /**
   * Clamp duration to valid range for the given model
   */
  private clampDuration(duration: number | undefined, model: RunwayModel): number {
    if (model === "gen4.5") {
      // gen4.5 supports 2-10 seconds (integer)
      const d = duration ?? 5;
      return Math.max(2, Math.min(10, Math.round(d)));
    }
    // gen4_turbo supports 5 or 10
    return duration === 10 ? 10 : 5;
  }
}

export const runwayProvider = new RunwayProvider();

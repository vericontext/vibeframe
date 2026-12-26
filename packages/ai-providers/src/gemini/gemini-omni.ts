/**
 * @module gemini/gemini-omni
 *
 * Google Gemini Omni 1.2 Flash (`gemini-omni-1.2-flash`) text- and
 * image-to-video, plus multi-turn edits and extensions. GA since 2026-08-27
 * and Google's replacement for the Veo 3.1 previews, which shut down on
 * 2026-10-22.
 *
 * Omni runs on the Interactions API (`/v1beta/interactions`) with the same
 * `GOOGLE_API_KEY`. Request shape per https://ai.google.dev/gemini-api/docs/omni:
 * `input` is a string or typed items (`{type:"image", data, mime_type}`
 * frames, then `{type:"text", text}`), and `response_format` is
 * `{type:"video", aspect_ratio, resolution, delivery}`.
 *
 * We submit with `background: true` and poll `GET /interactions/{id}`. The
 * background docs only list text models, but Omni accepts it, and the
 * completed interaction's `steps[]` carries the video `uri` (probe,
 * 2026-10-04). The `uri` points at a Files API entry that must reach ACTIVE
 * before it downloads, with the key as a header, never in the URL.
 *
 * Edits and extensions chain with `previous_interaction_id`, so an Omni job
 * handle is also its session handle. VibeFrame sends no duration, so Omni
 * makes its default 10 s clip (1.2 accepts 3-15 s when asked).
 */

import type { ProviderConfig } from "../interface/index.js";
import { defaultModel } from "../catalog/catalog.js";
import type { VideoContinuation, VideoDownload, VideoGenerator, VideoJob, VideoJobState, VideoRequest, VideoUsage } from "../video/contract.js";
import { ProviderError, classifyProviderError } from "../shared/errors.js";
import { fetchDeclaredBytes, providerRequest } from "../shared/http.js";
import { resolveVideoModel } from "../video/models.js";

export const OMNI_MODEL = defaultModel("omni", "video").id;
const API_ROOT = "https://generativelanguage.googleapis.com";

/** Output resolutions Omni accepts; 1080p and 4k are upscaled from 720p. */
export type OmniResolution = "360p" | "720p" | "1080p" | "4k";
const RESOLUTIONS: readonly string[] = ["360p", "720p", "1080p", "4k"];

interface InteractionContent {
  type?: string;
  mime_type?: string;
  data?: string;
  uri?: string;
}

interface InteractionResponse {
  id?: string;
  status?: "in_progress" | "requires_action" | "completed" | "failed" | "cancelled" | string;
  steps?: Array<{ type?: string; content?: InteractionContent[] }>;
  output_video?: InteractionContent;
  error?: { code?: number | string; message?: string; status?: string };
  model?: string;
  /** What the interaction consumed; Omni bills tokens (docs: $1.50 in, $17.50 per 1M video out). */
  usage?: {
    total_input_tokens?: number;
    total_cached_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
  };
}

/**
 * Video tokens Omni emits per second at 720p and below: 57,920 for a 10 s
 * clip (probe, 2026-11-16), matching the docs' "about $0.10/s" at $17.50 per
 * 1M. Omni picks 3-10 s itself, so an estimate takes the 10 s ceiling.
 */
const VIDEO_TOKENS_PER_SECOND = 5_800;
const MAX_CLIP_SECONDS = 10;
/** Allowance for the reasoning tokens Omni bills as output (432 on the probe). */
const THOUGHT_TOKENS = 2_000;
/** Allowance per inline frame. */
const FRAME_TOKENS = 2_000;
/** Resolutions Omni renders natively; 1080p and 4k are upscaled and their token use is not documented. */
const ESTIMATED_RESOLUTIONS: readonly string[] = ["360p", "720p"];

const STATUS: Record<string, VideoJobState["status"]> = {
  in_progress: "processing",
  requires_action: "processing",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

/** The generated video item from a REST interaction response. */
export function findOmniVideo(response: InteractionResponse): InteractionContent | undefined {
  for (const step of response.steps ?? []) {
    if (step.type !== "model_output") continue;
    const video = step.content?.find((c) => c.type === "video");
    if (video) return video;
  }
  return response.output_video;
}

/** `https://.../v1beta/files/abc:download?alt=media` or `files/abc` → `abc`. */
function fileIdFromUri(uri: string): string | undefined {
  return uri.match(/files\/([^/?:]+)/)?.[1];
}

/** A data URI or bare base64 string as an inline image item. */
function inlineImage(ref: string): { type: "image"; data: string; mime_type: string } {
  const m = ref.match(/^data:(.+?);base64,(.*)$/s);
  return m ? { type: "image", mime_type: m[1], data: m[2] } : { type: "image", mime_type: "image/png", data: ref };
}

export class OmniProvider implements VideoGenerator {
  id = "omni";
  /** Frames go inline in the request. */
  readonly imageInput = "data-uri" as const;

  /** Omni continues its own interactions: a follow-up turn extends or revises the video. */
  continuations(job: VideoJob): readonly VideoContinuation[] {
    return job.provider === this.id ? ["extend", "edit"] : [];
  }
  label = "Gemini Omni 1.2 Flash";
  private apiKey?: string;

  async initialize(config: ProviderConfig): Promise<void> {
    this.apiKey = config.apiKey;
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  // ── VideoGenerator ────────────────────────────────────────────────────

  async submitVideo(request: VideoRequest): Promise<VideoJob> {
    const apiKey = this.requireKey();
    const model = resolveVideoModel(this.id, request.model).id;
    const from = request.from;
    if (from && from.job.provider !== this.id) {
      throw new ProviderError({
        kind: "invalid-request",
        provider: this.id,
        message: `Omni can only continue an Omni video, not a ${from.job.provider} job.`,
      });
    }
    if (request.image?.startsWith("http")) {
      throw new ProviderError({
        kind: "invalid-request",
        provider: this.id,
        message: "Omni takes frames inline; pass the image as a data URI, not a URL.",
      });
    }

    const text = from?.kind === "extend" ? `Extend this video from its last frame. ${request.prompt}` : request.prompt;
    const frames = request.image ? [inlineImage(request.image), ...(request.lastFrame ? [inlineImage(request.lastFrame)] : [])] : [];
    const body: Record<string, unknown> = {
      model,
      input: frames.length === 0 ? text : [...frames, { type: "text", text }],
      background: true,
      response_format: {
        type: "video",
        aspect_ratio: request.aspectRatio === "9:16" ? "9:16" : "16:9",
        resolution: RESOLUTIONS.includes(request.resolution ?? "") ? request.resolution : "720p",
        delivery: "uri",
      },
    };
    if (from) body.previous_interaction_id = from.job.id;

    const response = await providerRequest(this.id, `${API_ROOT}/v1beta/interactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
    });
    const created = (await response.json()) as InteractionResponse;
    if (!created.id) {
      throw new ProviderError({ kind: "unconfirmed", provider: this.id, message: "Omni accepted the request without an interaction ID, so it may be running and billed." });
    }
    return { provider: this.id, id: created.id, model, submittedAt: new Date().toISOString() };
  }

  /**
   * The longest clip Omni can return for `request`, in the tokens it bills.
   * A continuation also reads the earlier clip as context, counted as input.
   */
  estimateUsage(request: VideoRequest): VideoUsage {
    const model = resolveVideoModel(this.id, request.model).id;
    const resolution = RESOLUTIONS.includes(request.resolution ?? "") ? request.resolution! : "720p";
    if (!ESTIMATED_RESOLUTIONS.includes(resolution)) {
      throw new ProviderError({
        kind: "unsupported",
        provider: this.id,
        message: `Omni's token use at ${resolution} (upscaled) is not documented, so it cannot be estimated.`,
      });
    }
    const clip = MAX_CLIP_SECONDS * VIDEO_TOKENS_PER_SECOND;
    const frames = request.image ? (request.lastFrame ? 2 : 1) : 0;
    const input = Math.ceil(request.prompt.length / 4) + frames * FRAME_TOKENS + (request.from ? clip : 0);
    return { provider: this.id, kind: "video", model, amount: { unit: "tokens", input, output: clip + THOUGHT_TOKENS } };
  }

  /** The interaction's billed tokens, once it is terminal. Thinking bills as output. */
  private usageOf(interaction: InteractionResponse, job: VideoJob): VideoUsage | undefined {
    const usage = interaction.usage;
    if (!usage || typeof usage.total_output_tokens !== "number") return undefined;
    return {
      provider: this.id,
      kind: "video",
      model: interaction.model ?? job.model,
      amount: {
        unit: "tokens",
        input: usage.total_input_tokens ?? 0,
        output: usage.total_output_tokens + (usage.total_thought_tokens ?? 0),
      },
    };
  }

  async getVideoJob(job: VideoJob): Promise<VideoJobState> {
    const apiKey = this.requireKey();
    const response = await providerRequest(this.id, `${API_ROOT}/v1beta/interactions/${job.id}`, {
      headers: { "x-goog-api-key": apiKey },
    });
    const interaction = (await response.json()) as InteractionResponse;
    const status = STATUS[interaction.status ?? ""] ?? "processing";

    const usage = status === "processing" ? undefined : this.usageOf(interaction, job);
    const billed = usage ? { usage } : {};
    if (status === "failed") {
      const error = interaction.error;
      return {
        ...billed,
        status,
        error: classifyProviderError({
          provider: this.id,
          code: error?.status ?? (error?.code !== undefined ? String(error.code) : undefined),
          message: error?.message ?? "Omni generation failed",
        }).toJSON(),
      };
    }
    if (status !== "completed") return { ...billed, status };

    const video = findOmniVideo(interaction);
    const fileId = video?.uri ? fileIdFromUri(video.uri) : undefined;
    if (!fileId) {
      // Omni's safety filter can finish an interaction with no video.
      return {
        ...billed,
        status: "failed",
        error: new ProviderError({
          kind: "moderation",
          provider: this.id,
          message: "Omni finished without a video; the prompt or frame may have been filtered.",
        }).toJSON(),
      };
    }

    // The interaction is done, but the file may still be processing.
    const file = await providerRequest(this.id, `${API_ROOT}/v1beta/files/${fileId}`, {
      headers: { "x-goog-api-key": apiKey },
    });
    const fileState = ((await file.json()) as { state?: string }).state;
    if (fileState === "PROCESSING") return { status: "processing", progress: 95 };
    if (fileState !== "ACTIVE") {
      return {
        ...billed,
        status: "failed",
        error: new ProviderError({ kind: "provider", provider: this.id, message: `Omni video file ended in state ${fileState}.` }).toJSON(),
      };
    }
    return { ...billed, status: "completed", progress: 100, videoUrl: `${API_ROOT}/download/v1beta/files/${fileId}:download?alt=media` };
  }

  /** Background interactions cancel with `POST /interactions/{id}/cancel`. */
  async cancelVideoJob(job: VideoJob): Promise<void> {
    const apiKey = this.requireKey();
    await providerRequest(this.id, `${API_ROOT}/v1beta/interactions/${job.id}/cancel`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey },
    }, { resend: "always" });
  }

  async downloadVideo(job: VideoJob, state: VideoJobState): Promise<Uint8Array> {
    return (await this.fetchVideo(job, state)).bytes;
  }

  /** The Files API download needs the key as a header. */
  async fetchVideo(_job: VideoJob, state: VideoJobState): Promise<VideoDownload> {
    if (!state.videoUrl) {
      throw new ProviderError({ kind: "not-found", provider: this.id, message: "Omni job has no video to download." });
    }
    return fetchDeclaredBytes(this.id, state.videoUrl, { headers: { "x-goog-api-key": this.requireKey() } });
  }

  private requireKey(): string {
    if (!this.apiKey) {
      throw new ProviderError({ kind: "auth", provider: this.id, message: "GOOGLE_API_KEY not configured for Gemini Omni" });
    }
    return this.apiKey;
  }
}

export const omniProvider = new OmniProvider();

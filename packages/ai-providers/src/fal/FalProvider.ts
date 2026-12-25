import { ApiError, createFalClient, type FalClient } from "@fal-ai/client";
import type {
  AIProvider,
  AICapability,
  ProviderConfig,
  MediaReference,
} from "../interface/types.js";
import { findModel, modelAliases } from "../catalog/catalog.js";
import type { VideoContinuation, VideoDownload, VideoGenerator, VideoJob, VideoJobState, VideoRequest } from "../video/contract.js";
import { ProviderError, classifyProviderError, isProviderError } from "../shared/errors.js";
import { fetchDeclaredBytes, parseErrorBody, providerRequest } from "../shared/http.js";
import { resolveVideoModel } from "../video/models.js";

/**
 * fal.ai endpoints for ByteDance Seedance 2.0.
 *
 * "No API" on the Artificial Analysis leaderboard means there is no
 * direct ByteDance API — fal.ai is the gateway. Both quality and
 * `fast` variants are exposed; the fast tier trades fidelity for
 * latency and cost.
 *
 *   text-to-video         — Artificial Analysis ELO 1270 (#2)
 *   image-to-video        — Artificial Analysis ELO 1347 (#2)
 *
 * Reference: https://artificialanalysis.ai/video/leaderboard/text-to-video
 */
export type SeedanceVariant = "seedance-2.0" | "seedance-2.0-fast" | "seedance-2.5" | "seedance-2.5-flash";

// Endpoint ids match fal.ai's documented JS-client form exactly. They
// don't carry a `fal-ai/` prefix despite the URL slug suggesting one —
// see https://fal.ai/models/bytedance/seedance-2.0/text-to-video.
const ENDPOINT_TEXT_TO_VIDEO: Record<SeedanceVariant, string> = {
  "seedance-2.0":      "bytedance/seedance-2.0/text-to-video",
  "seedance-2.0-fast": "bytedance/seedance-2.0/fast/text-to-video",
  "seedance-2.5":      "bytedance/seedance-2.5/text-to-video",
  "seedance-2.5-flash": "bytedance/seedance-2.5/flash/text-to-video",
};

const ENDPOINT_IMAGE_TO_VIDEO: Record<SeedanceVariant, string> = {
  "seedance-2.0":      "bytedance/seedance-2.0/image-to-video",
  "seedance-2.0-fast": "bytedance/seedance-2.0/fast/image-to-video",
  "seedance-2.5":      "bytedance/seedance-2.5/image-to-video",
  "seedance-2.5-flash": "bytedance/seedance-2.5/flash/image-to-video",
};

const ENDPOINT_REFERENCE_TO_VIDEO: Record<SeedanceVariant, string> = {
  "seedance-2.0":      "bytedance/seedance-2.0/reference-to-video",
  "seedance-2.0-fast": "bytedance/seedance-2.0/fast/reference-to-video",
  "seedance-2.5":      "bytedance/seedance-2.5/reference-to-video",
  "seedance-2.5-flash": "bytedance/seedance-2.5/flash/reference-to-video",
};


/** Longest clip each variant accepts, in seconds (2.0: 4-15, 2.5: 4-30). */
const MAX_DURATION_SEC: Record<SeedanceVariant, number> = {
  "seedance-2.0": 15,
  "seedance-2.0-fast": 15,
  "seedance-2.5": 30,
  "seedance-2.5-flash": 30,
};

/**
 * Resolve a `--seedance-model` alias. `quality` and `2.0` are the default
 * Seedance 2.0, `fast` its cheaper tier, and `2.5` the opt-in Seedance 2.5
 * (30 s clips, about 1.5x the 2.0 price at 720p). Unknown aliases throw.
 */
export function resolveSeedanceVariant(alias?: string): SeedanceVariant {
  const model = findModel("seedance", "video", alias);
  if (model) return model.id as SeedanceVariant;
  throw new Error(`Unknown Seedance model "${alias}". Valid: ${modelAliases("seedance", "video").join(", ")}.`);
}

/** Resolutions Seedance 2.0 accepts. The API rejects everything else. */
const VALID_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
type SeedanceResolution = (typeof VALID_RESOLUTIONS)[number];

/** Aspect ratios Seedance 2.0 accepts. */
const VALID_ASPECTS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "auto"] as const;
type SeedanceAspect = (typeof VALID_ASPECTS)[number];

/**
 * Seedance 2.0 is billed per token on fal.ai, not per second:
 *   cost = (tokens / 1000) × $0.014,  tokens/sec = (width × height × 24) / 1024
 * The "p" in a resolution is the SHORT side (720p 16:9 → 1280×720). The `fast`
 * tier bills ≈ 0.8× standard (and tops out at 720p), and supplying a reference
 * video applies ≈ 0.6× (a 40% discount). Verified against fal's published rates
 * (720p 16:9 = $0.3024/s, 1080p 16:9 = $0.682/s):
 * https://fal.ai/models/bytedance/seedance-2.0/reference-to-video
 */
const SEEDANCE_USD_PER_1K_TOKENS = 0.014;
/** Seedance 2.5 per-1k-token rates on fal (2026-10-04): 480p/720p, and 1080p. */
const SEEDANCE_25_USD_PER_1K_TOKENS = 0.0214;
const SEEDANCE_25_1080P_USD_PER_1K_TOKENS = 0.0234;
const SEEDANCE_FAST_FACTOR = 0.8;
const SEEDANCE_VIDEO_REF_FACTOR = 0.6;
const SEEDANCE_SHORT_SIDE: Record<string, number> = { "480p": 480, "720p": 720, "1080p": 1080 };

/**
 * Estimate the fal.ai charge for a Seedance 2.0 generation from its token-based
 * pricing. Used by `generate video --dry-run` so the previewed `costUsd` is
 * accurate to resolution/ratio/duration/tier instead of a flat cost-tier upper
 * bound. Audio is included at no extra charge, so it is not modelled.
 */
export function estimateSeedanceVideoCostUsd(opts: {
  durationSec: number;
  resolution?: string;
  aspectRatio?: string;
  /** The Seedance model; Seedance 2.0 when unset. */
  variant?: SeedanceVariant;
  hasVideoReference?: boolean;
}): number {
  const shortSide = SEEDANCE_SHORT_SIDE[opts.resolution ?? "720p"] ?? 720;
  const [a, b] = (opts.aspectRatio ?? "16:9").split(":").map(Number);
  const ratioFactor = a > 0 && b > 0 ? Math.max(a, b) / Math.min(a, b) : 16 / 9;
  const longSide = Math.round(shortSide * ratioFactor);
  const tokensPerSecond = (shortSide * longSide * 24) / 1024;
  const variant = opts.variant ?? "seedance-2.0";
  // 2.5 Flash bills at the 2.0 token rate (fal, 2026-12-13: $0.1345/s at
  // 480p, $0.3024/s at 720p), and tops out at 720p.
  const rate =
    variant === "seedance-2.5"
      ? shortSide >= 1080
        ? SEEDANCE_25_1080P_USD_PER_1K_TOKENS
        : SEEDANCE_25_USD_PER_1K_TOKENS
      : SEEDANCE_USD_PER_1K_TOKENS;
  let usdPerSecond = (tokensPerSecond / 1000) * rate;
  if (variant === "seedance-2.0-fast" && shortSide <= 720) usdPerSecond *= SEEDANCE_FAST_FACTOR;
  if (opts.hasVideoReference) usdPerSecond *= SEEDANCE_VIDEO_REF_FACTOR;
  return Number((usdPerSecond * Math.max(0, opts.durationSec)).toFixed(2));
}

/** Shape of the video object Seedance returns. */
interface SeedanceOutput {
  video?: { url?: string; content_type?: string; file_size?: number };
  seed?: number;
}

/**
 * Provider hosting ByteDance Seedance 2.0 via fal.ai.
 *
 * Implements both `text-to-video` and `image-to-video` against the same
 * underlying client. Uses `client.subscribe()` so the call blocks until
 * the queue produces a final URL — avoids exposing the queue lifecycle
 * to the rest of the codebase, which expects synchronous-feeling
 * `generateVideo` semantics like the other providers.
 *
 * `generate_audio` defaults to `true` on the upstream API: Seedance
 * synthesises native sound effects + speech alongside the video, so a
 * narrated scene-render does NOT need our v0.55 ffmpeg audio mux to
 * carry an audio track. Useful when the caller is happy to let the
 * model compose the soundtrack.
 */
/**
 * ByteDance Seedance on fal.ai.
 *
 * Submits through `providerRequest`: fal's client resends a submit up to
 * four times after a 5xx, with no way to turn that off, and each can start a
 * paid job.
 *
 * Runs on fal's queue API (submit, status, result, cancel) rather than the
 * blocking `subscribe`, so a job keeps its request ID from the moment it is
 * accepted and survives the caller crashing mid-wait.
 */
export class FalProvider implements AIProvider, VideoGenerator {
  id = "seedance";
  name = "fal.ai (Seedance 2.0)";
  description = "fal.ai hosting ByteDance Seedance 2.0 — Artificial Analysis #2 on both text-to-video and image-to-video leaderboards";
  capabilities: AICapability[] = ["text-to-video", "image-to-video", "reference-to-video"];
  iconUrl = "/icons/fal.svg";
  isAvailable = true;
  /** Data URIs are uploaded to fal storage on submit. */
  readonly imageInput = "either" as const;

  continuations(): readonly VideoContinuation[] {
    return [];
  }

  private client?: FalClient;
  private apiKey?: string;

  async initialize(config: ProviderConfig): Promise<void> {
    this.apiKey = config.apiKey;
    if (!this.apiKey) return;
    this.client = createFalClient({ credentials: this.apiKey });
  }

  isConfigured(): boolean {
    return !!this.apiKey && !!this.client;
  }

  // ── VideoGenerator ────────────────────────────────────────────────────

  async submitVideo(request: VideoRequest): Promise<VideoJob> {
    const client = this.requireClient();
    if (request.from) {
      throw new ProviderError({
        kind: "unsupported",
        provider: this.id,
        message: `Seedance cannot ${request.from.kind} an earlier video.`,
      });
    }
    const variant = resolveVideoModel(this.id, request.model).id as SeedanceVariant;

    const references = await this.falCall(() => normaliseReferences(request.references, client));
    const hasReferences = references.length > 0;
    const image = !hasReferences && request.image ? await this.falCall(() => toFalUrl(client, request.image!)) : undefined;
    const endpoint = hasReferences
      ? ENDPOINT_REFERENCE_TO_VIDEO[variant]
      : image
        ? ENDPOINT_IMAGE_TO_VIDEO[variant]
        : ENDPOINT_TEXT_TO_VIDEO[variant];

    const input: Record<string, unknown> = {
      prompt: request.prompt,
      aspect_ratio: normaliseAspect(request.aspectRatio),
      resolution: normaliseResolution(request.resolution),
      duration: normaliseDuration(request.durationSec, MAX_DURATION_SEC[variant]),
    };
    if (hasReferences) {
      const grouped = groupReferences(references);
      if (grouped.image_urls.length > 0) input.image_urls = grouped.image_urls;
      if (grouped.video_urls.length > 0) input.video_urls = grouped.video_urls;
      if (grouped.audio_urls.length > 0) input.audio_urls = grouped.audio_urls;
    } else if (image) {
      input.image_url = image;
    }
    // Seedance 2.5's schemas (2.5 and 2.5 Flash) have no negative_prompt or seed.
    if (variant !== "seedance-2.5" && variant !== "seedance-2.5-flash") {
      if (request.negativePrompt) input.negative_prompt = request.negativePrompt;
      if (typeof request.seed === "number") input.seed = request.seed;
    }
    if (typeof request.generateAudio === "boolean") input.generate_audio = request.generateAudio;
    if (typeof request.providerOptions?.endUserId === "string") input.end_user_id = request.providerOptions.endUserId;
    if (!hasReferences && request.lastFrame) {
      input.end_image_url = await this.falCall(() => toFalUrl(client, request.lastFrame!));
    }

    const response = await providerRequest(this.id, `https://queue.fal.run/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Key ${this.apiKey}` },
      body: JSON.stringify(input),
    }, { parseError: (body) => ({ ...parseErrorBody(body), code: falErrorType(body) }) });
    const queued = (await response.json()) as { request_id?: string };
    if (!queued.request_id) {
      throw new ProviderError({ kind: "unconfirmed", provider: this.id, message: "fal accepted the request without a request ID, so it may be running and billed." });
    }
    return {
      provider: this.id,
      id: queued.request_id,
      model: variant,
      submittedAt: new Date().toISOString(),
      meta: { endpoint },
    };
  }

  async getVideoJob(job: VideoJob): Promise<VideoJobState> {
    const client = this.requireClient();
    const endpoint = this.endpointOf(job);
    const status = await this.falCall(() => client.queue.status(endpoint, { requestId: job.id, logs: false }));
    if (status.status === "IN_QUEUE") return { status: "queued" };
    if (status.status === "IN_PROGRESS") return { status: "processing" };

    // fal: a COMPLETED status can still be a failure; check `error` first.
    const failure = status as { error?: string; error_type?: string };
    // A cancelled job also ends COMPLETED, with `error_type: "client_cancelled"` (probe).
    if (failure.error_type === "client_cancelled") return { status: "cancelled" };
    if (failure.error) {
      return { status: "failed", error: classifyProviderError({ provider: this.id, message: failure.error, code: failure.error_type }).toJSON() };
    }
    try {
      const result = await client.queue.result(endpoint, { requestId: job.id });
      const url = (result.data as SeedanceOutput | undefined)?.video?.url;
      if (!url) {
        return {
          status: "failed",
          error: new ProviderError({ kind: "provider", provider: this.id, message: "Seedance finished without a video URL." }).toJSON(),
        };
      }
      return { status: "completed", progress: 100, videoUrl: url };
    } catch (error) {
      // A rejected job (e.g. the 422 likeness filter) surfaces when its
      // result is read: the job failed, the read did not.
      const classified = this.toProviderError(error);
      if (classified.retryable) throw classified;
      return { status: "failed", error: classified.toJSON() };
    }
  }

  /** fal's cancel is best effort: an in-progress job may still finish. */
  async cancelVideoJob(job: VideoJob): Promise<void> {
    const client = this.requireClient();
    await this.falCall(() => client.queue.cancel(this.endpointOf(job), { requestId: job.id }));
  }

  async downloadVideo(job: VideoJob, state: VideoJobState): Promise<Uint8Array> {
    return (await this.fetchVideo(job, state)).bytes;
  }

  async fetchVideo(_job: VideoJob, state: VideoJobState): Promise<VideoDownload> {
    if (!state.videoUrl) {
      throw new ProviderError({ kind: "not-found", provider: this.id, message: "Seedance job has no video to download." });
    }
    return fetchDeclaredBytes(this.id, state.videoUrl);
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  private requireClient(): FalClient {
    if (!this.client) {
      throw new ProviderError({ kind: "auth", provider: this.id, message: "fal.ai API key not configured. Set FAL_API_KEY in .env." });
    }
    return this.client;
  }

  /**
   * The endpoint a job was submitted to. fal's status, result, and cancel
   * URLs are app-level (`bytedance/seedance-2.0/requests/{id}`), so a bare
   * request ID can fall back to its model's text-to-video endpoint.
   */
  private endpointOf(job: VideoJob): string {
    const endpoint = job.meta?.endpoint ?? ENDPOINT_TEXT_TO_VIDEO[job.model as SeedanceVariant];
    if (!endpoint) {
      throw new ProviderError({ kind: "invalid-request", provider: this.id, message: `Seedance job ${job.id} names no known model.` });
    }
    return endpoint;
  }

  /** Run an SDK call, turning its errors into classified `ProviderError`s. */
  private async falCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw this.toProviderError(error);
    }
  }

  private toProviderError(error: unknown): ProviderError {
    if (isProviderError(error)) return error;
    if (error instanceof ApiError) {
      return classifyProviderError({
        provider: this.id,
        status: error.status,
        code: falErrorTypeOf(error.body),
        message: formatFalError(error),
      });
    }
    return new ProviderError({
      kind: "network",
      provider: this.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** fal's documented error `type` (e.g. `content_policy_violation`), the field to branch on. */
function falErrorTypeOf(body: unknown): string | undefined {
  const detail = (body as { detail?: Array<{ type?: string }> | string } | null | undefined)?.detail;
  return Array.isArray(detail) ? detail.find((d) => typeof d.type === "string")?.type : undefined;
}

/** The same field, from the raw text of an error response. */
function falErrorType(body: string): string | undefined {
  try {
    return falErrorTypeOf(JSON.parse(body));
  } catch {
    return undefined;
  }
}

function formatFalError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message];
  const details = falErrorDetails(error);
  if (details) parts.push(details);
  return parts.join(" - ");
}

function falErrorDetails(error: Error): string | undefined {
  const withBody = error as Error & {
    status?: number;
    requestId?: string;
    body?: unknown;
    fieldErrors?: Array<{ loc?: unknown[]; msg?: string; type?: string }>;
  };
  const items: string[] = [];
  if (typeof withBody.status === "number") items.push(`HTTP ${withBody.status}`);
  if (withBody.requestId) items.push(`request ${withBody.requestId}`);
  if (Array.isArray(withBody.fieldErrors) && withBody.fieldErrors.length > 0) {
    items.push(
      withBody.fieldErrors
        .map((fieldError) => {
          const path = Array.isArray(fieldError.loc) ? fieldError.loc.join(".") : "body";
          return `${path}: ${fieldError.msg ?? fieldError.type ?? "invalid"}`;
        })
        .join("; ")
    );
  } else if (withBody.body !== undefined) {
    items.push(safeJson(withBody.body));
  }
  return items.filter(Boolean).join(" - ") || undefined;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * fal takes HTTPS URLs; a data URI (a local file the caller read in) is
 * uploaded to fal storage first, as references already were.
 */
async function toFalUrl(client: FalClient, value: string): Promise<string> {
  if (value.startsWith("http://") || value.startsWith("https://")) return value;
  if (value.startsWith("data:")) return uploadDataUri(client, value);
  throw new ProviderError({
    kind: "invalid-request",
    provider: "seedance",
    message: "Seedance needs an image URL or a data URI.",
  });
}

function isFalFileInput(value: string): boolean {
  return (
    value.startsWith("http://") ||
    value.startsWith("https://") ||
    value.startsWith("data:")
  );
}

async function normaliseReferences(
  input: MediaReference[] | undefined,
  client: FalClient,
): Promise<MediaReference[]> {
  if (!input) return [];
  const references: MediaReference[] = [];
  for (const ref of input) {
    if (!isFalFileInput(ref.url)) continue;
    references.push({
      ...ref,
      url: ref.url.startsWith("data:")
        ? await uploadDataUri(client, ref.url)
        : ref.url,
    });
  }
  return references;
}

async function uploadDataUri(client: FalClient, dataUri: string): Promise<string> {
  const blob = dataUriToBlob(dataUri);
  return client.storage.upload(blob, {
    lifecycle: { expiresIn: "1h" },
  });
}

function dataUriToBlob(dataUri: string): Blob {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUri);
  if (!match) throw new Error("Invalid data URI reference.");
  const mimeType = match[1] || "application/octet-stream";
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  const buffer = isBase64
    ? Buffer.from(payload, "base64")
    : Buffer.from(decodeURIComponent(payload), "utf-8");
  return new Blob([new Uint8Array(buffer)], { type: mimeType });
}

function groupReferences(references: MediaReference[]): {
  image_urls: string[];
  video_urls: string[];
  audio_urls: string[];
} {
  const image_urls: string[] = [];
  const video_urls: string[] = [];
  const audio_urls: string[] = [];
  for (const ref of references) {
    if (ref.kind === "image") image_urls.push(ref.url);
    if (ref.kind === "video") video_urls.push(ref.url);
    if (ref.kind === "audio") audio_urls.push(ref.url);
  }
  return { image_urls, video_urls, audio_urls };
}

function normaliseAspect(value?: string): SeedanceAspect {
  if (!value) return "auto";
  return (VALID_ASPECTS as readonly string[]).includes(value)
    ? (value as SeedanceAspect)
    : "auto";
}

function normaliseResolution(value?: string): SeedanceResolution {
  if (!value) return "720p";
  if ((VALID_RESOLUTIONS as readonly string[]).includes(value)) {
    return value as SeedanceResolution;
  }
  // Map common aliases the CLI surfaces elsewhere.
  if (value === "4k") return "1080p";
  return "720p";
}

/** Seedance takes duration as a string enum ("4".."30") or "auto". */
function normaliseDuration(value: number | undefined, maxSec: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "auto";
  return String(Math.max(4, Math.min(maxSec, Math.round(value))));
}

export const falProvider = new FalProvider();

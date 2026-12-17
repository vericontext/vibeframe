import type { AIProvider, AICapability, ProviderConfig } from "../interface/types.js";
import type { ImageGenerator, ImageRequest, ImageResultSet } from "../image/contract.js";
import { imageMimeOf } from "../image/image-mime.js";
import type { VideoContinuation, VideoDownload, VideoGenerator, VideoJob, VideoJobState, VideoRequest, VideoUsage } from "../video/contract.js";
import { resolveCatalogModel, resolveVideoModel } from "../video/models.js";
import { ProviderError, classifyProviderError } from "../shared/errors.js";
import { fetchDeclaredBytes, providerRequest, sleep } from "../shared/http.js";

/**
 * ImagineArt API (https://platform.imagine.art/docs): one Bearer key,
 * asynchronous generations. Submit returns 202 with a pending generation;
 * poll GET /generations/{id}/status until completed or failed.
 * - imagineart-2.0: text-to-image, prompt + aspect_ratio.
 * - imagineart-frame-1.0: avatar video from a photo and a voice clip
 *   (image_url + audio_url, both public https URLs; prompt optional).
 */
export type ImagineArtImageModel = "imagineart-2.0";
export type ImagineArtVideoModel = "imagineart-frame-1.0";

const IMAGE_ASPECTS = ["1:1", "9:16", "16:9", "4:3", "3:4", "2:3", "3:2", "21:9", "4:5", "5:4"];
const VIDEO_RESOLUTIONS = ["480p", "720p"];
/** Docs: poll images every 3 s, video every 5 s, stop after about 10 minutes. */
const IMAGE_POLL_MS = 3000;
const MAX_POLLS = 200;

interface Generation {
  id: string;
  status: "pending" | "processing" | "completed" | "failed";
  images?: Array<{ url?: string }>;
  videos?: Array<{ url?: string }>;
  error?: string;
}

export class ImagineArtProvider implements AIProvider, ImageGenerator, VideoGenerator {
  id = "imagineart";
  readonly imageProvider = "imagineart";
  readonly imageInput = "url" as const;
  name = "ImagineArt";
  description = "ImagineArt 2.0 images and Frame 1.0 avatar video (photo + voice clip)";
  capabilities: AICapability[] = ["text-to-image", "image-to-video"];
  isAvailable = true;

  private apiKey?: string;
  private baseUrl = "https://api.imagine.art/v1";

  async initialize(config: ProviderConfig): Promise<void> {
    this.apiKey = config.apiKey;
    if (config.baseUrl) this.baseUrl = config.baseUrl.replace(/\/$/, "");
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  continuations(): readonly VideoContinuation[] {
    return [];
  }

  /** imagineart-2.0 is text-to-image only; edits are a separate model. */
  maxEditImages(): number {
    return 0;
  }

  async createImage(request: ImageRequest): Promise<ImageResultSet> {
    const model = resolveCatalogModel(this.id, "image", request.model).id as ImagineArtImageModel;
    if (request.images?.length || request.mask) {
      throw new ProviderError({ kind: "unsupported", provider: this.id, message: "ImagineArt 2.0 here is text-to-image only; it takes no input images or mask." });
    }
    if (request.aspectRatio && !IMAGE_ASPECTS.includes(request.aspectRatio)) {
      throw new ProviderError({ kind: "invalid-request", provider: this.id, message: `ImagineArt 2.0 aspect ratios: ${IMAGE_ASPECTS.join(", ")}; not ${request.aspectRatio}.` });
    }
    const count = Math.max(1, Math.round(request.count ?? 1));
    const images = [];
    for (let i = 0; i < count; i++) {
      const generation = await this.submit("/image/generate", model, {
        prompt: request.prompt,
        ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
      });
      const done = await this.poll(generation.id);
      const url = done.images?.[0]?.url;
      if (!url) throw new ProviderError({ kind: "provider", provider: this.id, message: "ImagineArt completed without an image URL." });
      const { bytes } = await fetchDeclaredBytes(this.id, url);
      images.push({ bytes, mimeType: imageMimeOf(bytes, "image/png") });
    }
    return { images, model };
  }

  async submitVideo(request: VideoRequest): Promise<VideoJob> {
    const model = resolveVideoModel(this.id, request.model).id as ImagineArtVideoModel;
    if (request.from) {
      throw new ProviderError({ kind: "unsupported", provider: this.id, message: "ImagineArt Frame 1.0 cannot extend or edit an earlier video." });
    }
    const audio = request.references?.find((r) => r.kind === "audio")?.url;
    if (!request.image || !audio) {
      throw new ProviderError({
        kind: "invalid-request",
        provider: this.id,
        message: "ImagineArt Frame 1.0 is an avatar model: it needs a photo (image) and a voice clip (an audio reference), both public https URLs.",
      });
    }
    for (const [label, url] of [["image", request.image], ["audio", audio]] as const) {
      if (!/^https:\/\//.test(url)) {
        throw new ProviderError({ kind: "invalid-request", provider: this.id, message: `ImagineArt Frame 1.0 takes the ${label} as a public https URL, not a local file or data URI.` });
      }
    }
    const resolution = VIDEO_RESOLUTIONS.includes(request.resolution ?? "") ? request.resolution! : "720p";
    const generation = await this.submit("/video/generate", model, {
      image_url: request.image,
      audio_url: audio,
      resolution,
      ...(request.prompt ? { prompt: request.prompt.slice(0, 500) } : {}),
    });
    return { provider: this.id, id: generation.id, model, submittedAt: new Date().toISOString() };
  }

  /** Frame bills per second of audio; durationSec is the caller's estimate of the clip. */
  estimateUsage(request: VideoRequest): VideoUsage {
    const model = resolveVideoModel(this.id, request.model).id;
    return { provider: this.id, kind: "video", model, amount: { unit: "seconds", count: Math.max(1, Math.round(request.durationSec || 5)) } };
  }

  async getVideoJob(job: VideoJob): Promise<VideoJobState> {
    const generation = await this.status(job.id);
    if (generation.status === "completed") {
      return { status: "completed", videoUrl: generation.videos?.[0]?.url };
    }
    if (generation.status === "failed") {
      return {
        status: "failed",
        error: classifyProviderError({ provider: this.id, message: generation.error ?? "ImagineArt generation failed" }).toJSON(),
      };
    }
    return { status: generation.status };
  }

  async downloadVideo(job: VideoJob, state: VideoJobState): Promise<Uint8Array> {
    return (await this.fetchVideo(job, state)).bytes;
  }

  async fetchVideo(_job: VideoJob, state: VideoJobState): Promise<VideoDownload> {
    if (!state.videoUrl) {
      throw new ProviderError({ kind: "not-found", provider: this.id, message: "ImagineArt job has no video to download." });
    }
    return fetchDeclaredBytes(this.id, state.videoUrl);
  }

  private async submit(path: string, model: string, input: Record<string, unknown>): Promise<Generation> {
    const response = await providerRequest(this.id, `${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.requireKey()}` },
      body: JSON.stringify({ model, input }),
    });
    return this.unwrap(await response.json());
  }

  private async status(id: string): Promise<Generation> {
    const response = await providerRequest(this.id, `${this.baseUrl}/generations/${id}/status`, {
      headers: { Authorization: `Bearer ${this.requireKey()}` },
    });
    return this.unwrap(await response.json());
  }

  private async poll(id: string): Promise<Generation> {
    for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
      const generation = await this.status(id);
      if (generation.status === "completed") return generation;
      if (generation.status === "failed") {
        throw classifyProviderError({ provider: this.id, message: generation.error ?? "ImagineArt generation failed" });
      }
      await sleep(IMAGE_POLL_MS);
    }
    throw new ProviderError({ kind: "timeout", provider: this.id, message: `ImagineArt generation ${id} did not finish in about 10 minutes.` });
  }

  private unwrap(payload: unknown): Generation {
    const data = (payload as { data?: Generation })?.data;
    if (!data?.id || !data.status) {
      throw new ProviderError({ kind: "provider", provider: this.id, message: "ImagineArt returned no generation." });
    }
    return data;
  }

  private requireKey(): string {
    if (!this.apiKey) {
      throw new ProviderError({ kind: "auth", provider: this.id, message: "ImagineArt API key not configured. Set IMAGINE_API_KEY environment variable." });
    }
    return this.apiKey;
  }
}

export const imagineArtProvider = new ImagineArtProvider();

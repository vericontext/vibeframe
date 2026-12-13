/**
 * video.generate: one clip from a catalog video provider, from a text
 * prompt and optionally a first-frame image.
 *
 * The operation is asynchronous: the provider accepts the request, works
 * for minutes, and is polled until the clip can be downloaded. It runs only
 * as a durable job, so this module does not run it. It describes the
 * operation (providers from the video registry, models from the catalog)
 * and prepares a request: every refusal that needs no network happens here,
 * and what comes back is what the job engine hands to executeVideoGenerate
 * (which records the take at submit) plus the expected cost.
 *
 * Nothing here names a provider or a model: providers come from
 * VIDEO_GENERATOR_PROVIDERS, models and their limits from the catalog, keys
 * from VIDEO_PROVIDER_ENV. The built-in mock provider is not one of them:
 * it runs locally and synchronously (execute.ts and mock-video.ts).
 */

import { existsSync } from "node:fs";

import { VIDEO_GENERATOR_PROVIDERS, defaultModel, findModel, listModels, modelLifecycle, type VideoRequest } from "@vibeframe/ai-providers";

import type { VideoGenerateOptions } from "../commands/ai-video.js";
import { VIDEO_PROVIDER_ENV, VIDEO_PROVIDER_LABELS, expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import { failureFromError, notFoundError, usageError, type StructuredError } from "../commands/output.js";
import { resolveWorkspaceApiKey } from "../utils/api-key.js";
import { videoModelFlagsFor, videoRequestProblem } from "../utils/model-lifecycle.js";
import { resolveProvider } from "../utils/provider-resolver.js";
import { detectFileMime, mimeForExtension } from "./artifacts.js";
import { IMAGE_OUTPUT_TYPES } from "./capabilities.js";
import type { ExecutionContext, ParameterSchema, ProviderDescriptor } from "./contract.js";
import type { RoutingReasonCode } from "./routing.js";
import { existingOutput, resolveFileParam, takeCommandFor } from "./execute.js";

/** The video types video.generate writes. */
export const VIDEO_OUTPUT_TYPES = ["video/mp4", "video/quicktime"];

/** The request parameters every catalog video provider takes: a text-to-video clip, or image-to-video with `image`. */
export const VIDEO_PARAMETERS = ["provider", "model", "prompt", "output", "duration", "ratio", "resolution", "seed", "negative", "image"];

/** The aspect ratios the video job contract carries (VideoRequest.aspectRatio). */
const VIDEO_RATIOS: Array<NonNullable<VideoRequest["aspectRatio"]>> = ["16:9", "9:16", "1:1", "4:5"];

/** What executeVideoGenerate uses when the request leaves them out; the expected cost prices the same request. */
const DEFAULT_DURATION_SEC = 5;
const DEFAULT_RATIO: NonNullable<VideoRequest["aspectRatio"]> = "16:9";

/** Every registered video provider with its catalog models. */
export function videoProviders(): ProviderDescriptor[] {
  return VIDEO_GENERATOR_PROVIDERS.map((id): ProviderDescriptor => {
    const models = listModels({ provider: id, kind: "video" });
    return {
      id,
      mock: false,
      location: "remote",
      cost: "paid",
      models: models.map((m) => ({ id: m.id, label: m.label, aliases: [...(m.aliases ?? [])], status: m.status })),
      defaultModel: models.some((m) => m.default) ? defaultModel(id, "video").id : null,
      parameters: [...VIDEO_PARAMETERS],
    };
  });
}

/** The parameter schema of video.generate for these providers. */
export function videoParameters(providers: ProviderDescriptor[]): Record<string, ParameterSchema> {
  return {
    provider: {
      type: "string",
      enum: providers.map((p) => p.id),
      description: "Video provider. Default: the configured or first available video provider with a key. The mock provider is used only when named.",
    },
    model: { type: "string", minLength: 1, description: "Catalog model id or alias for the provider. Default: the provider's catalog default." },
    prompt: { type: "string", minLength: 1, description: "What the clip shows." },
    output: {
      type: "string",
      minLength: 1,
      file: "output",
      description:
        "Also copy the finished clip here (.mp4 or .mov); must not exist yet. The job's artifact store keeps it either way. Required with the mock provider.",
    },
    duration: {
      type: "integer",
      minimum: 1,
      maximum: 60,
      description: `Clip length in seconds, within the model's limits. Default ${DEFAULT_DURATION_SEC} (the mock provider: 2).`,
    },
    ratio: { type: "string", enum: [...VIDEO_RATIOS], description: `Aspect ratio. Default ${DEFAULT_RATIO}.` },
    resolution: { type: "string", minLength: 1, description: "Output resolution where the model offers a choice, e.g. 720p." },
    seed: { type: "integer", minimum: 0, maximum: 4294967295, description: "Seed where the provider takes one." },
    negative: { type: "string", minLength: 1, description: "What the clip should avoid, where the provider takes a negative prompt." },
    image: {
      type: "string",
      minLength: 1,
      file: "input",
      description: "First-frame image (PNG, JPEG, or WebP by its content) for image-to-video. Required with the mock provider.",
    },
  };
}

/** The routing reason a target resolution refuses with (see routing.ts). */
export type TargetRefusalCode = Extract<RoutingReasonCode, "not_listed" | "unsupported_parameter" | "unknown_model" | "retired_model" | "unsupported_request">;

/** A checked video.generate request: what the job engine needs to submit, poll, and price it. */
export interface VideoGeneratePlan {
  /** Video registry id. */
  provider: string;
  /** Catalog id of the model the job runs on. */
  model: string;
  /**
   * The options for executeVideoGenerate. They submit without waiting
   * (`wait: false`) and carry the take context, so the take is recorded at
   * submit; the engine adds `onSubmitted` to persist the job handle.
   */
  options: VideoGenerateOptions;
  /** Absolute path the finished clip is also copied to, when the request named one. */
  output?: string;
  /** The MIME type the output's extension promises. */
  outputMimeType?: string;
  /**
   * What the request is expected to cost in USD, priced from the catalog;
   * undefined when the catalog cannot price it. Opens no connection. Rejects
   * with the ProviderError a provider that meters its submissions would
   * refuse the request with.
   */
  expectedCostUsd(): Promise<number | undefined>;
}

type Params = Record<string, unknown>;

/** The provider and catalog model a video.generate request runs on, and the provider flags that select the model. */
export interface VideoTarget {
  provider: string;
  /** Catalog id of the model. */
  model: string;
  flags: ReturnType<typeof videoModelFlagsFor>;
}

/**
 * Resolve the provider and model of a video.generate request (its
 * parameters already match the descriptor's schema) and check them against
 * the catalog, or say why they are refused: an unlisted provider or model,
 * a model the request cannot select or that is retired, a length or
 * resolution the model does not offer. Resolves no API key and touches no
 * file, so a policy can decide on the result before either happens. A
 * refusal carries the routing reason code beside its structured error.
 */
export function resolveVideoTarget(
  descriptor: { providers: ProviderDescriptor[] },
  params: Params,
): { failure: StructuredError; code: TargetRefusalCode } | { target: VideoTarget } {
  const provider = (params.provider as string | undefined) ?? resolveProvider("video")?.name ?? VIDEO_GENERATOR_PROVIDERS[0];
  const entry = descriptor.providers.find((p) => p.id === provider);
  if (!entry) {
    return {
      failure: usageError(`Provider "${provider}" is not listed for video.generate. Available: ${descriptor.providers.map((p) => p.id).join(", ")}.`),
      code: "not_listed",
    };
  }

  const asked = params.model as string | undefined;
  const spec = findModel(provider, "video", asked);
  if (!spec) {
    return {
      failure: usageError(`Model "${asked}" is not listed for provider "${provider}". Available: ${entry.models.map((m) => m.id).join(", ")}.`),
      code: "unknown_model",
    };
  }
  const flags = videoModelFlagsFor(provider, spec.id);
  if (Object.keys(flags).length === 0 && spec.id !== defaultModel(provider, "video").id) {
    return {
      failure: usageError(`Provider "${provider}" runs only its default model through video.generate; ${spec.id} cannot be selected.`),
      code: "unsupported_parameter",
    };
  }
  const lifecycle = modelLifecycle(spec);
  if (lifecycle.state === "retired") return { failure: usageError(lifecycle.message), code: "retired_model" };

  const problem = videoRequestProblem(spec, { duration: params.duration as number | undefined, resolution: params.resolution as string | undefined });
  if (problem) return { failure: usageError(problem), code: "unsupported_request" };
  return { target: { provider, model: spec.id, flags } };
}

/**
 * The provider request a video.generate request makes on `model`, with the
 * defaults executeVideoGenerate applies. `image` is the file as the request
 * names it (executeVideoGenerate uploads or inlines it); an estimate reads
 * only whether there is one.
 */
export function videoRequestFor(model: string, params: Params): VideoRequest {
  return {
    prompt: params.prompt as string,
    model,
    durationSec: (params.duration as number | undefined) ?? DEFAULT_DURATION_SEC,
    aspectRatio: (params.ratio as VideoRequest["aspectRatio"] | undefined) ?? DEFAULT_RATIO,
    resolution: params.resolution as string | undefined,
    seed: params.seed as number | undefined,
    negativePrompt: params.negative as string | undefined,
    ...(params.image !== undefined ? { image: params.image as string } : {}),
  };
}

/**
 * Check the `image` of a video.generate request: within the caller's
 * bounds, present, and an image type the operation reads by its magic
 * bytes (not its name). Returns its absolute path.
 */
export async function checkVideoImage(raw: string, ctx: ExecutionContext): Promise<{ path: string } | { failure: StructuredError }> {
  const resolved = resolveFileParam("image", raw, ctx, "input");
  if ("failure" in resolved) return resolved;
  if (!existsSync(resolved.path)) return { failure: notFoundError(raw) };
  const mime = await detectFileMime(resolved.path);
  if (!IMAGE_OUTPUT_TYPES.includes(mime)) {
    return {
      failure: usageError(
        `video.generate cannot read ${raw} as its image: its content is ${mime}, not one of ${IMAGE_OUTPUT_TYPES.join(", ")}.`,
        "The type comes from the file's leading bytes, not its name.",
      ),
    };
  }
  return { path: resolved.path };
}

/**
 * Check a video.generate request (its parameters already match the
 * descriptor's schema) and plan the job, or say why it is refused: an
 * unlisted provider or model, a model the request cannot select or that is
 * retired, a length or resolution the model does not offer, an output path
 * out of bounds, of the wrong type, or already taken, or no API key.
 */
export async function prepareVideoGenerate(
  descriptor: { providers: ProviderDescriptor[] },
  params: Params,
  ctx: ExecutionContext,
): Promise<{ failure: StructuredError } | { plan: VideoGeneratePlan }> {
  const resolved = resolveVideoTarget(descriptor, params);
  if ("failure" in resolved) return { failure: resolved.failure };
  return planVideoGenerate(resolved.target, params, ctx);
}

/**
 * Plan the job of a request whose target `resolveVideoTarget` resolved:
 * check the image (in bounds, present, an image by its content), the
 * output path (in bounds, a video type, not taken) and resolve the
 * workspace's API key, or say why it is refused.
 */
export async function planVideoGenerate(
  target: VideoTarget,
  params: Params,
  ctx: ExecutionContext,
): Promise<{ failure: StructuredError } | { plan: VideoGeneratePlan }> {
  const { provider, flags } = target;

  let image: string | undefined;
  if (params.image !== undefined) {
    const checked = await checkVideoImage(params.image as string, ctx);
    if ("failure" in checked) return checked;
    image = checked.path;
  }

  let output: string | undefined;
  let outputMimeType: string | undefined;
  if (params.output !== undefined) {
    const raw = params.output as string;
    const resolved = resolveFileParam("output", raw, ctx, "output");
    if ("failure" in resolved) return resolved;
    output = resolved.path;
    outputMimeType = mimeForExtension(output);
    if (!outputMimeType || !VIDEO_OUTPUT_TYPES.includes(outputMimeType)) {
      return { failure: usageError(`video.generate writes .mp4 or .mov, not ${raw}.`) };
    }
    const exists = existingOutput("video.generate", raw, output, ctx.replaceOutput);
    if (exists) return { failure: exists };
  }

  // The key is the one the request's own workspace resolves to, never the
  // caller's or the runtime's; it travels in memory only, never in a job record.
  const envVar = VIDEO_PROVIDER_ENV[provider];
  let apiKey: string | undefined;
  if (envVar) {
    try {
      apiKey = await resolveWorkspaceApiKey(envVar, VIDEO_PROVIDER_LABELS[provider] ?? provider, ctx.cwd);
    } catch (error) {
      return { failure: failureFromError(error) };
    }
  }

  const duration = params.duration as number | undefined;
  const ratio = params.ratio as VideoRequest["aspectRatio"] | undefined;
  const request = videoRequestFor(target.model, params);
  return {
    plan: {
      provider,
      model: target.model,
      options: {
        prompt: request.prompt,
        provider: provider as VideoGenerateOptions["provider"],
        ...flags,
        duration,
        ratio,
        resolution: request.resolution,
        seed: request.seed,
        negative: request.negativePrompt,
        ...(image ? { image } : {}),
        wait: false,
        take: { via: ctx.via, command: takeCommandFor(ctx.via, "job submit", "job_submit"), cwd: ctx.cwd },
        ...(apiKey ? { apiKey } : {}),
      },
      ...(output ? { output, outputMimeType } : {}),
      expectedCostUsd: () => expectedVideoCostUsd(provider, request),
    },
  };
}

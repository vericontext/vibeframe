/**
 * Capability descriptors: what each operation takes, produces, costs, and
 * where it runs. image.generate's and video.generate's providers and models
 * are read from the provider registries and the model catalog on every
 * call, so a catalog edit changes the listing without a code change here.
 * image.generate lists a `local` provider only while a local image endpoint
 * is configured (execution/local-endpoints.ts).
 * Every parameter that names a file says so (`file: "input"` or
 * `"output"`), so a caller can type-check file references against the
 * operation's media types without a table of its own.
 */

import { IMAGE_GENERATOR_PROVIDERS, LOCAL_IMAGE_PROVIDER, defaultModel, listModels } from "@vibeframe/ai-providers";

import {
  CONTRACT_VERSION,
  isOperationId,
  type CapabilityDescriptor,
  type ExecutionMode,
  type OperationId,
  type ParameterSchema,
  type ParametersSchema,
  type ProviderDescriptor,
} from "./contract.js";
import { configuredLocalEndpoint } from "./local-endpoints.js";
import { VIDEO_OUTPUT_TYPES, videoParameters, videoProviders } from "./video-generate.js";

/** The provider id of the built-in deterministic image and video generators. */
export const MOCK_PROVIDER = "mock";

/**
 * The provider id of a configured local image endpoint (an OpenAI-compatible
 * model server on this machine). Listed only while one is configured.
 */
export { LOCAL_IMAGE_PROVIDER };

/** The image types every image path can write. */
export const IMAGE_OUTPUT_TYPES = ["image/png", "image/jpeg", "image/webp"];
/** The image and video types the FFmpeg operations read, and media.resize writes. */
const MEDIA_TYPES = [...IMAGE_OUTPUT_TYPES, "image/gif", "video/mp4", "video/quicktime"];
/** The video types media.transcode reads and writes; the output's extension picks the container. */
const TRANSCODE_TYPES = [...VIDEO_OUTPUT_TYPES];

const IMAGE_COMMON = ["provider", "prompt", "output"];

/**
 * The request parameters each real image provider honours, beyond the
 * common ones. A provider added to the registry without an entry here
 * accepts the common parameters, a model, and an aspect ratio.
 */
const IMAGE_PROVIDER_PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  openai: ["model", "ratio", "size", "quality"],
  gemini: ["model", "ratio", "resolution"],
  grok: ["model", "ratio", "resolution", "quality"],
};
const MOCK_PARAMETERS = ["width", "height", "seed"];
/** What a local image endpoint takes beyond the common parameters: an exact size, passed through. */
const LOCAL_IMAGE_PARAMETERS = ["size"];
/** What the mock video provider takes: an image to animate, where to write the clip, and its length. */
const MOCK_VIDEO_PARAMETERS = ["provider", "prompt", "image", "output", "duration", "seed"];

const dimension = (what: string): ParameterSchema => ({
  type: "integer",
  minimum: 1,
  maximum: 8192,
  description: `${what} in pixels.`,
});

const params = (required: string[], properties: Record<string, ParameterSchema>): ParametersSchema => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

function imageProviders(): ProviderDescriptor[] {
  const real = IMAGE_GENERATOR_PROVIDERS.map((id): ProviderDescriptor => {
    const models = listModels({ provider: id, kind: "image" });
    return {
      id,
      mock: false,
      location: "remote",
      cost: "paid",
      models: models.map((m) => ({ id: m.id, label: m.label, aliases: [...(m.aliases ?? [])], status: m.status })),
      defaultModel: models.some((m) => m.default) ? defaultModel(id, "image").id : null,
      parameters: [...IMAGE_COMMON, ...(IMAGE_PROVIDER_PARAMETERS[id] ?? ["model", "ratio"])],
    };
  });
  // A configured local endpoint: free, on this machine, no catalog model. Not listed unless configured.
  const local: ProviderDescriptor[] = configuredLocalEndpoint("image")
    ? [
        {
          id: LOCAL_IMAGE_PROVIDER,
          mock: false,
          location: "local",
          cost: "free",
          models: [],
          defaultModel: null,
          parameters: [...IMAGE_COMMON, ...LOCAL_IMAGE_PARAMETERS],
        },
      ]
    : [];
  return [
    ...real,
    ...local,
    {
      id: MOCK_PROVIDER,
      mock: true,
      location: "local",
      cost: "free",
      models: [],
      defaultModel: null,
      parameters: [...IMAGE_COMMON, ...MOCK_PARAMETERS],
    },
  ];
}

function imageGenerate(): CapabilityDescriptor {
  const providers = imageProviders();
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "image.generate",
    capabilityVersion: "1",
    description:
      "Generate one image from a text prompt with a catalog image provider (paid, records a take) or the built-in mock provider (free, deterministic, no key).",
    inputMediaTypes: [],
    outputMediaTypes: IMAGE_OUTPUT_TYPES,
    parameters: params(["prompt", "output"], {
      provider: {
        type: "string",
        enum: providers.map((p) => p.id),
        description: `Image provider. Default: the configured or first available provider with a key. The mock provider is used only when named.${
          providers.some((p) => p.id === LOCAL_IMAGE_PROVIDER) ? ` The ${LOCAL_IMAGE_PROVIDER} provider (the configured local endpoint) runs when named or chosen by routing.` : ""
        }`,
      },
      model: { type: "string", minLength: 1, description: "Catalog model id or alias for the provider. Default: the provider's catalog default." },
      prompt: { type: "string", minLength: 1, description: "What to draw." },
      output: {
        type: "string",
        minLength: 1,
        file: "output",
        description: "Output file (.png, .jpg, .jpeg, .webp; the mock provider writes .png); must not exist yet.",
      },
      ratio: { type: "string", pattern: "^[0-9]+:[0-9]+$", description: "Aspect ratio, e.g. 16:9." },
      size: { type: "string", pattern: "^[0-9]+x[0-9]+$", description: "Exact WxH size where the provider takes one." },
      quality: { type: "string", enum: ["low", "medium", "high"], description: "Quality tier where the provider has one." },
      resolution: { type: "string", minLength: 1, description: "Size class where the provider has one (Gemini 1K/2K/4K, Grok 1k/2k)." },
      width: dimension("Image width, required with the mock provider,"),
      height: dimension("Image height, required with the mock provider,"),
      seed: { type: "integer", minimum: 0, maximum: 4294967295, description: "Mock seed; the same request and seed give the same bytes." },
    }),
    providers,
    executionMode: "sync",
    cost: {
      kind: "paid",
      basis: "Catalog list price of the provider's model per image, recorded on the take; the mock provider is free.",
      unit: "image",
    },
    location: "remote",
  };
}

const LOCAL_COST = { kind: "free" as const, basis: "Runs FFmpeg on this machine; no provider is called.", unit: "operation" };

function mediaResize(): CapabilityDescriptor {
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "media.resize",
    capabilityVersion: "1",
    description: "Scale an image or video to exactly width x height with FFmpeg (aspect ratio is not preserved).",
    inputMediaTypes: MEDIA_TYPES,
    outputMediaTypes: MEDIA_TYPES,
    parameters: params(["input", "width", "height", "output"], {
      input: { type: "string", minLength: 1, file: "input", description: "Source image or video." },
      width: dimension("Output width"),
      height: dimension("Output height"),
      output: { type: "string", minLength: 1, file: "output", description: "Output file (.png, .jpg, .jpeg, .webp, .gif, .mp4, .mov); must not exist yet." },
    }),
    providers: [],
    executionMode: "sync",
    cost: LOCAL_COST,
    location: "local",
  };
}

function mediaThumbnail(): CapabilityDescriptor {
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "media.thumbnail",
    capabilityVersion: "1",
    description: "Make a single-frame thumbnail of exactly width x height from an image or video: scaled to cover, then center-cropped.",
    inputMediaTypes: MEDIA_TYPES,
    outputMediaTypes: IMAGE_OUTPUT_TYPES,
    parameters: params(["input", "width", "height", "output"], {
      input: { type: "string", minLength: 1, file: "input", description: "Source image or video." },
      width: dimension("Thumbnail width"),
      height: dimension("Thumbnail height"),
      output: { type: "string", minLength: 1, file: "output", description: "Output image (.png, .jpg, .jpeg, .webp); must not exist yet." },
      time: { type: "number", minimum: 0, description: "Seconds into a video to take the frame from. Default 0. Video inputs only." },
    }),
    providers: [],
    executionMode: "sync",
    cost: LOCAL_COST,
    location: "local",
  };
}

function mediaInspect(): CapabilityDescriptor {
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "media.inspect",
    capabilityVersion: "1",
    description: "Probe a media file with ffprobe: streams and container format, returned in the receipt's result.",
    inputMediaTypes: ["image/*", "video/*", "audio/*"],
    outputMediaTypes: [],
    parameters: params(["input"], {
      input: { type: "string", minLength: 1, file: "input", description: "Media file to probe." },
    }),
    providers: [],
    executionMode: "sync",
    cost: { ...LOCAL_COST, basis: "Runs ffprobe on this machine; no provider is called." },
    location: "local",
  };
}

function mediaTranscode(): CapabilityDescriptor {
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "media.transcode",
    capabilityVersion: "1",
    description:
      "Re-encode a video with FFmpeg to H.264 (yuv420p, even dimensions) with AAC audio when the source has audio, in the container the output's extension names (.mp4 or .mov). Metadata is not copied.",
    inputMediaTypes: TRANSCODE_TYPES,
    outputMediaTypes: TRANSCODE_TYPES,
    parameters: params(["input", "output"], {
      input: { type: "string", minLength: 1, file: "input", description: "Source video." },
      output: { type: "string", minLength: 1, file: "output", description: "Output video (.mp4 or .mov); must not exist yet." },
    }),
    providers: [],
    executionMode: "sync",
    cost: LOCAL_COST,
    location: "local",
  };
}

/** The built-in video provider: animates the request's image locally with FFmpeg, free and keyless, inside a job. */
function mockVideoProvider(): ProviderDescriptor {
  return {
    id: MOCK_PROVIDER,
    mock: true,
    location: "local",
    cost: "free",
    models: [],
    defaultModel: null,
    parameters: [...MOCK_VIDEO_PARAMETERS],
    executionMode: "sync",
  };
}

function videoGenerate(): CapabilityDescriptor {
  const providers = [...videoProviders(), mockVideoProvider()];
  return {
    schemaVersion: CONTRACT_VERSION,
    operation: "video.generate",
    capabilityVersion: "1",
    description:
      "Generate one video clip from a text prompt, optionally starting from an image, with a catalog video provider. Paid and asynchronous: it runs only as a durable job (vibe job submit), which records a take at submit, polls the provider, and keeps the verified clip in the job's artifact store. The mock provider (used only when named) is free and local: it turns the image into a short still clip with FFmpeg, synchronously inside the job.",
    inputMediaTypes: IMAGE_OUTPUT_TYPES,
    outputMediaTypes: VIDEO_OUTPUT_TYPES,
    parameters: params(["prompt"], videoParameters(providers)),
    providers,
    executionMode: "async",
    cost: {
      kind: "paid",
      basis:
        "Catalog list price of the provider's model for the requested length, recorded on the take at submit; replaced by the charge the provider reports, where it reports one.",
      unit: "video",
    },
    location: "remote",
  };
}

const BUILDERS: Record<OperationId, () => CapabilityDescriptor> = {
  "image.generate": imageGenerate,
  "media.resize": mediaResize,
  "media.thumbnail": mediaThumbnail,
  "media.inspect": mediaInspect,
  "media.transcode": mediaTranscode,
  "video.generate": videoGenerate,
};

/** Every operation's descriptor, built now from the registry and catalog. */
export function listCapabilities(): CapabilityDescriptor[] {
  return Object.values(BUILDERS).map((build) => build());
}

/** One operation's descriptor, or undefined for an unknown id. */
export function getCapability(id: string): CapabilityDescriptor | undefined {
  return isOperationId(id) ? BUILDERS[id]() : undefined;
}

/**
 * How a request runs: the mode of the provider it names when that provider
 * has its own (the mock video provider runs sync), else the operation's.
 * Undefined for an unknown operation.
 */
export function executionModeOf(operation: string, params: Record<string, unknown>): ExecutionMode | undefined {
  const descriptor = getCapability(operation);
  if (!descriptor) return undefined;
  const provider = typeof params.provider === "string" ? params.provider : undefined;
  const entry = provider === undefined ? undefined : descriptor.providers.find((p) => p.id === provider);
  return entry?.executionMode ?? descriptor.executionMode;
}

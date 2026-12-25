/**
 * An image generator for a model server the user runs on this machine,
 * behind the same ImageGenerator contract as the catalog providers.
 *
 * The server speaks the OpenAI images API: `POST <endpoint>/v1/images/
 * generations` with `response_format: "b64_json"`, answered with
 * `{ data: [{ b64_json }] }`. It is not a catalog provider: it has no key,
 * no price and no catalog model, so it is not in IMAGE_GENERATOR_PROVIDERS,
 * not declared with defineProvider and not in the model catalog. The CLI
 * opens it only when a local endpoint is configured.
 *
 * Every failure is a ProviderError with a kind: a refused connection is
 * `network`, a status is classified like any provider's. It cannot edit
 * (`maxEditImages` is 0), so a request with input images is refused before
 * anything is sent.
 */

import { fromBase64, type ImageGenerator, type ImageRequest, type ImageResultSet } from "../image/contract.js";
import { ProviderError } from "../shared/errors.js";
import { providerRequest } from "../shared/http.js";
import { imageMimeOf } from "../image/image-mime.js";

/** The provider id the local generator reports in its errors and results. */
export const LOCAL_IMAGE_PROVIDER = "local";

/** The model name reported when none is configured: the server uses whatever it has loaded. */
export const LOCAL_IMAGE_DEFAULT_MODEL = "local";

/**
 * How long one generation may take. A local model on a CPU or a small GPU
 * can take minutes for one image, so the transport's one-minute default
 * would cut it off.
 */
const LOCAL_IMAGE_TIMEOUT_MS = 10 * 60_000;

export interface LocalImageGeneratorOptions {
  /** The server's base URL (`http://127.0.0.1:7860`); `/v1/images/generations` is appended. */
  endpoint: string;
  /** The model name the server knows, sent as `model`; omitted when not set. */
  model?: string;
}

class LocalImageGenerator implements ImageGenerator {
  readonly imageProvider = LOCAL_IMAGE_PROVIDER;
  private readonly url: string;
  private readonly model?: string;

  constructor(options: LocalImageGeneratorOptions) {
    this.url = `${options.endpoint.replace(/\/+$/, "")}/v1/images/generations`;
    this.model = options.model;
  }

  /** A local images endpoint is asked only to generate. */
  maxEditImages(): number {
    return 0;
  }

  async createImage(request: ImageRequest): Promise<ImageResultSet> {
    if (request.images?.length) {
      throw new ProviderError({
        kind: "unsupported",
        provider: this.imageProvider,
        message: "The local image endpoint generates images from a prompt; it does not edit input images.",
      });
    }
    const model = request.model ?? this.model;
    const body: Record<string, unknown> = {
      prompt: request.prompt,
      n: request.count ?? 1,
      response_format: "b64_json",
    };
    if (model !== undefined) body.model = model;
    const size = request.providerOptions?.size;
    if (typeof size === "string") body.size = size;

    // One attempt: a server on this machine that refused the connection is down, and retrying only delays saying so.
    const response = await providerRequest(
      this.imageProvider,
      this.url,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      { attempts: 1, resend: "always", timeoutMs: LOCAL_IMAGE_TIMEOUT_MS },
    );
    let data: { data?: Array<{ b64_json?: unknown; revised_prompt?: unknown }> };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      throw new ProviderError({ kind: "provider", provider: this.imageProvider, message: "The local image endpoint did not answer with JSON." });
    }
    const images = (Array.isArray(data?.data) ? data.data : [])
      .filter((img): img is { b64_json: string; revised_prompt?: unknown } => typeof img?.b64_json === "string" && img.b64_json.length > 0)
      .map((img) => {
        const bytes = fromBase64(img.b64_json);
        return {
          bytes,
          mimeType: imageMimeOf(bytes, "image/png"),
          ...(typeof img.revised_prompt === "string" ? { revisedPrompt: img.revised_prompt } : {}),
        };
      });
    if (images.length === 0) {
      throw new ProviderError({ kind: "provider", provider: this.imageProvider, message: "The local image endpoint returned no image." });
    }
    return { images, model: model ?? LOCAL_IMAGE_DEFAULT_MODEL };
  }
}

/** An image generator for the OpenAI-compatible images endpoint at `endpoint` on this machine. */
export function createLocalImageGenerator(options: LocalImageGeneratorOptions): ImageGenerator {
  return new LocalImageGenerator(options);
}

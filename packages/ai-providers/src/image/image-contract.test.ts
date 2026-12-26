/**
 * The image contract for every image provider, over the fake provider
 * network: bytes back, model validation and edit limits before any request,
 * classified errors, and keys kept out of URLs. The local generator (an
 * OpenAI-compatible endpoint on this machine) runs the cases that apply to
 * it: it has no catalog models and cannot edit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LOCAL_IMAGE_DEFAULT_MODEL, createLocalImageGenerator } from "../local-image/local-image-generator.js";
import { FAKE_PNG, FakeProviderNetwork, jsonResponse } from "../testing/fake-provider-network.js";
import { ProviderError, type ProviderErrorKind } from "../shared/errors.js";
import { withSingleAttempt } from "../shared/http.js";
import type { ImageGenerator } from "./contract.js";
import { IMAGE_GENERATOR_PROVIDERS, createImageGenerator } from "./registry.js";

const B64 = FAKE_PNG.toString("base64");
/** Where the simulated local endpoint listens; only the fake network answers there. */
const LOCAL_HOST = "127.0.0.1:7860";

interface ContractRoute {
  host: string;
  path: RegExp;
  ok: () => Response;
  defaultModel: string;
  maxEdit: number;
  /** The kind of the refusal of more input images than `maxEdit`. */
  overEditKind: ProviderErrorKind;
  create: () => Promise<ImageGenerator>;
}

const ROUTES: Record<string, ContractRoute> = {
  openai: {
    host: "api.openai.com",
    path: /^\/v1\/images\/(generations|edits)$/,
    ok: () => jsonResponse({ data: [{ b64_json: B64 }] }),
    defaultModel: "gpt-image-2.5-sunburst",
    maxEdit: 16,
    overEditKind: "invalid-request",
    create: () => createImageGenerator("openai", "test-key"),
  },
  gemini: {
    host: "generativelanguage.googleapis.com",
    path: /:generateContent$/,
    ok: () => jsonResponse({ candidates: [{ content: { parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: B64 } }] } }] }),
    defaultModel: "gemini-nano-banana-2.1",
    maxEdit: 14,
    overEditKind: "invalid-request",
    create: () => createImageGenerator("gemini", "test-key"),
  },
  grok: {
    host: "api.x.ai",
    path: /^\/v1\/images\/(generations|edits)$/,
    ok: () => jsonResponse({ data: [{ b64_json: B64 }] }),
    defaultModel: "grok-imagine-image",
    maxEdit: 1,
    overEditKind: "invalid-request",
    create: () => createImageGenerator("grok", "test-key"),
  },
  local: {
    host: LOCAL_HOST,
    path: /^\/v1\/images\/generations$/,
    ok: () => jsonResponse({ data: [{ b64_json: B64 }] }),
    defaultModel: LOCAL_IMAGE_DEFAULT_MODEL,
    maxEdit: 0,
    overEditKind: "unsupported",
    create: async () => createLocalImageGenerator({ endpoint: `http://${LOCAL_HOST}` }),
  },
};

/** Every generator the contract covers: the catalog providers and the local endpoint. */
const GENERATORS = [...IMAGE_GENERATOR_PROVIDERS, "local"];

let net: FakeProviderNetwork;
beforeEach(() => {
  net = new FakeProviderNetwork();
  net.install();
});
afterEach(() => net.uninstall());

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error("expected a ProviderError");
}

describe.each(GENERATORS)("%s meets the image contract", (provider) => {
  const route = ROUTES[provider];

  it("generates image bytes on its default model", async () => {
    net.on("POST", route.host, route.path, route.ok);
    const generator = await route.create();
    const result = await generator.createImage({ prompt: "a paper boat", aspectRatio: "16:9" });

    expect(result.model).toBe(route.defaultModel);
    expect(Buffer.from(result.images[0].bytes)).toEqual(FAKE_PNG);
    expect(net.requests[0].url).not.toContain("key=");
  });

  it("refuses more input images than its edit limit before sending", async () => {
    net.on("POST", route.host, route.path, route.ok);
    const generator = await route.create();
    const image = { bytes: new Uint8Array(FAKE_PNG), mimeType: "image/png" };
    expect(generator.maxEditImages()).toBe(route.maxEdit);

    const error = await rejection(
      generator.createImage({ prompt: "x", images: Array(route.maxEdit + 1).fill(image) })
    );
    expect(error.kind).toBe(route.overEditKind);
    expect(net.requests).toHaveLength(0);
  });

  it("classifies a bad key", async () => {
    net.on("POST", route.host, route.path, () => jsonResponse({ error: { message: "Incorrect API key provided" } }, 401));
    const generator = await route.create();
    const error = await rejection(generator.createImage({ prompt: "x" }));
    expect(error).toMatchObject({ kind: "auth", status: 401 });
  });

  it("classifies a request that never connected as network", async () => {
    net.on("POST", route.host, route.path, () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    });
    const generator = await route.create();
    // One attempt: the transport's own retries of a network failure are not what this case is about.
    const error = await rejection(withSingleAttempt(() => generator.createImage({ prompt: "x" })));
    expect(error.kind).toBe("network");
    expect(error.retryable).toBe(true);
  });
});

describe.each(IMAGE_GENERATOR_PROVIDERS)("%s meets the catalog image contract", (provider) => {
  const route = ROUTES[provider];

  it("edits with input images, up to its limit", async () => {
    net.on("POST", route.host, route.path, route.ok);
    const generator = await route.create();
    const image = { bytes: new Uint8Array(FAKE_PNG), mimeType: "image/png" };

    await generator.createImage({ prompt: "make it night", images: [image] });
    await generator.createImage({ prompt: "make it night", images: Array(route.maxEdit).fill(image) });
    expect(net.requests).toHaveLength(2);
  });

  it("rejects an unknown model before sending", async () => {
    const generator = await route.create();
    const error = await rejection(generator.createImage({ prompt: "x", model: "no-such-model" }));
    expect(error.kind).toBe("invalid-request");
    expect(net.requests).toHaveLength(0);
  });
});

describe("image provider specifics", () => {
  it("OpenAI maps the aspect ratio to a GPT Image size", async () => {
    net.on("POST", ROUTES.openai.host, ROUTES.openai.path, ROUTES.openai.ok);
    const openai = await createImageGenerator("openai", "k");
    await openai.createImage({ prompt: "x", aspectRatio: "9:16", quality: "high" });
    expect(net.requests[0].body).toMatchObject({ size: "1024x1536", quality: "high", model: "gpt-image-2.5-sunburst" });
  });

  it("Gemini sends the key as a header and reports a safety block as moderation", async () => {
    net.on("POST", ROUTES.gemini.host, ROUTES.gemini.path, () => jsonResponse({ promptFeedback: { blockReason: "SAFETY" } }));
    const gemini = await createImageGenerator("gemini", "k");
    const error = await rejection(gemini.createImage({ prompt: "x" }));

    expect(error.kind).toBe("moderation");
    expect(net.requests[0].headers["x-goog-api-key"]).toBe("k");
  });

  it("Gemini Pro edits up to 14 images", async () => {
    const gemini = await createImageGenerator("gemini", "k");
    expect(gemini.maxEditImages("pro")).toBe(14);
  });

  it("Gemini sends 2K and 4K to the Flash models and refuses sizes a model lacks", async () => {
    net.on("POST", ROUTES.gemini.host, ROUTES.gemini.path, ROUTES.gemini.ok);
    const gemini = await createImageGenerator("gemini", "k");
    await gemini.createImage({ prompt: "x", resolution: "4K" });
    expect(net.requests[0].body).toMatchObject({ generationConfig: { imageConfig: { imageSize: "4K" } } });
    await gemini.createImage({ prompt: "x", model: "3.1-flash", resolution: "512px" });
    expect(net.requests[1].body).toMatchObject({ generationConfig: { imageConfig: { imageSize: "512px" } } });

    await expect(gemini.createImage({ prompt: "x", resolution: "512px" })).rejects.toMatchObject({
      kind: "invalid-request",
      message: "gemini-nano-banana-2.1 renders 1K, 2K, 4K, not 512px.",
    });
    await expect(gemini.createImage({ prompt: "x", model: "lite", resolution: "2K" })).rejects.toMatchObject({ kind: "invalid-request" });
    expect(net.requests).toHaveLength(2);
  });

  it("Gemini sends Image Search grounding to 2.1 and refuses it on Pro", async () => {
    net.on("POST", ROUTES.gemini.host, ROUTES.gemini.path, ROUTES.gemini.ok);
    const gemini = await createImageGenerator("gemini", "k");
    await gemini.createImage({ prompt: "x", providerOptions: { imageSearchGrounding: true } });
    expect(net.requests[0].body).toMatchObject({ tools: [{ googleSearch: { searchTypes: { imageSearch: {} } } }] });
    await expect(
      gemini.createImage({ prompt: "x", model: "pro", providerOptions: { imageSearchGrounding: true } })
    ).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("Grok asks for base64 and sends quality medium for the 2.0 model", async () => {
    net.on("POST", ROUTES.grok.host, ROUTES.grok.path, ROUTES.grok.ok);
    const grok = await createImageGenerator("grok", "k");
    await grok.createImage({ prompt: "x", model: "2.0", resolution: "2K" });
    expect(net.requests[0].body).toMatchObject({ model: "grok-imagine-image-2.0", quality: "medium", response_format: "b64_json", resolution: "2k" });
  });

  it("the local generator asks for base64 at /v1/images/generations and sends the configured model and an explicit size", async () => {
    net.on("POST", LOCAL_HOST, ROUTES.local.path, ROUTES.local.ok);
    const configured = createLocalImageGenerator({ endpoint: `http://${LOCAL_HOST}/`, model: "sdxl-turbo" });
    const result = await configured.createImage({ prompt: "a paper boat", providerOptions: { size: "512x512" } });
    expect(result.model).toBe("sdxl-turbo");
    expect(net.requests[0]).toMatchObject({
      path: "/v1/images/generations",
      body: { prompt: "a paper boat", n: 1, response_format: "b64_json", model: "sdxl-turbo", size: "512x512" },
    });
    expect(net.requests[0].headers.authorization).toBeUndefined();

    const unnamed = createLocalImageGenerator({ endpoint: `http://${LOCAL_HOST}` });
    await unnamed.createImage({ prompt: "x" });
    expect(net.requests[1].body).not.toHaveProperty("model");
    expect(net.requests[1].body).not.toHaveProperty("size");
  });

  it("the local generator keeps a path in its endpoint", async () => {
    net.on("POST", LOCAL_HOST, /^\/api\/v1\/images\/generations$/, ROUTES.local.ok);
    await createLocalImageGenerator({ endpoint: `http://${LOCAL_HOST}/api` }).createImage({ prompt: "x" });
    expect(net.requests[0].path).toBe("/api/v1/images/generations");
  });

  it("the local generator reports a reply with no image, or a server failure, as provider", async () => {
    net.on("POST", LOCAL_HOST, ROUTES.local.path, () => jsonResponse({ data: [] }));
    const local = createLocalImageGenerator({ endpoint: `http://${LOCAL_HOST}` });
    expect((await rejection(local.createImage({ prompt: "x" }))).kind).toBe("provider");

    net.on("POST", LOCAL_HOST, ROUTES.local.path, () => jsonResponse({ error: { message: "CUDA out of memory" } }, 500));
    const error = await rejection(local.createImage({ prompt: "x" }));
    expect(error).toMatchObject({ kind: "provider", status: 500, provider: "local" });
    // One attempt: a local server is not retried.
    expect(net.requests).toHaveLength(2);
  });

  it.each(["openai", "grok", "local"])("%s labels each image with the type its bytes are, not a fixed one", async (provider) => {
    const route = ROUTES[provider];
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
    for (const [bytes, mime] of [
      [FAKE_PNG, "image/png"],
      [jpeg, "image/jpeg"],
      [webp, "image/webp"],
    ] as const) {
      net.on("POST", route.host, route.path, () => jsonResponse({ data: [{ b64_json: bytes.toString("base64") }] }));
      const result = await (await route.create()).createImage({ prompt: "x" });
      expect(result.images[0].mimeType).toBe(mime);
    }
  });

  it("refuses an unknown provider", async () => {
    await expect(createImageGenerator("midjourney", "k")).rejects.toMatchObject({ kind: "invalid-request" });
  });
});

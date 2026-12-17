/** ImagineArtProvider tests over the fake provider network (no API calls). */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FAKE_MP4, FAKE_PNG, FakeProviderNetwork, jsonResponse } from "../testing/fake-provider-network.js";
import { ImagineArtProvider } from "./ImagineArtProvider.js";

const HOST = "api.imagine.art";

describe("ImagineArtProvider", () => {
  let provider: ImagineArtProvider;
  let net: FakeProviderNetwork;

  beforeEach(async () => {
    provider = new ImagineArtProvider();
    net = new FakeProviderNetwork();
    net.install();
    await provider.initialize({ apiKey: "test-key" });
  });

  afterEach(() => net.uninstall());

  it("is configured only after initialize", async () => {
    const fresh = new ImagineArtProvider();
    expect(fresh.isConfigured()).toBe(false);
    expect(provider.isConfigured()).toBe(true);
    expect(provider.capabilities).toContain("text-to-image");
  });

  it("submits an image, polls, and downloads the result", async () => {
    net.on("POST", HOST, /^\/v1\/image\/generate$/, () =>
      jsonResponse({ status: "success", data: { id: "gen-1", status: "pending" } }, 202)
    );
    net.on("GET", HOST, /^\/v1\/generations\/gen-1\/status$/, () =>
      jsonResponse({ status: "success", data: { id: "gen-1", status: "completed", images: [{ url: "https://cdn.example.com/a.png" }] } })
    );
    net.on("GET", "cdn.example.com", /^\/a\.png$/, () => new Response(new Uint8Array(FAKE_PNG)));

    const result = await provider.createImage({ prompt: "a red car", aspectRatio: "16:9" });

    expect(result.model).toBe("imagineart-2.0");
    expect(result.images).toHaveLength(1);
    expect(result.images[0].mimeType).toBe("image/png");
    expect(net.requests[0].headers.authorization).toBe("Bearer test-key");
    expect(net.requests[0].body).toEqual({
      model: "imagineart-2.0",
      input: { prompt: "a red car", aspect_ratio: "16:9" },
    });
  });

  it("refuses image edits and unknown aspect ratios before any request", async () => {
    await expect(
      provider.createImage({ prompt: "x", images: [{ bytes: new Uint8Array(FAKE_PNG), mimeType: "image/png" }] })
    ).rejects.toThrow(/text-to-image only/);
    await expect(provider.createImage({ prompt: "x", aspectRatio: "7:5" })).rejects.toThrow(/aspect ratios/);
    expect(net.requests).toHaveLength(0);
  });

  it("submits Frame avatar video from a photo and a voice clip", async () => {
    net.on("POST", HOST, /^\/v1\/video\/generate$/, () =>
      jsonResponse({ status: "success", data: { id: "gen-2", status: "pending" } }, 202)
    );
    net.on("GET", HOST, /^\/v1\/generations\/gen-2\/status$/, () =>
      jsonResponse({ status: "success", data: { id: "gen-2", status: "completed", videos: [{ url: "https://cdn.example.com/v.mp4" }] } })
    );
    net.on("GET", "cdn.example.com", /^\/v\.mp4$/, () => new Response(new Uint8Array(FAKE_MP4)));

    const job = await provider.submitVideo({
      prompt: "smile",
      image: "https://example.com/photo.png",
      references: [{ kind: "audio", url: "https://example.com/voice.mp3" }],
    });
    expect(job).toMatchObject({ provider: "imagineart", id: "gen-2", model: "imagineart-frame-1.0" });
    expect(net.requests[0].body).toEqual({
      model: "imagineart-frame-1.0",
      input: {
        image_url: "https://example.com/photo.png",
        audio_url: "https://example.com/voice.mp3",
        resolution: "720p",
        prompt: "smile",
      },
    });

    const state = await provider.getVideoJob(job);
    expect(state).toEqual({ status: "completed", videoUrl: "https://cdn.example.com/v.mp4" });
    expect(await provider.downloadVideo(job, state)).toEqual(new Uint8Array(FAKE_MP4));
  });

  it("refuses Frame video without photo and voice clip", async () => {
    await expect(provider.submitVideo({ prompt: "a cat" })).rejects.toThrow(/avatar model/);
    await expect(
      provider.submitVideo({ prompt: "x", image: "data:image/png;base64,AA==", references: [{ kind: "audio", url: "https://e.com/a.mp3" }] })
    ).rejects.toThrow(/public https URL/);
    expect(net.requests).toHaveLength(0);
  });
});

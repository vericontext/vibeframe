/**
 * The execution contract without FFmpeg or a network: the capability
 * listing against the model catalog, the deterministic mock provider, and
 * every refusal that must leave nothing behind.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IMAGE_GENERATOR_PROVIDERS, VIDEO_GENERATOR_PROVIDERS, defaultModel, findModel, listModels } from "@vibeframe/ai-providers";

import { VIDEO_PROVIDER_ENV, expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import { formatUsd, fromEstimatorUsd } from "../policy/money.js";
import { globalTakeStore, ledgerPath } from "../takes/take.js";
import { videoModelSpec } from "../utils/model-lifecycle.js";
import { CONTRACT_VERSION, OPERATION_IDS, type ExecutionResult, type Receipt } from "./contract.js";
import { executionModeOf, getCapability, listCapabilities } from "./capabilities.js";
import { estimateOperation, executeOperation, prepareOperation, validateOperation } from "./execute.js";
import { crc32, headerDimensions, renderMockPng } from "./index.js";
import { videoRequestFor } from "./video-generate.js";

let cwd: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-"));
  for (const key of ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY"]) delete process.env[key];
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(cwd, { recursive: true, force: true });
});

const run = (operation: string, params: Record<string, unknown>) => executeOperation({ operation, params }, { cwd, via: "cli" });

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

function ledgerLines(): number {
  return existsSync(ledgerPath()) ? readFileSync(ledgerPath(), "utf-8").split("\n").filter(Boolean).length : 0;
}

function takeCount(): number {
  return existsSync(globalTakeStore().dir) ? readdirSync(globalTakeStore().dir).length : 0;
}

describe("capability listing", () => {
  it("describes the six operations with parameters, cost, mode, and location", () => {
    const list = listCapabilities();
    expect(list.map((c) => c.operation)).toEqual([...OPERATION_IDS]);
    expect(list).toHaveLength(6);
    for (const c of list) {
      expect(c.schemaVersion).toBe(CONTRACT_VERSION);
      expect(c.executionMode).toBe(c.operation === "video.generate" ? "async" : "sync");
      expect(c.parameters).toMatchObject({ type: "object", additionalProperties: false });
      expect(["free", "paid"]).toContain(c.cost.kind);
      expect(["local", "remote"]).toContain(c.location);
      expect(Array.isArray(c.inputMediaTypes) && Array.isArray(c.outputMediaTypes)).toBe(true);
    }
    for (const id of ["media.resize", "media.thumbnail", "media.inspect", "media.transcode"]) {
      expect(getCapability(id)).toMatchObject({ location: "local", cost: { kind: "free" }, providers: [] });
    }
    expect(getCapability("nope.unknown")).toBeUndefined();
  });

  it("lists exactly the catalog's image providers and models, plus the mock", () => {
    const image = getCapability("image.generate")!;
    expect(image.providers.map((p) => p.id)).toEqual([...IMAGE_GENERATOR_PROVIDERS, "mock"]);
    for (const provider of IMAGE_GENERATOR_PROVIDERS) {
      const entry = image.providers.find((p) => p.id === provider)!;
      expect(entry).toMatchObject({ mock: false, location: "remote", cost: "paid" });
      expect(entry.models.map((m) => m.id)).toEqual(listModels({ provider, kind: "image" }).map((m) => m.id));
      expect(entry.defaultModel).toBe(defaultModel(provider, "image").id);
      for (const model of entry.models) {
        for (const alias of model.aliases) expect(findModel(provider, "image", alias)?.id).toBe(model.id);
      }
    }
    expect(image.providers.find((p) => p.id === "mock")).toMatchObject({ mock: true, location: "local", cost: "free", models: [], defaultModel: null });
    expect(image.parameters.properties.provider.enum).toEqual([...IMAGE_GENERATOR_PROVIDERS, "mock"]);
  });

  it("lists video.generate as async, paid, and remote, with the catalog's video providers and models, plus the mock", () => {
    const video = getCapability("video.generate")!;
    expect(video).toMatchObject({ executionMode: "async", cost: { kind: "paid" }, location: "remote", inputMediaTypes: ["image/png", "image/jpeg", "image/webp"] });
    expect(video.outputMediaTypes).toEqual(["video/mp4", "video/quicktime"]);
    expect(video.parameters.required).toEqual(["prompt"]);
    expect(video.providers.map((p) => p.id)).toEqual([...VIDEO_GENERATOR_PROVIDERS, "mock"]);
    expect(video.parameters.properties.provider.enum).toEqual([...VIDEO_GENERATOR_PROVIDERS, "mock"]);
    for (const provider of VIDEO_GENERATOR_PROVIDERS) {
      const entry = video.providers.find((p) => p.id === provider)!;
      expect(entry).toMatchObject({ mock: false, location: "remote", cost: "paid" });
      expect(entry.models.map((m) => m.id)).toEqual(listModels({ provider, kind: "video" }).map((m) => m.id));
      expect(entry.defaultModel).toBe(defaultModel(provider, "video").id);
      expect(entry.parameters).toEqual(Object.keys(video.parameters.properties));
    }
  });
});

describe("video.generate runs only as a job", () => {
  const provider = VIDEO_GENERATOR_PROVIDERS[0];
  const envVar = VIDEO_PROVIDER_ENV[provider];

  it("is refused by executeOperation with a hint to submit a job, and writes nothing", async () => {
    const ledgerBefore = ledgerLines();
    // With a key and a valid request, and without either: the hint comes first.
    process.env[envVar] = "test-video-key";
    const valid = await run("video.generate", { provider, prompt: "a paper boat", output: "clip.mp4" });
    delete process.env[envVar];
    const keyless = await run("video.generate", { prompt: "a paper boat", bogusParam: 1 });
    for (const result of [valid, keyless]) {
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure).toMatchObject({ success: false, code: "USAGE_ERROR" });
      expect(result.failure.error).toContain("durable job");
      expect(result.failure.suggestion).toContain("vibe job submit video.generate --params");
    }
    expect(readdirSync(cwd)).toEqual([]);
    expect(ledgerLines()).toBe(ledgerBefore);
  });

  it("prepares a plan that submits without waiting, on the catalog model, with the take context", async () => {
    // Grok estimates what a request bills, so the plan can price it.
    process.env[VIDEO_PROVIDER_ENV.grok] = "test-video-key";
    const prepared = await prepareOperation(
      { operation: "video.generate", params: { provider: "grok", prompt: "a paper boat", duration: 5, output: "out/clip.mp4" } },
      { cwd, via: "mcp" },
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.mode !== "async") throw new Error("expected an async plan");
    const { plan } = prepared;
    expect(plan.provider).toBe("grok");
    expect(plan.model).toBe(defaultModel("grok", "video").id);
    expect(plan.output).toBe(join(cwd, "out", "clip.mp4"));
    expect(plan.outputMimeType).toBe("video/mp4");
    expect(plan.options).toMatchObject({ prompt: "a paper boat", provider: "grok", duration: 5, wait: false, take: { via: "mcp", command: "job_submit", cwd } });
    const expected = await plan.expectedCostUsd();
    expect(expected).toBeGreaterThan(0);
    expect(expected).toBe(await expectedVideoCostUsd("grok", { prompt: "a paper boat", model: plan.model, durationSec: 5, aspectRatio: "16:9" }));
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("selects a non-default catalog model by id or alias", async () => {
    process.env[VIDEO_PROVIDER_ENV.grok] = "test-video-key";
    const other = listModels({ provider: "grok", kind: "video" }).find((m) => !m.default && m.aliases?.length)!;
    const prepared = await prepareOperation({ operation: "video.generate", params: { provider: "grok", model: other.aliases![0], prompt: "x" } }, { cwd, via: "cli" });
    if (!prepared.ok || prepared.mode !== "async") throw new Error("expected an async plan");
    expect(prepared.plan.model).toBe(other.id);
    // executeVideoGenerate resolves the model from the options the same way.
    expect(videoModelSpec("grok", prepared.plan.options)?.id).toBe(other.id);
  });

  it("refuses an unlisted provider or model, a bad output, an existing output, and a missing key", async () => {
    const prepare = (params: Record<string, unknown>) => prepareOperation({ operation: "video.generate", params }, { cwd, via: "cli" });
    const failure = async (params: Record<string, unknown>) => {
      const prepared = await prepare(params);
      if (prepared.ok) throw new Error("expected a refusal");
      return prepared.failure;
    };

    expect(await failure({ provider, prompt: "x" })).toMatchObject({ code: "API_KEY_MISSING" });
    process.env[envVar] = "test-video-key";
    expect((await failure({ provider: "nope", prompt: "x" })).error).toContain("nope");
    expect((await failure({ provider, model: "not-a-model", prompt: "x" })).error).toContain("not-a-model");
    expect((await failure({ provider, prompt: "x", output: "clip.png" })).error).toContain(".mp4");
    writeFileSync(join(cwd, "taken.mp4"), "x");
    expect((await failure({ provider, prompt: "x", output: "taken.mp4" })).error).toContain("already exists");
  });
});

describe("prepareOperation", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["nope.unknown", { output: "x.png" }],
    ["image.generate", { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png", bogusParam: 1 }],
    ["image.generate", { provider: "mock", prompt: "x", width: "8", height: 8, output: "x.png" }],
    ["image.generate", { provider: "mock", prompt: "x", width: 8, height: 8 }],
    ["image.generate", { provider: "dalle", prompt: "x", output: "x.png" }],
    ["image.generate", { provider: "mock", prompt: "x", output: "x.png" }],
    ["media.resize", { input: "missing.png", width: 10, height: 10, output: "never.png" }],
  ];

  it.each(cases)("refuses %s %j exactly as executeOperation does", async (operation, params) => {
    const prepared = await prepareOperation({ operation, params }, { cwd, via: "cli" });
    const executed = await run(operation, params);
    expect(prepared.ok).toBe(false);
    expect(executed.ok).toBe(false);
    if (prepared.ok || executed.ok) return;
    expect(prepared.failure).toEqual(executed.failure);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("refuses an unsupported contract version and non-object params", async () => {
    for (const request of [
      { schemaVersion: "0" as unknown as "1", operation: "media.inspect", params: { input: "a.png" } },
      { operation: "media.inspect", params: [] as unknown as Record<string, unknown> },
    ]) {
      const prepared = await prepareOperation(request, { cwd, via: "cli" });
      const executed = await executeOperation(request, { cwd, via: "cli" });
      expect(prepared.ok || executed.ok).toBe(false);
      if (prepared.ok || executed.ok) return;
      expect(prepared.failure).toEqual(executed.failure);
    }
  });

  it("returns a sync run for a sync operation without running it", async () => {
    const prepared = await prepareOperation({ operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png" } }, { cwd, via: "cli" });
    expect(prepared).toMatchObject({ ok: true, mode: "sync", descriptor: { operation: "image.generate" } });
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("image.generate with the mock provider", () => {
  const params = { provider: "mock", prompt: "a paper boat", width: 64, height: 36 };

  it("writes the same bytes for the same request, with a full receipt and no cost", async () => {
    const ledgerBefore = ledgerLines();
    const takesBefore = takeCount();
    const first = receiptOf(await run("image.generate", { ...params, output: "a.png" }));
    const second = receiptOf(await run("image.generate", { ...params, output: "nested/b.png" }));

    const a = readFileSync(join(cwd, "a.png"));
    const b = readFileSync(join(cwd, "nested", "b.png"));
    expect(a.equals(b)).toBe(true);
    expect(first.outputs[0].hash.value).toBe(second.outputs[0].hash.value);
    expect(first.outputs[0].hash.value).toBe(createHash("sha256").update(a).digest("hex"));

    expect(first).toMatchObject({
      schemaVersion: CONTRACT_VERSION,
      operation: "image.generate",
      status: "completed",
      request: { ...params, output: "a.png" },
      provider: "mock",
      model: null,
      inputs: [],
      cost: { usd: 0, currency: "USD", basis: "none" },
      validation: { technical: { status: "passed" }, semantic: { status: "not-performed" } },
    });
    expect(first.executionId).toMatch(/^exec_[0-9a-z]+_[0-9a-f]{8}$/);
    expect(first.executionId).not.toBe(second.executionId);
    expect(first.outputs).toEqual([
      {
        role: "output",
        path: join(cwd, "a.png"),
        hash: { algorithm: "sha256", value: expect.any(String) },
        bytes: a.length,
        mediaType: "image",
        mimeType: "image/png",
        width: 64,
        height: 36,
      },
    ]);
    expect(first.validation.technical.checks.map((c) => [c.name, c.status])).toEqual([
      ["exists", "passed"],
      ["mime", "passed"],
      ["dimensions", "passed"],
    ]);
    expect(first.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(first.timing.finishedAt)).toBeGreaterThanOrEqual(Date.parse(first.timing.startedAt));
    expect(first.takeId).toBeUndefined();
    expect(ledgerLines()).toBe(ledgerBefore);
    expect(takeCount()).toBe(takesBefore);
  });

  it("draws different pixels for a different prompt or seed", async () => {
    const base = receiptOf(await run("image.generate", { ...params, output: "a.png" }));
    const prompt = receiptOf(await run("image.generate", { ...params, prompt: "a crane", output: "b.png" }));
    const seed = receiptOf(await run("image.generate", { ...params, seed: 7, output: "c.png" }));
    expect(new Set([base, prompt, seed].map((r) => r.outputs[0].hash.value)).size).toBe(3);
  });

  it("writes a valid PNG: signature, IHDR size, and chunk CRCs", async () => {
    await run("image.generate", { ...params, output: "a.png" });
    const png = readFileSync(join(cwd, "a.png"));
    expect(headerDimensions(png, "image/png")).toEqual({ width: 64, height: 36 });
    let offset = 8;
    const types: string[] = [];
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const body = png.subarray(offset + 4, offset + 8 + length);
      expect(png.readUInt32BE(offset + 8 + length)).toBe(crc32(body));
      types.push(body.toString("ascii", 0, 4));
      offset += 12 + length;
    }
    expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
  });
});

describe("refused requests write nothing", () => {
  async function refused(operation: string, params: Record<string, unknown>, code: string, mentions: string) {
    const ledgerBefore = ledgerLines();
    const result = await run(operation, params);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toMatchObject({ success: false, code });
    expect(result.failure.error).toContain(mentions);
    expect(readdirSync(cwd)).toEqual([]);
    expect(ledgerLines()).toBe(ledgerBefore);
  }

  it("an unknown operation", async () => {
    await refused("nope.unknown", { output: "x.png" }, "USAGE_ERROR", "nope.unknown");
  });

  it("an unknown parameter", async () => {
    await refused("image.generate", { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png", bogusParam: 1 }, "USAGE_ERROR", "bogusParam");
  });

  it("a wrongly typed parameter", async () => {
    await refused("image.generate", { provider: "mock", prompt: "x", width: "8", height: 8, output: "x.png" }, "USAGE_ERROR", "width");
  });

  it("a missing required parameter", async () => {
    await refused("image.generate", { provider: "mock", prompt: "x", width: 8, height: 8 }, "USAGE_ERROR", "output");
  });

  it("a provider the capability does not list", async () => {
    await refused("image.generate", { provider: "dalle", prompt: "x", output: "x.png" }, "USAGE_ERROR", "dalle");
  });

  it("a model the provider does not list", async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    await refused("image.generate", { provider: "openai", model: "not-a-model", prompt: "x", output: "x.png" }, "USAGE_ERROR", "not-a-model");
  });

  it("a parameter the chosen provider does not take", async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    await refused("image.generate", { provider: "openai", prompt: "x", width: 8, height: 8, output: "x.png" }, "USAGE_ERROR", "width");
    await refused("image.generate", { provider: "mock", prompt: "x", size: "8x8", width: 8, height: 8, output: "x.png" }, "USAGE_ERROR", "size");
  });

  it("the mock without dimensions or with a non-PNG output", async () => {
    await refused("image.generate", { provider: "mock", prompt: "x", output: "x.png" }, "USAGE_ERROR", "width and height");
    await refused("image.generate", { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.jpg" }, "USAGE_ERROR", ".png");
  });

  it("a missing input file", async () => {
    await refused("media.resize", { input: "missing.png", width: 10, height: 10, output: "never.png" }, "NOT_FOUND", "missing.png");
  });

  it("a real provider without its key, as API_KEY_MISSING", async () => {
    await refused("image.generate", { provider: "openai", prompt: "x", output: "x.png" }, "API_KEY_MISSING", "OpenAI");
  });
});

describe("file parameters, media.transcode, and the video image input", () => {
  it("marks every path parameter of every operation as an input or output file, and nothing else", () => {
    const files: Record<string, Record<string, string>> = {};
    for (const descriptor of listCapabilities()) {
      for (const [name, spec] of Object.entries(descriptor.parameters.properties)) {
        if (spec.file) (files[descriptor.operation] ??= {})[name] = spec.file;
      }
    }
    expect(files).toEqual({
      "image.generate": { output: "output" },
      "media.resize": { input: "input", output: "output" },
      "media.thumbnail": { input: "input", output: "output" },
      "media.inspect": { input: "input" },
      "media.transcode": { input: "input", output: "output" },
      "video.generate": { output: "output", image: "input" },
    });
  });

  it("lists media.transcode as local, free, and sync, from video to video", () => {
    const transcode = getCapability("media.transcode")!;
    expect(transcode).toMatchObject({ executionMode: "sync", location: "local", cost: { kind: "free" }, providers: [] });
    expect(transcode.inputMediaTypes).toEqual(["video/mp4", "video/quicktime"]);
    expect(transcode.outputMediaTypes).toEqual(["video/mp4", "video/quicktime"]);
    expect(transcode.parameters.required).toEqual(["input", "output"]);
    expect(Object.keys(transcode.parameters.properties)).toEqual(["input", "output"]);
  });

  it("lists an image input on video.generate that every catalog provider takes, and a local, free, sync mock", () => {
    const video = getCapability("video.generate")!;
    expect(video.parameters.properties.image).toMatchObject({ type: "string", file: "input" });
    expect(video.parameters.required).not.toContain("image");
    for (const provider of VIDEO_GENERATOR_PROVIDERS) {
      const entry = video.providers.find((p) => p.id === provider)!;
      expect(entry.parameters).toContain("image");
      expect(entry.executionMode).toBeUndefined();
    }
    expect(video.providers.find((p) => p.id === "mock")).toEqual({
      id: "mock",
      mock: true,
      location: "local",
      cost: "free",
      models: [],
      defaultModel: null,
      parameters: ["provider", "prompt", "image", "output", "duration", "seed"],
      executionMode: "sync",
    });
  });

  it("gives the mode a request runs in: the named provider's own, else the operation's", () => {
    expect(executionModeOf("video.generate", {})).toBe("async");
    expect(executionModeOf("video.generate", { provider: VIDEO_GENERATOR_PROVIDERS[0] })).toBe("async");
    expect(executionModeOf("video.generate", { provider: "mock" })).toBe("sync");
    expect(executionModeOf("image.generate", { provider: "mock" })).toBe("sync");
    expect(executionModeOf("media.transcode", {})).toBe("sync");
    expect(executionModeOf("nope.unknown", {})).toBeUndefined();
  });
});

describe("video.generate with the mock provider: checks before anything runs", () => {
  async function refusedMock(params: Record<string, unknown>, code: string, mentions: string) {
    const ledgerBefore = ledgerLines();
    const before = readdirSync(cwd);
    for (const result of [await run("video.generate", params), await prepareOperation({ operation: "video.generate", params }, { cwd, via: "cli" })]) {
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure).toMatchObject({ success: false, code });
      expect(result.failure.error).toContain(mentions);
    }
    expect(readdirSync(cwd)).toEqual(before);
    expect(ledgerLines()).toBe(ledgerBefore);
  }

  beforeEach(() => {
    writeFileSync(join(cwd, "first.png"), renderMockPng({ prompt: "first frame", width: 32, height: 18 }));
  });

  it("refuses an unknown parameter and the parameters the mock does not take", async () => {
    await refusedMock({ provider: "mock", prompt: "x", image: "first.png", output: "clip.mp4", bogusParam: 1 }, "USAGE_ERROR", "bogusParam");
    await refusedMock({ provider: "mock", prompt: "x", image: "first.png", output: "clip.mp4", model: "any" }, "USAGE_ERROR", "model");
    await refusedMock({ provider: "mock", prompt: "x", image: "first.png", output: "clip.mp4", ratio: "16:9" }, "USAGE_ERROR", "ratio");
  });

  it("refuses the mock without an image or an output", async () => {
    await refusedMock({ provider: "mock", prompt: "x", output: "clip.mp4" }, "USAGE_ERROR", "requires an image to animate");
    await refusedMock({ provider: "mock", prompt: "x", image: "first.png" }, "USAGE_ERROR", "requires an output outside a durable job");
  });

  it("refuses a missing image, an image that is not one by its content, and a non-video output", async () => {
    await refusedMock({ provider: "mock", prompt: "x", image: "missing.png", output: "clip.mp4" }, "NOT_FOUND", "missing.png");
    writeFileSync(join(cwd, "fake.png"), "not an image");
    await refusedMock({ provider: "mock", prompt: "x", image: "fake.png", output: "clip.mp4" }, "USAGE_ERROR", "application/octet-stream");
  });

  it("refuses an image outside the workspace for an agent", async () => {
    const outside = mkdtempSync(join(tmpdir(), "vibe-exec-outside-"));
    try {
      writeFileSync(join(outside, "frame.png"), renderMockPng({ prompt: "outside", width: 8, height: 8 }));
      const params = { provider: "mock", prompt: "x", image: join(outside, "frame.png"), output: "clip.mp4" };
      const prepared = await prepareOperation({ operation: "video.generate", params }, { cwd, via: "mcp" });
      expect(prepared.ok).toBe(false);
      if (prepared.ok) return;
      expect(prepared.failure.error).toContain("outside the workspace");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("estimates exactly zero, local and sync, without touching a file", async () => {
    const params = { provider: "mock", prompt: "x", image: "first.png", output: "clip.mp4" };
    const estimated = await estimateOperation({ operation: "video.generate", params }, { cwd, via: "cli" });
    expect(estimated).toMatchObject({
      ok: true,
      estimate: {
        operation: "video.generate",
        provider: "mock",
        model: null,
        location: "local",
        executionMode: "sync",
        estimate: { status: "estimated", usd: "0.00", basis: "none", source: "mock:mock" },
        decision: { outcome: "allowed" },
      },
    });
    expect(readdirSync(cwd)).toEqual(["first.png"]);
  });
});

describe("media.transcode: checks before anything runs", () => {
  it("refuses an unknown parameter, a missing output, and a missing input, writing nothing", async () => {
    for (const [params, code, mentions] of [
      [{ input: "in.mp4", output: "out.mov", crf: 23 }, "USAGE_ERROR", "crf"],
      [{ input: "in.mp4" }, "USAGE_ERROR", "output"],
      [{ input: "missing.mp4", output: "out.mov" }, "NOT_FOUND", "missing.mp4"],
    ] as const) {
      const result = await run("media.transcode", params);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure).toMatchObject({ code });
      expect(result.failure.error).toContain(mentions);
    }
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("video.generate with an image on a catalog provider", () => {
  const provider = VIDEO_GENERATOR_PROVIDERS.includes("runway") ? "runway" : VIDEO_GENERATOR_PROVIDERS[0];

  beforeEach(() => {
    process.env[VIDEO_PROVIDER_ENV[provider]] = "test-video-key";
    writeFileSync(join(cwd, "first.png"), renderMockPng({ prompt: "first frame", width: 32, height: 18 }));
  });

  it("plans the job with the checked image's absolute path", async () => {
    const prepared = await prepareOperation({ operation: "video.generate", params: { provider, prompt: "a paper boat", image: "first.png" } }, { cwd, via: "cli" });
    if (!prepared.ok || prepared.mode !== "async") throw new Error("expected an async plan");
    expect(prepared.plan.options.image).toBe(join(cwd, "first.png"));
    const validated = await validateOperation({ operation: "video.generate", params: { provider, prompt: "a paper boat", image: "first.png" } }, { cwd, via: "cli" });
    expect(validated).toMatchObject({ ok: true, validated: { executionMode: "async", provider } });
  });

  it("refuses a missing image or one that is not an image by its content", async () => {
    const missing = await prepareOperation({ operation: "video.generate", params: { provider, prompt: "x", image: "nope.png" } }, { cwd, via: "cli" });
    expect(missing).toMatchObject({ ok: false, failure: { code: "NOT_FOUND" } });
    writeFileSync(join(cwd, "text.jpg"), "plain text");
    const text = await prepareOperation({ operation: "video.generate", params: { provider, prompt: "x", image: "text.jpg" } }, { cwd, via: "cli" });
    expect(text).toMatchObject({ ok: false, failure: { code: "USAGE_ERROR" } });
  });

  it("prices the request with its image, as the plan does", async () => {
    // Omni bills the first frame as input tokens, so its estimate reads the image.
    const model = defaultModel("omni", "video").id;
    const params = { provider: "omni", prompt: "a paper boat", image: "first.png" };
    expect(videoRequestFor(model, params).image).toBe("first.png");
    const withImage = await estimateOperation({ operation: "video.generate", params }, { cwd, via: "cli" });
    const without = await estimateOperation({ operation: "video.generate", params: { provider: "omni", prompt: "a paper boat" } }, { cwd, via: "cli" });
    if (!withImage.ok || !without.ok) throw new Error("expected estimates");
    expect(withImage.estimate.estimate.usd).toBe(formatUsd(fromEstimatorUsd((await expectedVideoCostUsd("omni", videoRequestFor(model, params)))!)));
    expect(withImage.estimate.estimate.usd).not.toBe(without.estimate.estimate.usd);
  });
});

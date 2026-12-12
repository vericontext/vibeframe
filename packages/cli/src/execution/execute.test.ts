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
import { globalTakeStore, ledgerPath } from "../takes/take.js";
import { videoModelSpec } from "../utils/model-lifecycle.js";
import { CONTRACT_VERSION, OPERATION_IDS, type ExecutionResult, type Receipt } from "./contract.js";
import { getCapability, listCapabilities } from "./capabilities.js";
import { executeOperation, prepareOperation } from "./execute.js";
import { crc32, headerDimensions } from "./index.js";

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
  it("describes the five operations with parameters, cost, mode, and location", () => {
    const list = listCapabilities();
    expect(list.map((c) => c.operation)).toEqual([...OPERATION_IDS]);
    expect(list).toHaveLength(5);
    for (const c of list) {
      expect(c.schemaVersion).toBe(CONTRACT_VERSION);
      expect(c.executionMode).toBe(c.operation === "video.generate" ? "async" : "sync");
      expect(c.parameters).toMatchObject({ type: "object", additionalProperties: false });
      expect(["free", "paid"]).toContain(c.cost.kind);
      expect(["local", "remote"]).toContain(c.location);
      expect(Array.isArray(c.inputMediaTypes) && Array.isArray(c.outputMediaTypes)).toBe(true);
    }
    for (const id of ["media.resize", "media.thumbnail", "media.inspect"]) {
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

  it("lists video.generate as async, paid, and remote, with the catalog's video providers and models", () => {
    const video = getCapability("video.generate")!;
    expect(video).toMatchObject({ executionMode: "async", cost: { kind: "paid" }, location: "remote", inputMediaTypes: [] });
    expect(video.outputMediaTypes).toEqual(["video/mp4", "video/quicktime"]);
    expect(video.parameters.required).toEqual(["prompt"]);
    expect(video.providers.map((p) => p.id)).toEqual([...VIDEO_GENERATOR_PROVIDERS]);
    expect(video.parameters.properties.provider.enum).toEqual([...VIDEO_GENERATOR_PROVIDERS]);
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

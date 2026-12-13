/**
 * The committed JSON Schemas describe what the code emits: every capability
 * descriptor and the receipts of the mock, real-adapter, and local paths
 * validate, and a malformed receipt does not. The schemas forbid unknown
 * properties, so a field added to the types without the schema fails here.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { createFakeProviderNetwork } from "../testing/fake-provider-network.js";
import { CONTRACT_VERSION, OPERATION_IDS, type ExecutionResult, type Receipt } from "./contract.js";
import { listCapabilities } from "./capabilities.js";
import { executeOperation } from "./execute.js";

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution");
const load = (name: string) => JSON.parse(readFileSync(join(SCHEMA_DIR, `${name}.schema.json`), "utf-8")) as Record<string, unknown>;

const schemas = { capability: load("capability"), request: load("request"), receipt: load("receipt") };
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateCapability = ajv.compile(schemas.capability);
const validateRequest = ajv.compile(schemas.request);
const validateReceipt = ajv.compile(schemas.receipt);

function expectValid(validate: typeof validateReceipt, value: unknown): void {
  const ok = validate(value);
  expect(validate.errors ?? []).toEqual([]);
  expect(ok).toBe(true);
}

let cwd: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-schema-"));
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(cwd, { recursive: true, force: true });
});

async function receipt(operation: string, params: Record<string, unknown>): Promise<Receipt> {
  const result: ExecutionResult = await executeOperation({ operation, params }, { cwd, via: "cli" });
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

describe("the committed schemas", () => {
  it("each has an $id and the contract's schema version", () => {
    for (const schema of Object.values(schemas)) {
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(typeof schema.$id).toBe("string");
      expect((schema.properties as Record<string, { const?: string }>).schemaVersion.const).toBe(CONTRACT_VERSION);
    }
    const operations = (schemas.receipt.properties as Record<string, { enum?: string[] }>).operation.enum;
    expect(operations).toEqual([...OPERATION_IDS]);
    expect((schemas.capability.properties as Record<string, { enum?: string[] }>).operation.enum).toEqual([...OPERATION_IDS]);
  });

  it("validate every capability descriptor, sync and async", () => {
    const descriptors = listCapabilities();
    for (const descriptor of descriptors) expectValid(validateCapability, descriptor);
    expect(new Set(descriptors.map((d) => d.executionMode))).toEqual(new Set(["sync", "async"]));
    expect(validateCapability({ ...descriptors[0], executionMode: "batch" })).toBe(false);
  });

  it("describe file parameters and a provider's own execution mode, and reject other values", () => {
    const video = listCapabilities().find((d) => d.operation === "video.generate")!;
    expectValid(validateCapability, video);
    expect(video.parameters.properties.image.file).toBe("input");
    expect(video.providers.find((p) => p.id === "mock")?.executionMode).toBe("sync");
    const image = video.parameters.properties.image;
    const withFile = (file: string) => ({ ...video, parameters: { ...video.parameters, properties: { ...video.parameters.properties, image: { ...image, file } } } });
    expect(validateCapability(withFile("both"))).toBe(false);
    expect(validateCapability({ ...video, providers: video.providers.map((p) => ({ ...p, executionMode: "batch" })) })).toBe(false);
  });

  it("validate requests", () => {
    expectValid(validateRequest, { operation: "media.inspect", params: { input: "a.png" } });
    expectValid(validateRequest, { schemaVersion: CONTRACT_VERSION, operation: "media.inspect", params: {} });
    expectValid(validateRequest, { operation: "video.generate", params: { prompt: "a paper boat" } });
    expect(validateRequest({ operation: "media.inspect" })).toBe(false);
    expect(validateRequest({ operation: "media.inspect", params: {}, apiKey: "x" })).toBe(false);
  });

  it("validate the routing member of a request and reject unknown members and values", () => {
    const request = { operation: "image.generate", params: { prompt: "x", output: "x.png" } };
    expectValid(validateRequest, { ...request, routing: {} });
    expectValid(validateRequest, { ...request, routing: { policy: "cheapest", execution: "prefer_local", maxCostUsd: "0.05" } });
    expectValid(validateRequest, { ...request, routing: { policy: "preference", prefer: ["grok", "gemini"], execution: "local_only" } });
    expect(validateRequest({ ...request, routing: { policy: "fastest" } })).toBe(false);
    expect(validateRequest({ ...request, routing: { execution: "edge" } })).toBe(false);
    expect(validateRequest({ ...request, routing: { maxCostUsd: 0.05 } })).toBe(false);
    expect(validateRequest({ ...request, routing: { maxCostUsd: "5e-2" } })).toBe(false);
    expect(validateRequest({ ...request, routing: { prefer: [] } })).toBe(false);
    expect(validateRequest({ ...request, routing: { quality: "best" } })).toBe(false);
    expect(validateRequest({ ...request, routing: "cheapest" })).toBe(false);
  });

  it("validate the outcome member of a request and reject unknown members and values", () => {
    const request = { operation: "video.generate", params: { prompt: "x" } };
    expectValid(validateRequest, { ...request, outcome: {} });
    expectValid(validateRequest, {
      ...request,
      outcome: {
        requirements: { format: "video/mp4", resolution: { width: 1280, height: 720 }, aspectRatio: "16:9", durationSeconds: { min: 4, max: 6 }, audio: "required", artifactCount: 1 },
        attempts: { max: 3 },
        maxSpendUsd: "1.50",
        semantic: { evaluator: "mock" },
      },
    });
    expectValid(validateRequest, { ...request, outcome: { requirements: { durationSeconds: { max: 6 } } } });
    expect(validateRequest({ ...request, outcome: { quality: "best" } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { requirements: { fps: 24 } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { requirements: { durationSeconds: {} } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { requirements: { audio: "yes" } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { requirements: { aspectRatio: "16/9" } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { requirements: { resolution: { width: 0, height: 1 } } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { attempts: { max: 11 } } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { attempts: {} } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { maxSpendUsd: 1.5 } })).toBe(false);
    expect(validateRequest({ ...request, outcome: { semantic: {} } })).toBe(false);
    expect(validateRequest({ ...request, outcome: "strict" })).toBe(false);
  });

  it.skipIf(!ffmpegToolsAvailable())("validate the outcome section and the partial status of a receipt, and reject malformed ones", async () => {
    await receipt("image.generate", { provider: "mock", prompt: "outcome", width: 64, height: 36, output: "frame.png" });
    const result = await executeOperation(
      {
        operation: "video.generate",
        params: { provider: "mock", prompt: "outcome", image: "frame.png", output: "short.mp4", duration: 1 },
        outcome: { requirements: { durationSeconds: { min: 4, max: 6 } }, semantic: { evaluator: "mock" } },
      },
      { cwd, via: "cli" },
    );
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const partial = result.receipt;
    expect(partial.status).toBe("partial");
    expectValid(validateReceipt, partial);
    const outcome = partial.outcome!;

    const threeVerdicts: Record<string, unknown> = { ...outcome.verdicts };
    delete threeVerdicts.integrity;
    expect(validateReceipt({ ...partial, outcome: { ...outcome, verdicts: threeVerdicts } })).toBe(false);
    expect(validateReceipt({ ...partial, outcome: { ...outcome, stopReason: "gave_up" } })).toBe(false);
    expect(validateReceipt({ ...partial, outcome: { ...outcome, attempts: [] } })).toBe(false);
    expect(validateReceipt({ ...partial, outcome: { ...outcome, score: 0.9 } })).toBe(false);
    expect(validateReceipt({ ...partial, status: "unmet" })).toBe(false);
    // Every check carries what was expected and what was found.
    const compliance = outcome.verdicts.compliance;
    const withoutExpected: Record<string, unknown> = { ...compliance.checks[0] };
    delete withoutExpected.expected;
    expect(validateReceipt({ ...partial, outcome: { ...outcome, verdicts: { ...outcome.verdicts, compliance: { ...compliance, checks: [withoutExpected] } } } })).toBe(false);
    // A skipped verdict names its reason; a semantic result is probabilistic and names its evaluator.
    expect(validateReceipt({ ...partial, outcome: { ...outcome, verdicts: { ...outcome.verdicts, compliance: { status: "skipped", checks: [] } } } })).toBe(false);
    expect(validateReceipt({ ...partial, outcome: { ...outcome, semantic: { status: "passed", reason: "x" } } })).toBe(false);
    // The attempt evidence carries cost in decimal-string USD.
    const attempt = outcome.attempts[0];
    expect(validateReceipt({ ...partial, outcome: { ...outcome, attempts: [{ ...attempt, cost: { ...attempt.cost, usd: 0 } }] } })).toBe(false);
    expectValid(validateReceipt, { ...partial, outcome: { ...outcome, stopReason: "budget_exhausted", stopDetail: { estimateUsd: "0.40", remainingUsd: "0.10" } } });
    expect(validateReceipt({ ...partial, outcome: { ...outcome, stopReason: "budget_exhausted", stopDetail: { estimateUsd: 0.4 } } })).toBe(false);
  });

  it("validate the routing decision of a routed receipt and of a refusal, and reject malformed ones", async () => {
    const mock = await receipt("image.generate", { provider: "mock", prompt: "routing", width: 8, height: 8, output: "r.png" });
    const routing = mock.routing;
    if (!routing) throw new Error("expected a routing decision on the receipt");
    expect(routing).toMatchObject({ version: "1", policy: "explicit", winner: { provider: "mock", model: null, location: "local" } });
    expectValid(validateReceipt, mock);

    // A refusal's decision: no winner, a reason for every candidate, and the request's constraints.
    const refused = await executeOperation(
      { operation: "image.generate", params: { prompt: "x", output: "n.png" }, routing: { policy: "cheapest", execution: "prefer_cloud", maxCostUsd: "0.01" } },
      { cwd, via: "cli" },
    );
    if (refused.ok) throw new Error("expected a refusal with no provider key set");
    const decision = refused.failure.data?.routing;
    expect(refused.failure.code).toBe("NO_ELIGIBLE_PROVIDER");
    expectValid(validateReceipt, { ...mock, routing: decision });

    const candidate = routing.candidates[0];
    expect(validateReceipt({ ...mock, routing: { ...routing, version: "2" } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, policy: "fastest" } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, score: 0.9 } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, maxCostUsd: 0.01 } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, placement: { ...routing.placement, effective: "edge" } } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, candidates: [{ ...candidate, reason: { code: "best_quality", message: "x" } }] } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, candidates: [{ ...candidate, estimate: { status: "unknown", usd: "0.10", basis: "none", source: "x" } }] } })).toBe(false);
    expect(validateReceipt({ ...mock, routing: { ...routing, candidates: [{ ...candidate, estimate: { status: "estimated", basis: "catalog", source: "x" } }] } })).toBe(false);
    const withoutRule: Record<string, unknown> = { ...routing };
    delete withoutRule.rule;
    expect(validateReceipt({ ...mock, routing: withoutRule })).toBe(false);
  });

  it("validate a mock receipt and reject a malformed one", async () => {
    const mock = await receipt("image.generate", { provider: "mock", prompt: "schema", width: 32, height: 16, output: "m.png" });
    expect(mock.schemaVersion).toBe(CONTRACT_VERSION);
    expectValid(validateReceipt, mock);

    expect(validateReceipt({ ...mock, schemaVersion: "0" })).toBe(false);
    expect(validateReceipt({ ...mock, cost: { usd: 0, basis: "none" } })).toBe(false);
    expect(validateReceipt({ ...mock, outputs: [{ ...mock.outputs[0], hash: { algorithm: "md5", value: "x" } }] })).toBe(false);
    expect(validateReceipt({ ...mock, apiKey: "sk-secret" })).toBe(false);
    // A receipt built by a durable job names it.
    expectValid(validateReceipt, { ...mock, jobId: "job_test" });
    expect(validateReceipt({ ...mock, jobId: "" })).toBe(false);
    expectValid(validateReceipt, { ...mock, operation: "video.generate" });
    const withoutId: Record<string, unknown> = { ...mock };
    delete withoutId.executionId;
    expect(validateReceipt(withoutId)).toBe(false);
  });

  it("validate a job receipt carrying caller context and the runtime identity, and reject malformed ones", async () => {
    const mock = await receipt("image.generate", { provider: "mock", prompt: "caller", width: 16, height: 16, output: "c.png" });
    // A synchronous execution outside a runtime carries neither.
    expect(mock.caller).toBeUndefined();
    expect(mock.runtime).toBeUndefined();

    const caller = { application: "Studio app", correlationId: "run/../42", externalProjectRef: "https://example.test/p?id=ü" };
    const runtime = { id: `rt_${"0123456789abcdef".repeat(2)}` };
    expectValid(validateReceipt, { ...mock, jobId: "job_test", caller, runtime });
    // Every caller member is optional; an empty context and a partial one validate.
    expectValid(validateReceipt, { ...mock, jobId: "job_test", caller: {}, runtime });
    expectValid(validateReceipt, { ...mock, jobId: "job_test", caller: { correlationId: "c-1" } });

    expect(validateReceipt({ ...mock, caller: { ...caller, tenant: "x" } })).toBe(false);
    expect(validateReceipt({ ...mock, caller: { application: 7 } })).toBe(false);
    expect(validateReceipt({ ...mock, caller: { application: "" } })).toBe(false);
    expect(validateReceipt({ ...mock, caller: { application: "x".repeat(257) } })).toBe(false);
    expect(validateReceipt({ ...mock, caller: "studio" })).toBe(false);
    expect(validateReceipt({ ...mock, runtime: {} })).toBe(false);
    expect(validateReceipt({ ...mock, runtime: { id: "runtime-1" } })).toBe(false);
    expect(validateReceipt({ ...mock, runtime: { ...runtime, token: "x" } })).toBe(false);
  });

  it("validate the accounting of a receipt and reject float or invented amounts", async () => {
    const mock = await receipt("image.generate", { provider: "mock", prompt: "accounting", width: 8, height: 8, output: "a.png" });
    expect(mock.accounting).toEqual({ policy: { outcome: "allowed", rules: [] }, reservation: null, cost: { status: "confirmed", usd: "0.00", basis: "none" } });
    expectValid(validateReceipt, mock);

    const accounting = mock.accounting;
    if (!accounting) throw new Error("expected accounting on the receipt");
    // A job's receipt carries its reservation and the approval that released it.
    expectValid(validateReceipt, {
      ...mock,
      accounting: {
        policy: { outcome: "approval_required", rules: ["approval_threshold"], approvedBy: { via: "cli", at: "2026-12-12T00:00:00.000Z" } },
        reservation: { usd: "0.25", state: "committed" },
        cost: { status: "committed", usd: "0.25", basis: "estimate" },
      },
    });
    expectValid(validateReceipt, { ...mock, accounting: { ...accounting, cost: { status: "unknown", basis: "upper-bound" } } });

    // Unknown carries no amount; every other status carries one, as a decimal string.
    expect(validateReceipt({ ...mock, accounting: { ...accounting, cost: { status: "unknown", usd: "0.07", basis: "upper-bound" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, cost: { status: "confirmed", basis: "none" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, cost: { status: "confirmed", usd: 0, basis: "none" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, reservation: { usd: "1e-3", state: "reserved" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, reservation: { usd: "-1.00", state: "reserved" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, reservation: { usd: "0.10", state: "spent" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, cost: { ...accounting.cost, status: "billed" } } })).toBe(false);
    expect(validateReceipt({ ...mock, accounting: { ...accounting, policy: { outcome: "denied", rules: [] } } })).toBe(false);
  });

  it("validate a real-adapter receipt over the fake network", async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    delete process.env.VIBE_TAKES;
    const net = createFakeProviderNetwork();
    net.install();
    try {
      const real = await receipt("image.generate", { provider: "openai", prompt: "schema", output: "r.png" });
      expect(real.takeId).toBeDefined();
      expectValid(validateReceipt, real);
      expect(JSON.stringify(real)).not.toContain("test-openai");

      const failed = await receipt("image.generate", { provider: "openai", prompt: "schema", size: "1024x1024", output: "f.png" });
      expect(failed.status).toBe("failed");
      expectValid(validateReceipt, failed);
    } finally {
      net.uninstall();
    }
  });

  it.skipIf(!ffmpegToolsAvailable())("validate local operation receipts", async () => {
    await receipt("image.generate", { provider: "mock", prompt: "schema", width: 64, height: 64, output: "in.png" });
    expectValid(validateReceipt, await receipt("media.resize", { input: "in.png", width: 32, height: 32, output: "out.png" }));
    expectValid(validateReceipt, await receipt("media.thumbnail", { input: "in.png", width: 16, height: 9, output: "thumb.jpg" }));
    expectValid(validateReceipt, await receipt("media.inspect", { input: "in.png" }));
  });

  it.skipIf(!ffmpegToolsAvailable())("validate the mock video and media.transcode receipts", async () => {
    await receipt("image.generate", { provider: "mock", prompt: "schema", width: 64, height: 36, output: "frame.png" });
    const clip = await receipt("video.generate", { provider: "mock", prompt: "schema", image: "frame.png", output: "clip.mp4", duration: 1 });
    expect(clip).toMatchObject({ status: "completed", provider: "mock" });
    expectValid(validateReceipt, clip);
    const transcoded = await receipt("media.transcode", { input: "clip.mp4", output: "clip.mov" });
    expect(transcoded).toMatchObject({ status: "completed", operation: "media.transcode" });
    expectValid(validateReceipt, transcoded);
  });
});

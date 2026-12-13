/**
 * The job and runtime MCP tools through the dispatcher, against an
 * in-process runtime on a temp state directory: job_submit runs a mock
 * image job, job_inspect shows it completed with a receipt and artifact
 * references (no media bytes), job_events reads after a sequence number,
 * job_list and runtime_status count it, job_cancel on a finished job is
 * refused, and job_submit with no runtime is RUNTIME_NOT_RUNNING.
 *
 * The routing argument: operation_validate, operation_estimate,
 * operation_execute and job_submit list an optional routing object with
 * the request schema's members, pass it through unchanged (the job keeps
 * it, records the decision validate returns, and copies it to the
 * receipt), and refuse a malformed one before anything runs.
 *
 * The outcome argument: the same four tools list an optional outcome
 * object with the request schema's members, pass it through unchanged (a
 * job keeps it on its request and exposes its loop state as outcome on
 * job_submit, job_inspect and job_list), and refuse a malformed one before
 * anything runs, by the tool's schema or with the contract's USAGE_ERROR.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ffmpegToolsAvailable } from "../../commands/_shared/ffmpeg-gate.js";
import { startRuntime, type RuntimeHandle } from "../../runtime/runtime.js";
import { buildMcpDispatcher, manifestToMcpTools } from "../adapters/mcp.js";
import { manifest } from "./index.js";

let root: string;
let cwd: string;
let stateDir: string;
let runtime: RuntimeHandle | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-job-mcp-"));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The tools take no state directory: they use the configured one.
  vi.stubEnv("VIBEFRAME_RUNTIME_DIR", stateDir);
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; result: Record<string, unknown> }> {
  const dispatch = buildMcpDispatcher(manifest);
  const response = await dispatch(name, args);
  const text = response.content[0].text;
  return { text, result: JSON.parse(text) as Record<string, unknown> };
}

const mockParams = { provider: "mock", prompt: "mcp job", width: 32, height: 16, output: "job.png" };

interface ToolJob {
  id: string;
  state: string;
  artifacts: Array<{ path: string; bytes: number; mimeType: string; hash: { algorithm: string; value: string } }>;
  receipt?: { status: string; jobId?: string; outputs: unknown[] } | null;
  history?: Array<{ to: string }>;
}

describe("job tools on a running runtime", () => {
  it("submits a mock image job and inspects, lists, and reads its events", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });

    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams, wait: true });
    expect(submitted.result).toMatchObject({ success: true, replay: false, costUsd: 0 });
    const id = (submitted.result.job as ToolJob).id;
    expect((submitted.result.job as ToolJob).state).toBe("completed");

    const inspected = await call("job_inspect", { id });
    expect(inspected.result).toMatchObject({ success: true, runtimeRunning: true });
    const job = inspected.result.job as ToolJob;
    expect(job.state).toBe("completed");
    expect(job.receipt).toMatchObject({ status: "completed", jobId: id });
    expect(job.history?.map((entry) => entry.to)).toEqual(["queued", "running", "completed"]);
    const bytes = readFileSync(join(cwd, "job.png"));
    expect(job.artifacts).toEqual([
      expect.objectContaining({
        path: join(cwd, "job.png"),
        bytes: bytes.length,
        mimeType: "image/png",
        hash: { algorithm: "sha256", value: createHash("sha256").update(bytes).digest("hex") },
      }),
    ]);
    // References only: no media bytes, base64 or otherwise, in the payload.
    expect(inspected.text).not.toContain(bytes.toString("base64").slice(0, 24));
    expect(inspected.text.length).toBeLessThan(8_000);

    const all = await call("job_events", { id });
    const events = all.result.events as Array<{ seq: number; state?: string }>;
    expect(events.map((event) => event.state)).toEqual(["queued", "running", "completed"]);
    const seqs = events.map((event) => event.seq);
    expect(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])).toBe(true);
    const later = await call("job_events", { id, after: seqs[0] });
    expect((later.result.events as Array<{ seq: number }>).map((event) => event.seq)).toEqual(seqs.slice(1));

    const listed = await call("job_list", {});
    expect(listed.result).toMatchObject({ success: true, runtimeRunning: true });
    expect((listed.result.jobs as ToolJob[]).map((entry) => [entry.id, entry.state])).toEqual([[id, "completed"]]);
    expect((listed.result.jobs as ToolJob[])[0].receipt).toBeUndefined();
    expect((listed.result.counts as Record<string, number>).completed).toBe(1);

    const status = await call("runtime_status", {});
    expect(status.result).toMatchObject({ success: true, running: true, pid: process.pid, port: runtime.port });
    expect((status.result.counts as Record<string, number>).completed).toBe(1);

    const cancelled = await call("job_cancel", { id });
    expect(cancelled.result).toMatchObject({ success: false, code: "JOB_ALREADY_TERMINAL" });
  });

  it("returns the existing job for a repeated idempotency key", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const first = await call("job_submit", { operation: "image.generate", params: mockParams, idempotencyKey: "same" });
    const second = await call("job_submit", { operation: "image.generate", params: mockParams, idempotencyKey: "same" });
    expect(second.result).toMatchObject({ success: true, replay: true });
    expect((second.result.job as ToolJob).id).toBe((first.result.job as ToolJob).id);
  });
});

describe("job tools without a runtime", () => {
  it("job_submit fails with RUNTIME_NOT_RUNNING; reads and runtime_status still answer", async () => {
    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams });
    expect(submitted.result).toMatchObject({ success: false, code: "RUNTIME_NOT_RUNNING" });

    const listed = await call("job_list", {});
    expect(listed.result).toMatchObject({ success: true, jobs: [], runtimeRunning: false });

    const status = await call("runtime_status", {});
    expect(status.result).toMatchObject({ success: true, running: false, startHint: "vibe runtime start" });

    const inspected = await call("job_inspect", { id: "job_missing" });
    expect(inspected.result).toMatchObject({ success: false, code: "JOB_NOT_FOUND" });
  });
});

describe("job tools stay inside the agent's workspace", () => {
  it("ignore a stateDir argument and use the configured state directory", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const elsewhere = join(root, "planted-state");
    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams, wait: true, stateDir: elsewhere });
    expect(submitted.result).toMatchObject({ success: true, stateDir });
    const status = await call("runtime_status", { stateDir: elsewhere });
    expect(status.result).toMatchObject({ success: true, running: true, stateDir });
  });

  it("do not show, cancel, or retry a job submitted from another workspace", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const other = join(root, "other-project");
    mkdirSync(other);
    // A CLI user's job in another project: an agent here must not see or touch it.
    const foreign = await runtime.engine.submit({ operation: "image.generate", params: { ...mockParams, output: "foreign.png" }, cwd: other, via: "cli" });
    expect(foreign.ok).toBe(true);
    await runtime.engine.idle();
    const id = (foreign as { job: { id: string } }).job.id;

    for (const [tool, args] of [
      ["job_inspect", { id }],
      ["job_events", { id }],
      ["job_cancel", { id }],
      ["job_retry", { id }],
    ] as const) {
      const response = await call(tool, args);
      expect(response.result, tool).toMatchObject({ success: false, code: "JOB_NOT_FOUND" });
    }
    const listed = await call("job_list", {});
    expect(listed.result).toMatchObject({ success: true, jobs: [] });
    expect(Object.values(listed.result.counts as Record<string, number>).every((n) => n === 0)).toBe(true);

    const own = await call("job_submit", { operation: "image.generate", params: mockParams, wait: true });
    const ownId = (own.result.job as ToolJob).id;
    const mine = await call("job_list", {});
    expect((mine.result.jobs as ToolJob[]).map((job) => job.id)).toEqual([ownId]);
  });

  it("mark job_retry with the same cost tier as job_submit, since a retry can be billed again", () => {
    const tools = Object.fromEntries(manifest.map((tool) => [tool.name, tool]));
    expect(tools.job_retry.cost).toBe("high");
    expect(tools.job_retry.cost).toBe(tools.job_submit.cost);
    expect(tools.job_retry.description).toMatch(/billed again/);
  });
});

describe("the routing argument of the operation and job tools", () => {
  const ROUTED_TOOLS = ["operation_validate", "operation_estimate", "operation_execute", "job_submit"];
  // The mock provider runs only when a request names it; naming it in prefer is enough.
  const routedParams = { prompt: "routed job", width: 32, height: 16, output: "routed.png" };
  const routing = { prefer: ["mock"], execution: "prefer_local" };

  it("is an optional object with the request schema's members on each tool", () => {
    const tools = Object.fromEntries(manifestToMcpTools(manifest).map((tool) => [tool.name, tool]));
    for (const name of ROUTED_TOOLS) {
      const schema = tools[name].inputSchema;
      expect(schema.required, name).not.toContain("routing");
      expect(schema.properties.routing, name).toMatchObject({
        type: "object",
        properties: {
          policy: { type: "string", enum: ["cheapest", "preference"] },
          prefer: { type: "array", items: { type: "string" } },
          execution: { type: "string", enum: ["local_only", "cloud_only", "prefer_local", "prefer_cloud", "any"] },
          maxCostUsd: { type: "string" },
        },
        required: [],
      });
      expect(tools[name].description, name).toMatch(/routing/);
    }
  });

  it("passes through job_submit unchanged: the job keeps it and records the decision operation_validate returns, as does its receipt", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const validated = await call("operation_validate", { operation: "image.generate", params: routedParams, routing });
    expect(validated.result).toMatchObject({ success: true, provider: "mock", routing: { policy: "preference", winner: { provider: "mock" } } });

    const submitted = await call("job_submit", { operation: "image.generate", params: routedParams, routing, wait: true });
    expect(submitted.result).toMatchObject({ success: true, job: { state: "completed", provider: "mock" } });
    expect((submitted.result.job as { routing: unknown }).routing).toEqual(validated.result.routing);

    const id = (submitted.result.job as ToolJob).id;
    const inspected = await call("job_inspect", { id });
    const job = inspected.result.job as ToolJob & { request: { routing?: unknown }; routing?: unknown; receipt?: { routing?: unknown } };
    expect(job.request.routing).toEqual(routing);
    expect(job.routing).toEqual(validated.result.routing);
    expect(job.receipt?.routing).toEqual(validated.result.routing);
  });

  it("refuses a routing member the schema rejects before anything runs, and one only the contract rejects with its USAGE_ERROR on every tool", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const dispatch = buildMcpDispatcher(manifest);
    for (const name of ROUTED_TOOLS) {
      const response = await dispatch(name, { operation: "image.generate", params: routedParams, routing: { policy: "fastest" } });
      expect(response.content[0].text, name).toMatch(new RegExp(`^${name} failed: routing.policy`));
      const unknown = await dispatch(name, { operation: "image.generate", params: routedParams, routing: { quality: "best" } });
      expect(unknown.content[0].text, name).toMatch(new RegExp(`^${name} failed: routing`));
    }
    // Valid for the schema, refused by the contract's parser: prefer belongs to the preference policy.
    const refusals = [];
    for (const name of ROUTED_TOOLS) {
      const refused = await call(name, { operation: "image.generate", params: routedParams, routing: { policy: "cheapest", prefer: ["mock"] } });
      refusals.push({ code: refused.result.code, error: refused.result.error });
    }
    expect(refusals).toEqual(ROUTED_TOOLS.map(() => ({ code: "USAGE_ERROR", error: "routing.prefer applies to the preference policy, not cheapest." })));
    expect(runtime.store.listJobs()).toEqual([]);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("the outcome argument of the operation and job tools", () => {
  const OUTCOME_TOOLS = ["operation_validate", "operation_estimate", "operation_execute", "job_submit"];

  it("is an optional object with the request schema's members on each tool", () => {
    const tools = Object.fromEntries(manifestToMcpTools(manifest).map((tool) => [tool.name, tool]));
    for (const name of OUTCOME_TOOLS) {
      const schema = tools[name].inputSchema;
      expect(schema.required, name).not.toContain("outcome");
      const outcome = schema.properties.outcome as { type: string; properties: Record<string, { type?: string; properties?: Record<string, unknown> }> };
      expect(outcome, name).toMatchObject({
        type: "object",
        required: [],
        properties: {
          requirements: { type: "object" },
          attempts: { type: "object", properties: { max: { type: "number" } }, required: ["max"] },
          maxSpendUsd: { type: "string" },
          semantic: { type: "object", properties: { evaluator: { type: "string" } } },
        },
      });
      expect(Object.keys(outcome.properties.requirements.properties ?? {}), name).toEqual(["format", "resolution", "aspectRatio", "durationSeconds", "audio", "artifactCount"]);
      expect(tools[name].description, name).toMatch(/outcome/);
    }
  });

  it("refuses an outcome the schema rejects before anything runs, and one only the contract rejects with its USAGE_ERROR on every tool", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const dispatch = buildMcpDispatcher(manifest);
    for (const name of OUTCOME_TOOLS) {
      const unknown = await dispatch(name, { operation: "image.generate", params: mockParams, outcome: { requirements: { colour: "blue" } } });
      expect(unknown.content[0].text, name).toMatch(new RegExp(`^${name} failed: outcome.requirements`));
      const tooMany = await dispatch(name, { operation: "image.generate", params: mockParams, outcome: { attempts: { max: 11 } } });
      expect(tooMany.content[0].text, name).toMatch(new RegExp(`^${name} failed: outcome.attempts.max`));
    }
    // Valid for the schema, refused by the contract's parser: a still image has no duration.
    const refusals = [];
    for (const name of OUTCOME_TOOLS) {
      const refused = await call(name, { operation: "image.generate", params: mockParams, outcome: { requirements: { durationSeconds: { max: 3 } } } });
      refusals.push({ code: refused.result.code, error: refused.result.error });
    }
    expect(refusals).toEqual(
      OUTCOME_TOOLS.map(() => ({ code: "USAGE_ERROR", error: "outcome.requirements.durationSeconds cannot apply to image.generate: its output has no duration." })),
    );
    expect(runtime.store.listJobs()).toEqual([]);
    expect(readdirSync(cwd)).toEqual([]);
  });

  // validate refuses a contract where FFmpeg is missing, since nothing could measure it.
  it.skipIf(!ffmpegToolsAvailable())("accepts a valid outcome on validate and estimate without running anything", async () => {
    const outcome = { requirements: { format: "image/png", resolution: { width: 32, height: 16 } }, maxSpendUsd: "0.00" };
    const validated = await call("operation_validate", { operation: "image.generate", params: mockParams, outcome });
    expect(validated.result).toMatchObject({ success: true, valid: true, provider: "mock" });
    const estimated = await call("operation_estimate", { operation: "image.generate", params: mockParams, outcome });
    expect(estimated.result).toMatchObject({ success: true, estimate: { status: "estimated", usd: "0.00" } });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.skipIf(!ffmpegToolsAvailable())("passes through operation_execute and job_submit: a met contract completes, an unmet one is partial and the job is not completed", async () => {
    const met = { requirements: { format: "image/png", resolution: { width: 32, height: 16 }, aspectRatio: "2:1" } };
    const executed = await call("operation_execute", { operation: "image.generate", params: { ...mockParams, output: "met.png" }, outcome: met });
    expect(executed.result).toMatchObject({ success: true, receipt: { status: "completed", outcome: { contract: met, stopReason: "outcome_met" } } });
    const partial = await call("operation_execute", { operation: "image.generate", params: { ...mockParams, output: "square.png" }, outcome: { requirements: { aspectRatio: "1:1" } } });
    expect(partial.result).toMatchObject({ success: false, data: { receipt: { status: "partial", outcome: { verdicts: { compliance: { status: "failed" } } } } } });

    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const unmet = { requirements: { aspectRatio: "1:1" }, attempts: { max: 2 } };
    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams, outcome: unmet, wait: true });
    expect(submitted.result).toMatchObject({ success: true });
    const compact = submitted.result.job as ToolJob & { error: { code: string } | null; outcome?: { attempts: unknown[]; stopReason?: string } };
    expect(compact.state).toBe("failed");
    expect(compact.error?.code).toBe("OUTCOME_UNMET");
    expect(compact.outcome?.attempts.length).toBeGreaterThanOrEqual(1);
    expect(compact.outcome?.stopReason).toBeDefined();

    const inspected = await call("job_inspect", { id: compact.id });
    const job = inspected.result.job as ToolJob & { request: { outcome?: unknown }; outcome?: unknown };
    expect(job.request.outcome).toEqual(unmet);
    expect(job.outcome).toEqual(compact.outcome);
    expect(job.receipt).toMatchObject({ status: "partial", outcome: { contract: unmet } });
    const listed = await call("job_list", {});
    expect((listed.result.jobs as Array<{ id: string; outcome?: unknown }>).find((entry) => entry.id === compact.id)?.outcome).toEqual(compact.outcome);
  });
});

/**
 * The job and runtime MCP tools through the dispatcher, against an
 * in-process runtime on a temp state directory: job_submit runs a mock
 * image job, job_inspect shows it completed with a receipt and artifact
 * references (no media bytes), job_events reads after a sequence number,
 * job_list and runtime_status count it, job_cancel on a finished job is
 * refused, and job_submit with no runtime is RUNTIME_NOT_RUNNING.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRuntime, type RuntimeHandle } from "../../runtime/runtime.js";
import { buildMcpDispatcher } from "../adapters/mcp.js";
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
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  vi.restoreAllMocks();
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

    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams, wait: true, stateDir });
    expect(submitted.result).toMatchObject({ success: true, replay: false, costUsd: 0, stateDir });
    const id = (submitted.result.job as ToolJob).id;
    expect((submitted.result.job as ToolJob).state).toBe("completed");

    const inspected = await call("job_inspect", { id, stateDir });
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

    const all = await call("job_events", { id, stateDir });
    const events = all.result.events as Array<{ seq: number; state?: string }>;
    expect(events.map((event) => event.state)).toEqual(["queued", "running", "completed"]);
    const seqs = events.map((event) => event.seq);
    expect(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])).toBe(true);
    const later = await call("job_events", { id, after: seqs[0], stateDir });
    expect((later.result.events as Array<{ seq: number }>).map((event) => event.seq)).toEqual(seqs.slice(1));

    const listed = await call("job_list", { stateDir });
    expect(listed.result).toMatchObject({ success: true, runtimeRunning: true });
    expect((listed.result.jobs as ToolJob[]).map((entry) => [entry.id, entry.state])).toEqual([[id, "completed"]]);
    expect((listed.result.jobs as ToolJob[])[0].receipt).toBeUndefined();
    expect((listed.result.counts as Record<string, number>).completed).toBe(1);

    const status = await call("runtime_status", { stateDir });
    expect(status.result).toMatchObject({ success: true, running: true, pid: process.pid, port: runtime.port, stateDir });
    expect((status.result.counts as Record<string, number>).completed).toBe(1);

    const cancelled = await call("job_cancel", { id, stateDir });
    expect(cancelled.result).toMatchObject({ success: false, code: "JOB_ALREADY_TERMINAL" });
  });

  it("returns the existing job for a repeated idempotency key", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const first = await call("job_submit", { operation: "image.generate", params: mockParams, idempotencyKey: "same", stateDir });
    const second = await call("job_submit", { operation: "image.generate", params: mockParams, idempotencyKey: "same", stateDir });
    expect(second.result).toMatchObject({ success: true, replay: true });
    expect((second.result.job as ToolJob).id).toBe((first.result.job as ToolJob).id);
  });
});

describe("job tools without a runtime", () => {
  it("job_submit fails with RUNTIME_NOT_RUNNING; reads and runtime_status still answer", async () => {
    const submitted = await call("job_submit", { operation: "image.generate", params: mockParams, stateDir });
    expect(submitted.result).toMatchObject({ success: false, code: "RUNTIME_NOT_RUNNING" });

    const listed = await call("job_list", { stateDir });
    expect(listed.result).toMatchObject({ success: true, jobs: [], runtimeRunning: false });

    const status = await call("runtime_status", { stateDir });
    expect(status.result).toMatchObject({ success: true, running: false, startHint: `vibe runtime start --state-dir ${stateDir}` });

    const inspected = await call("job_inspect", { id: "job_missing", stateDir });
    expect(inspected.result).toMatchObject({ success: false, code: "JOB_NOT_FOUND" });
  });
});

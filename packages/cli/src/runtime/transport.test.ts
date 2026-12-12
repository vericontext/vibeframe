/**
 * The client-to-runtime transport: the listener is bound to 127.0.0.1, a
 * wrong token, a malformed line, or an oversized line is refused without
 * touching the store, a client with no runtime to talk to gets
 * RUNTIME_NOT_RUNNING with the command that starts one, and a second
 * runtime on the same state directory is refused while the first keeps
 * serving.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RuntimeAlreadyRunningError, readRuntimeLock } from "../jobs/lock.js";
import { callRuntime, pingHolder } from "./client.js";
import { executeJobApprove, executeJobInspect, executeJobList, executeJobReject, executeJobSubmit, executeRuntimeStatus } from "./executors.js";
import { MAX_LINE_BYTES, RUNTIME_METHODS } from "./protocol.js";
import { startRuntime, type RuntimeHandle } from "./runtime.js";

let root: string;
let stateDir: string;
let cwd: string;
const live: RuntimeHandle[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-transport-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
});

afterEach(async () => {
  for (const runtime of live.splice(0)) await runtime.stop();
  rmSync(root, { recursive: true, force: true });
});

async function start(): Promise<RuntimeHandle> {
  const runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
  live.push(runtime);
  return runtime;
}

/** Write raw bytes to the runtime's port and collect what it answers until it closes or a line arrives. */
function raw(port: number, payload: string | Buffer): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let text = "";
    const done = () => {
      socket.destroy();
      resolve(
        text
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      );
    };
    socket.on("data", (chunk) => {
      text += chunk.toString("utf-8");
      if (text.endsWith("\n")) done();
    });
    socket.on("close", done);
    socket.on("error", (error) => (text ? done() : reject(error)));
    socket.write(payload);
  });
}

const submitLine = (token: string) =>
  `${JSON.stringify({
    id: 1,
    token,
    method: "submit",
    params: { operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png" }, cwd, via: "cli" },
  })}\n`;

describe("transport", () => {
  it("listens on 127.0.0.1 only and publishes its port and token in the lock", async () => {
    const runtime = await start();
    expect(runtime.host).toBe("127.0.0.1");
    const holder = await readRuntimeLock(stateDir);
    expect(holder).toMatchObject({ pid: process.pid, nonce: runtime.nonce, port: runtime.port });
    expect(holder?.token).toMatch(/^[0-9a-f]{64}$/);
    const ping = await pingHolder(holder!);
    expect(ping).toMatchObject({ nonce: runtime.nonce, pid: process.pid });
  });

  it("refuses a wrong token, a malformed line, and an oversized line without touching the store", async () => {
    const runtime = await start();
    const [wrong] = await raw(runtime.port, submitLine("not-the-token"));
    expect(wrong).toMatchObject({ id: 1, ok: false, error: { code: "RUNTIME_UNAUTHORIZED" } });

    const [malformed] = await raw(runtime.port, "{not json\n");
    expect(malformed).toMatchObject({ ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });

    const holder = await readRuntimeLock(stateDir);
    const [unknownMethod] = await raw(runtime.port, `${JSON.stringify({ id: 2, token: holder!.token, method: "shutdown" })}\n`);
    expect(unknownMethod).toMatchObject({ id: 2, ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });

    const [oversized] = await raw(runtime.port, Buffer.alloc(MAX_LINE_BYTES + 16, 0x61));
    expect(oversized).toMatchObject({ ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });

    expect(runtime.store.listJobs()).toEqual([]);
    const ping = await callRuntime(stateDir, "ping");
    expect(ping.ok).toBe(true);
  });

  it("accepts a request with the right token and serves reads while running", async () => {
    const runtime = await start();
    const submitted = await executeJobSubmit({
      stateDir,
      operation: "image.generate",
      params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png" },
      cwd,
      via: "cli",
      wait: true,
      waitPollMs: 10,
      waitTimeoutMs: 5_000,
    });
    if (!submitted.success) throw new Error(submitted.error);
    expect(submitted.job.state).toBe("completed");
    expect(runtime.store.getJob(submitted.job.id)?.state).toBe("completed");

    const status = await executeRuntimeStatus({ stateDir });
    expect(status).toMatchObject({ running: true, pid: process.pid, port: runtime.port, stateDir });
    expect(status.counts.completed).toBe(1);
  });

  it("reports RUNTIME_NOT_RUNNING with the start command when nothing is listening, and reads still answer", async () => {
    const called = await callRuntime(stateDir, "ping");
    expect(called.ok).toBe(false);
    if (!called.ok) {
      expect(called.failure.code).toBe("RUNTIME_NOT_RUNNING");
      expect(called.failure.suggestion).toContain(`vibe runtime start --state-dir ${stateDir}`);
    }
    const submitted = await executeJobSubmit({ stateDir, operation: "image.generate", params: {}, cwd, via: "cli" });
    expect(submitted.success ? "ok" : submitted.failure.code).toBe("RUNTIME_NOT_RUNNING");

    // A runtime that ran a job and stopped: reads answer from the store.
    const runtime = await start();
    const done = await executeJobSubmit({
      stateDir,
      operation: "image.generate",
      params: { provider: "mock", prompt: "y", width: 8, height: 8, output: "y.png" },
      cwd,
      via: "cli",
      wait: true,
      waitPollMs: 10,
      waitTimeoutMs: 5_000,
    });
    if (!done.success) throw new Error(done.error);
    await runtime.stop();
    live.splice(live.indexOf(runtime), 1);

    const after = await callRuntime(stateDir, "ping");
    expect(after.ok ? "ok" : after.failure.code).toBe("RUNTIME_NOT_RUNNING");
    const inspected = await executeJobInspect({ stateDir, id: done.job.id });
    if (!inspected.success) throw new Error(inspected.error);
    expect(inspected).toMatchObject({ runtimeRunning: false, job: { state: "completed" } });
    const listed = await executeJobList({ stateDir });
    if (!listed.success) throw new Error(listed.error);
    expect(listed.jobs.map((j) => j.id)).toEqual([done.job.id]);
    expect((await executeRuntimeStatus({ stateDir })).running).toBe(false);
  });

  it("answers approve and reject: parameter checks, a missing job, and a job that does not wait for approval", async () => {
    expect(RUNTIME_METHODS).toEqual(expect.arrayContaining(["approve", "reject"]));
    const notRunning = await executeJobApprove({ stateDir, id: "job_x", via: "cli" });
    expect(notRunning.success ? "ok" : notRunning.failure.code).toBe("RUNTIME_NOT_RUNNING");

    const runtime = await start();
    const holder = await readRuntimeLock(stateDir);
    const line = (method: string, params: Record<string, unknown>) => `${JSON.stringify({ id: 7, token: holder!.token, method, params })}\n`;
    const [noId] = await raw(runtime.port, line("approve", { via: "cli" }));
    expect(noId).toMatchObject({ id: 7, ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });
    const [badVia] = await raw(runtime.port, line("reject", { id: "job_x", via: "web" }));
    expect(badVia).toMatchObject({ id: 7, ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });
    const [badReason] = await raw(runtime.port, line("reject", { id: "job_x", via: "cli", reason: 3 }));
    expect(badReason).toMatchObject({ id: 7, ok: false, error: { code: "RUNTIME_PROTOCOL_ERROR" } });

    const missing = await callRuntime(stateDir, "approve", { id: "job_missing", via: "cli" });
    expect(missing.ok ? "ok" : missing.failure.code).toBe("JOB_NOT_FOUND");

    const done = await executeJobSubmit({
      stateDir,
      operation: "image.generate",
      params: { provider: "mock", prompt: "z", width: 8, height: 8, output: "z.png" },
      cwd,
      via: "cli",
      wait: true,
      waitPollMs: 10,
      waitTimeoutMs: 5_000,
    });
    if (!done.success) throw new Error(done.error);
    const approved = await executeJobApprove({ stateDir, id: done.job.id, via: "cli" });
    expect(approved.success ? "ok" : approved.failure.code).toBe("JOB_NOT_WAITING_APPROVAL");
    const rejected = await executeJobReject({ stateDir, id: done.job.id, via: "mcp", reason: "no" });
    expect(rejected.success ? "ok" : rejected.failure.code).toBe("JOB_NOT_WAITING_APPROVAL");
    expect(runtime.store.getJob(done.job.id)?.state).toBe("completed");
  });

  it("refuses a second runtime on the same state directory while the first keeps serving", async () => {
    const first = await start();
    await expect(startRuntime({ stateDir, pollIntervalMs: 60_000 })).rejects.toBeInstanceOf(RuntimeAlreadyRunningError);
    const ping = await callRuntime(stateDir, "ping");
    expect(ping.ok).toBe(true);
    if (ping.ok) expect(ping.result).toMatchObject({ nonce: first.nonce, pid: process.pid });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(first.nonce);
  });
});

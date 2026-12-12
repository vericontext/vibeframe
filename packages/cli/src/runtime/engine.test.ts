/**
 * The job engine with local operations (the mock image provider): a job
 * runs to a schema-valid receipt, a refused request creates no job, the
 * concurrency limit holds, cancel and retry refuse what they must, a retry
 * keeps the history, and a sync job a crash interrupted is failed with
 * RUNTIME_INTERRUPTED by the next runtime.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ACTIVE_STATES } from "../jobs/states.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { createJobEngine, lateCharge, type JobEngine, type JobEngineHooks } from "./engine.js";
import { startRuntime, type RuntimeHandle } from "./runtime.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let root: string;
let stateDir: string;
let cwd: string;
let store: JobStore | undefined;
const runtimes: RuntimeHandle[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-engine-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) runtime.abandon();
  store?.close();
  store = undefined;
  rmSync(root, { recursive: true, force: true });
});

function engineWith(options: { concurrency?: number; hooks?: JobEngineHooks } = {}): JobEngine {
  store = openJobStore(stateDir);
  return createJobEngine({ store, stateDir, concurrency: options.concurrency ?? 2, pollIntervalMs: 1000, hooks: options.hooks });
}

const mockParams = (output: string) => ({ provider: "mock", prompt: "a title card", width: 64, height: 36, output });

async function submitMock(engine: JobEngine, output: string): Promise<Job> {
  const result = await engine.submit({ operation: "image.generate", params: mockParams(output), cwd, via: "cli" });
  if (!result.ok) throw new Error(`submit refused: ${result.failure.code} ${result.failure.error}`);
  return result.job;
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => undefined as void;
  const wait = new Promise<void>((done) => {
    open = done;
  });
  return { wait, open };
}

const job = (id: string) => store!.getJob(id)!;
const states = (id: string) => job(id).history.map((h) => h.to);

describe("sync jobs", () => {
  it("runs a mock image job to a schema-valid receipt whose artifact hash is the file's sha256", async () => {
    const engine = engineWith();
    const submitted = await submitMock(engine, "card.png");
    await engine.tick();
    await engine.idle();

    const done = job(submitted.id);
    expect(done.state).toBe("completed");
    expect(states(done.id)).toEqual(["queued", "running", "completed"]);
    const receipt = done.receipt!;
    expect(validateReceipt(receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);
    expect(receipt.jobId).toBe(done.id);
    expect(receipt.status).toBe("completed");

    const path = join(cwd, "card.png");
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(done.artifacts).toEqual([{ hash: { algorithm: "sha256", value: sha256 }, bytes: readFileSync(path).length, mimeType: "image/png", path }]);
    expect(receipt.outputs[0].hash.value).toBe(sha256);
  });

  it("creates no job for a refused request", async () => {
    const engine = engineWith();
    const result = await engine.submit({ operation: "image.generate", params: { ...mockParams("x.png"), colour: "red" }, cwd, via: "cli" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("USAGE_ERROR");
    const unknown = await engine.submit({ operation: "image.paint", params: {}, cwd, via: "cli" });
    expect(unknown.ok).toBe(false);
    expect(store!.listJobs()).toEqual([]);
  });

  it("never runs more than the concurrency limit at once, and finishes every job", async () => {
    const limit = 2;
    const opened = gate();
    let maxActive = 0;
    const active = () => ACTIVE_STATES.reduce((sum, s) => sum + store!.countsByState()[s], 0);
    const engine = engineWith({
      concurrency: limit,
      hooks: {
        beforeRun: async () => {
          maxActive = Math.max(maxActive, active());
          await opened.wait;
        },
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await submitMock(engine, `card-${i}.png`)).id);
    await engine.tick();
    await engine.tick();
    expect(active()).toBe(limit);
    expect(store!.countsByState().queued).toBe(3);

    opened.open();
    await engine.idle();
    expect(maxActive).toBe(limit);
    expect(ids.map((id) => job(id).state)).toEqual(Array(5).fill("completed"));
  });
});

describe("cancel", () => {
  it("cancels a queued job", async () => {
    const held = gate();
    const engine = engineWith({ concurrency: 1, hooks: { beforeRun: () => held.wait } });
    const first = await submitMock(engine, "a.png");
    const second = await submitMock(engine, "b.png");
    expect(job(first.id).state).toBe("running");
    expect(job(second.id).state).toBe("queued");

    const cancelled = await engine.cancel(second.id);
    expect(cancelled.ok).toBe(true);
    expect(job(second.id).state).toBe("cancelled");

    // A running job is not cancellable; an unknown id is not found.
    const running = await engine.cancel(first.id);
    expect(running.ok ? "ok" : running.failure.code).toBe("JOB_NOT_CANCELLABLE");
    const missing = await engine.cancel("job_missing");
    expect(missing.ok ? "ok" : missing.failure.code).toBe("JOB_NOT_FOUND");

    held.open();
    await engine.idle();
    expect(job(first.id).state).toBe("completed");
    expect(job(second.id).state).toBe("cancelled");
  });

  it("refuses to cancel or retry a completed job", async () => {
    const engine = engineWith();
    const submitted = await submitMock(engine, "c.png");
    await engine.idle();
    const cancel = await engine.cancel(submitted.id);
    expect(cancel.ok ? "ok" : cancel.failure.code).toBe("JOB_ALREADY_TERMINAL");
    const retry = await engine.retry(submitted.id);
    expect(retry.ok ? "ok" : retry.failure.code).toBe("JOB_NOT_RETRYABLE");
    expect(job(submitted.id).state).toBe("completed");
  });
});

describe("retry", () => {
  it("re-queues a failed job with attempts + 1 and keeps its history", async () => {
    let first = true;
    const engine = engineWith({
      hooks: {
        // The output appears between submit and start, so the re-check at start refuses the first attempt.
        beforeRun: () => {
          if (first) writeFileSync(join(cwd, "d.png"), "taken");
          first = false;
        },
      },
    });
    const submitted = await submitMock(engine, "d.png");
    await engine.idle();
    const failed = job(submitted.id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe("USAGE_ERROR");
    expect(failed.attempts).toBe(1);

    rmSync(join(cwd, "d.png"));
    const retried = await engine.retry(submitted.id);
    expect(retried.ok).toBe(true);
    await engine.idle();

    const done = job(submitted.id);
    expect(done.state).toBe("completed");
    expect(done.attempts).toBe(2);
    expect(done.error).toBeNull();
    expect(states(done.id)).toEqual(["queued", "running", "failed", "queued", "running", "completed"]);
    expect(done.history.find((h) => h.reason === "retry")?.attempt).toBe(2);
  });
});

describe("recovery of sync jobs", () => {
  it("fails a job interrupted in running with RUNTIME_INTERRUPTED after a crash", async () => {
    const started = gate();
    const first = await startRuntime({
      stateDir,
      pollIntervalMs: 60_000,
      hooks: {
        beforeRun: () => {
          started.open();
          return new Promise<void>(() => undefined);
        },
      },
    });
    runtimes.push(first);
    const submitted = await first.engine.submit({ operation: "image.generate", params: mockParams("e.png"), cwd, via: "cli" });
    if (!submitted.ok) throw new Error(submitted.failure.error);
    await started.wait;
    expect(first.store.getJob(submitted.job.id)?.state).toBe("running");
    first.abandon();

    const second = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    runtimes.push(second);
    const recovered = second.store.getJob(submitted.job.id)!;
    expect(recovered.state).toBe("failed");
    expect(recovered.error?.code).toBe("RUNTIME_INTERRUPTED");
    expect(recovered.history.at(-1)?.reason).toMatch(/runtime stopped/);
    expect(second.recovery.actions).toEqual([expect.objectContaining({ jobId: submitted.job.id, from: "running", to: "failed" })]);
    await second.stop();
    runtimes.splice(runtimes.indexOf(second), 1);
  });
});

describe("lateCharge", () => {
  const reported = (usd: number) => ({ usd, currency: "USD" as const, basis: "reported" as const, verified: true });
  it("adds a reported charge above the estimate the job's end committed, and nothing at or below it", () => {
    const committed = { reservation: { usd: "0.50", state: "committed" as const } };
    expect(lateCharge(committed, reported(0.8))).toBe("0.30");
    expect(lateCharge(committed, reported(0.5))).toBeUndefined();
    expect(lateCharge(committed, reported(0.2))).toBeUndefined();
  });

  it("adds the whole charge when nothing was settled, and nothing for an estimate", () => {
    expect(lateCharge({}, reported(0.211))).toBe("0.211");
    expect(lateCharge({ reservation: { usd: "0.50", state: "released" } }, reported(0.1))).toBe("0.10");
    expect(lateCharge({}, { usd: 0.211, currency: "USD", basis: "estimate", verified: false })).toBeUndefined();
    expect(lateCharge({}, null)).toBeUndefined();
  });
});

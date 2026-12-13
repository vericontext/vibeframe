/**
 * Job store schema 3: workflow run records in the journal, jobs tagged with
 * the run and step that submitted them, and reservations checked against a
 * run's own budget (the group) next to the shared limit. A schema 2 journal
 * still opens, read-only and writable, with its ledger intact.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { crc32 } from "../execution/mock-image.js";
import {
  JOURNAL_FILE,
  JobStoreError,
  MIGRATIONS,
  STORE_SCHEMA_VERSION,
  hashJobRequest,
  openJobStore,
  type JobRequest,
  type JobStore,
} from "./store.js";
import { newWorkflowRunId, type WorkflowRunRecord } from "./workflow-runs.js";

let dir: string;
const open: JobStore[] = [];

function store(options: { readOnly?: boolean } = {}): JobStore {
  const s = openJobStore(dir, options);
  open.push(s);
  return s;
}

const request = (prompt = "a red kite"): JobRequest => ({
  operation: "video.generate",
  params: { prompt, provider: "runway", output: "kite.mp4" },
  cwd: "/work",
  via: "cli",
});

const journal = () => join(dir, JOURNAL_FILE);
const header = () => JSON.parse(readFileSync(journal(), "utf-8").split("\n")[0]) as { type: string; schemaVersion: number };

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "vibe-wf-store-")), "state");
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

function thrown(fn: () => unknown): JobStoreError {
  try {
    fn();
  } catch (error) {
    if (error instanceof JobStoreError) return error;
    throw error;
  }
  throw new Error("expected a JobStoreError");
}

function runRecord(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  const at = "2026-12-12T10:00:00.000Z";
  return {
    id: "wf_test_00000001",
    name: "mock image to video",
    version: "1",
    status: "running",
    definition: { version: 1, name: "mock image to video", steps: [{ id: "still", operation: "image.generate" }] },
    inputs: { prompt: "a paper boat" },
    definitionHash: "ab".repeat(32),
    sourcePath: "/work/flow.yaml",
    cwd: "/work",
    via: "cli",
    budgetUsd: "1.00",
    parallelism: 2,
    steps: { still: { status: "pending" } },
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

/** One run-tagged job, reserving `usd` under the run's budget `groupLimit` and the shared `limit`. */
function runJob(s: JobStore, runId: string, stepId: string, usd: string, groupLimit: string, limit: string | null = null) {
  return s.createJob({
    request: request(`${runId} ${stepId}`),
    workflow: { runId, stepId },
    reserve: { usd, limit, group: { id: runId, limit: groupLimit } },
  });
}

describe("schema 3", () => {
  it("is the current version, reached from 2 by an identity migration", () => {
    expect(STORE_SCHEMA_VERSION).toBe(6);
    const step = MIGRATIONS.find((m) => m.from === 2);
    expect(step).toBeDefined();
    const ops = [{ op: "budget" as const, kind: "reserve" as const, jobId: "job_x", usd: "0.10" }];
    expect(step!.up(ops)).toEqual(ops);
  });

  it("opens a hand-written schema version 2 journal read-only and writable, its ledger intact, and rewrites it at version 3", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const req = request();
    const m3Job = {
      id: "job_m3",
      operation: req.operation,
      request: req,
      requestHash: hashJobRequest(req),
      provider: "runway",
      model: null,
      state: "queued",
      history: [{ from: null, to: "queued", at, reason: "submitted", attempt: 1 }],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: "m3-key",
      cost: null,
      receipt: null,
      estimate: { status: "estimated", usd: "0.25", basis: "catalog", source: "test" },
      reservation: { usd: "0.25", state: "reserved" },
      policy: { outcome: "allowed", rules: ["max_spend"] },
      createdAt: at,
      updatedAt: at,
    };
    const ops = [
      { op: "put", job: m3Job },
      { op: "event", event: { seq: 1, jobId: "job_m3", at, type: "created", state: "queued", data: { operation: req.operation, attempt: 1 } } },
      { op: "budget", kind: "reserve", jobId: "job_m3", usd: "0.25", limit: "2.00" },
      { op: "event", event: { seq: 2, jobId: "job_m3", at, type: "reserved", state: "queued", data: { usd: "0.25", limit: "2.00" } } },
    ];
    const tx = { seq: 1, at, ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(journal(), `${JSON.stringify({ type: "header", schemaVersion: 2 })}\n${JSON.stringify(tx)}\n`, { mode: 0o600 });

    const ro = store({ readOnly: true });
    expect(ro.getJob("job_m3")).toMatchObject({ state: "queued", reservation: { usd: "0.25", state: "reserved" } });
    expect(ro.getJob("job_m3")!.workflow).toBeUndefined();
    expect(ro.budget("2.00")).toEqual({ limit: "2.00", reserved: "0.25", settled: "0.00", remaining: "1.75" });
    expect(ro.listWorkflowRuns()).toEqual([]);
    expect(header().schemaVersion).toBe(2);

    const s = store();
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });
    expect(s.findByIdempotencyKey("m3-key")?.id).toBe("job_m3");
    s.transition("job_m3", "running");
    s.transition("job_m3", "completed", {}, "done", { settle: { usd: "0.25", status: "committed" } });
    expect(s.budget("2.00")).toEqual({ limit: "2.00", reserved: "0.00", settled: "0.25", remaining: "1.75" });
    // An untagged job belongs to no run.
    expect(s.groupBudget("job_m3", "1.00")).toEqual({ limit: "1.00", reserved: "0.00", settled: "0.00", remaining: "1.00" });
    s.close();
    expect(store({ readOnly: true }).getJob("job_m3")!.state).toBe("completed");
  });
});

describe("workflow run records", () => {
  it("names runs wf_<base36 time>_<hex>", () => {
    const now = new Date("2026-12-12T10:00:00.000Z");
    const id = newWorkflowRunId(now);
    expect(id).toMatch(/^wf_[0-9a-z]+_[0-9a-f]{8}$/);
    expect(id.split("_")[1]).toBe(now.getTime().toString(36));
    expect(newWorkflowRunId(now)).not.toBe(id);
  });

  it("puts a whole record, reads it back, replaces it on the next put, and keeps it across reopen and in a read-only view", () => {
    const s = store();
    const first = runRecord();
    expect(s.putWorkflowRun(first)).toEqual(first);
    expect(s.getWorkflowRun(first.id)).toEqual(first);

    const job = s.createJob({ request: request(), workflow: { runId: first.id, stepId: "still" } });
    const updated: WorkflowRunRecord = {
      ...first,
      status: "completed",
      steps: { still: { status: "completed", jobId: job.id, requestHash: job.requestHash } },
      receipt: { schemaVersion: "1", status: "completed", totalUsd: "0.00" },
      updatedAt: "2026-12-12T10:01:00.000Z",
      finishedAt: "2026-12-12T10:01:00.000Z",
    };
    s.putWorkflowRun(updated);
    expect(s.getWorkflowRun(first.id)).toEqual(updated);
    expect(s.getJob(job.id)!.workflow).toEqual({ runId: first.id, stepId: "still" });

    // A returned record is a copy: changing it does not change the store.
    const copy = s.getWorkflowRun(first.id)!;
    copy.status = "failed";
    expect(s.getWorkflowRun(first.id)!.status).toBe("completed");

    // A reader sees what the writer committed, with no runtime.
    const ro = store({ readOnly: true });
    expect(ro.getWorkflowRun(first.id)).toEqual(updated);
    expect(ro.getJob(job.id)!.workflow).toEqual({ runId: first.id, stepId: "still" });
    expect(() => ro.putWorkflowRun(updated)).toThrow(expect.objectContaining({ code: "STORE_READ_ONLY" }));

    s.close();
    const reopened = store();
    expect(reopened.getWorkflowRun(first.id)).toEqual(updated);
    expect(reopened.getWorkflowRun("wf_missing")).toBeUndefined();
  });

  it("lists runs oldest first", () => {
    const s = store();
    s.putWorkflowRun(runRecord({ id: "wf_b", createdAt: "2026-12-12T10:02:00.000Z" }));
    s.putWorkflowRun(runRecord({ id: "wf_a", createdAt: "2026-12-12T10:01:00.000Z" }));
    s.putWorkflowRun(runRecord({ id: "wf_b", createdAt: "2026-12-12T10:02:00.000Z", status: "failed" }));
    expect(s.listWorkflowRuns().map((r) => [r.id, r.status])).toEqual([
      ["wf_a", "running"],
      ["wf_b", "failed"],
    ]);
  });

  it("refuses binary values in a run record and writes nothing", () => {
    const s = store();
    const before = readFileSync(journal());
    const binary = runRecord({ inputs: { image: Buffer.from("png bytes") } });
    expect(thrown(() => s.putWorkflowRun(binary)).code).toBe("STORE_BINARY_VALUE");
    expect(readFileSync(journal()).equals(before)).toBe(true);
    expect(s.getWorkflowRun(binary.id)).toBeUndefined();
  });

  it("refuses a malformed workflow op in the journal as STORE_CORRUPT", () => {
    const s = store();
    s.putWorkflowRun(runRecord());
    s.createJob({ request: request() });
    s.close();
    const lines = readFileSync(journal(), "utf-8").trimEnd().split("\n");
    const ops = [{ op: "workflow", run: { name: "no id" } }];
    lines[1] = JSON.stringify({ seq: 1, at: "2026-12-12T10:00:00.000Z", ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) });
    writeFileSync(journal(), `${lines.join("\n")}\n`);
    expect(() => store()).toThrow(expect.objectContaining({ code: "STORE_CORRUPT" }));
  });
});

describe("group (workflow run) reservations", () => {
  it("refuses the job that would cross the run's budget while the shared limit alone would allow it", () => {
    const s = store();
    runJob(s, "wf_1", "a", "0.40", "1.00", "10.00");
    runJob(s, "wf_1", "b", "0.40", "1.00", "10.00");
    const before = readFileSync(journal());

    const error = thrown(() => runJob(s, "wf_1", "c", "0.40", "1.00", "10.00"));
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.data).toEqual({ estimate: "0.40", remaining: "0.20", limit: "1.00", scope: "workflow", runId: "wf_1" });
    // Nothing was written: no job, no reservation.
    expect(readFileSync(journal()).equals(before)).toBe(true);
    expect(s.listJobs()).toHaveLength(2);
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "0.80", settled: "0.00", remaining: "0.20" });
    expect(s.budget("10.00")).toEqual({ limit: "10.00", reserved: "0.80", settled: "0.00", remaining: "9.20" });

    // The exact remainder still fits.
    runJob(s, "wf_1", "d", "0.20", "1.00", "10.00");
    expect(s.groupBudget("wf_1", "1.00").remaining).toBe("0.00");
  });

  it("reports a shared-limit refusal of a run's job with scope shared", () => {
    const s = store();
    s.createJob({ request: request("outside"), reserve: { usd: "0.90", limit: "1.00" } });
    const error = thrown(() => runJob(s, "wf_1", "a", "0.20", "5.00", "1.00"));
    expect(error.data).toEqual({ estimate: "0.20", remaining: "0.10", limit: "1.00", scope: "shared", runId: "wf_1" });
  });

  it("reserves under the run's budget with no shared limit", () => {
    const s = store();
    const job = runJob(s, "wf_1", "a", "0.75", "1.00");
    expect(job.reservation).toEqual({ usd: "0.75", state: "reserved" });
    expect(s.events(job.id).find((e) => e.type === "reserved")?.data).toEqual({ usd: "0.75", group: { id: "wf_1", limit: "1.00" } });
    expect(thrown(() => runJob(s, "wf_1", "b", "0.50", "1.00")).data).toMatchObject({ scope: "workflow", remaining: "0.25" });
    expect(s.budget()).toEqual({ limit: null, reserved: "0.75", settled: "0.00", remaining: null });
  });

  it("counts only the jobs of that run: other runs and untagged jobs do not draw on it", () => {
    const s = store();
    s.createJob({ request: request("untagged"), reserve: { usd: "5.00", limit: null } });
    runJob(s, "wf_other", "a", "5.00", "10.00");
    const job = runJob(s, "wf_1", "a", "1.00", "1.00");
    expect(job.reservation?.state).toBe("reserved");
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "1.00", settled: "0.00", remaining: "0.00" });
    expect(s.groupBudget("wf_other")).toEqual({ limit: null, reserved: "5.00", settled: "0.00", remaining: null });
    expect(s.budget().reserved).toBe("11.00");
  });

  it("refuses a group reservation by a job that is not in the run", () => {
    const s = store();
    expect(() => s.createJob({ request: request(), reserve: { usd: "0.10", limit: null, group: { id: "wf_1", limit: "1.00" } } })).toThrow(RangeError);
    expect(() =>
      s.createJob({ request: request(), workflow: { runId: "wf_2", stepId: "a" }, reserve: { usd: "0.10", limit: null, group: { id: "wf_1", limit: "1.00" } } }),
    ).toThrow(RangeError);
    expect(s.listJobs()).toEqual([]);
  });

  it("two submits cannot both take the last of a group budget", async () => {
    const s = store();
    runJob(s, "wf_1", "a", "0.60", "1.00");
    const attempts = await Promise.allSettled(
      ["b", "c"].map(async (step) => runJob(s, "wf_1", step, "0.40", "1.00")),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    const refused = attempts.find((a) => a.status === "rejected") as PromiseRejectedResult;
    expect((refused.reason as JobStoreError).code).toBe("BUDGET_EXCEEDED");
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "1.00", settled: "0.00", remaining: "0.00" });
  });

  it("closes the group hold on settle and release, and counts settled spend, late charges and retries toward the run", () => {
    const s = store();
    const a = runJob(s, "wf_1", "a", "0.30", "1.00");
    const b = runJob(s, "wf_1", "b", "0.20", "1.00");
    const c = runJob(s, "wf_1", "c", "0.10", "1.00");
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "0.60", settled: "0.00", remaining: "0.40" });

    s.transition(a.id, "running");
    s.transition(a.id, "completed", {}, "done", { settle: { usd: "0.25", status: "confirmed" } });
    s.transition(b.id, "running");
    s.transition(b.id, "failed", {}, "nothing was sent", { release: true });
    s.transition(c.id, "running");
    s.transition(c.id, "completed", {}, "done", { settle: { usd: "0.10", status: "committed" } });
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "0.00", settled: "0.35", remaining: "0.65" });

    // A charge reported after the job ended counts toward its run.
    s.recordCharge(c.id, "0.05", { late: true });
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "0.00", settled: "0.40", remaining: "0.60" });
    // A run job with no reservation that settles at a reported charge is spend of the run too.
    const free = s.createJob({ request: request("unpriced"), workflow: { runId: "wf_1", stepId: "d" } });
    s.transition(free.id, "running");
    s.transition(free.id, "completed", {}, "done", { settle: { usd: "0.0125", status: "confirmed" } });
    expect(s.groupBudget("wf_1", "1.00").settled).toBe("0.4125");

    // A retry re-reserves under the same group, checked against what the run already spent.
    const retryRefused = thrown(() => s.transition(b.id, "queued", {}, "retry", { reserve: { usd: "0.60", limit: null, group: { id: "wf_1", limit: "1.00" } } }));
    expect(retryRefused.data).toMatchObject({ scope: "workflow", runId: "wf_1", remaining: "0.5875" });
    expect(s.getJob(b.id)!.state).toBe("failed");
    const retried = s.transition(b.id, "queued", {}, "retry", { reserve: { usd: "0.50", limit: null, group: { id: "wf_1", limit: "1.00" } } });
    expect(retried.reservation).toEqual({ usd: "0.50", state: "reserved" });
    expect(s.groupBudget("wf_1", "1.00")).toEqual({ limit: "1.00", reserved: "0.50", settled: "0.4125", remaining: "0.0875" });
    expect(s.budget()).toEqual({ limit: null, reserved: "0.50", settled: "0.4125", remaining: null });

    // The group ledger is rebuilt identically from the journal.
    const snapshot = s.groupBudget("wf_1", "1.00");
    s.close();
    expect(store({ readOnly: true }).groupBudget("wf_1", "1.00")).toEqual(snapshot);
  });
});

/**
 * The journal store: transitions only through the table, one history entry
 * and one sequenced event per accepted move, crash-safe reopen, migration on
 * open, read-only views, and idempotency keys.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { crc32 } from "../execution/mock-image.js";
import { InvalidTransitionError } from "./states.js";
import {
  JOURNAL_FILE,
  JobStoreError,
  MIGRATIONS,
  STORE_SCHEMA_VERSION,
  hashJobRequest,
  openJobStore,
  type JobEvent,
  type JobRequest,
  type JobStore,
} from "./store.js";

let dir: string;
const open: JobStore[] = [];

function store(options: { readOnly?: boolean } = {}): JobStore {
  const s = openJobStore(dir, options);
  open.push(s);
  return s;
}

const request = (prompt = "a red kite"): JobRequest => ({
  operation: "image.generate",
  params: { prompt, provider: "mock", output: "kite.png" },
  cwd: "/work",
  via: "cli",
});

const journal = () => join(dir, JOURNAL_FILE);
const journalLines = () => readFileSync(journal(), "utf-8").split("\n").filter(Boolean);

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "vibe-jobs-")), "state");
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

describe("transitions", () => {
  it("throws on an invalid transition and leaves the stored job byte-for-byte unchanged", () => {
    const s = store();
    const job = s.createJob({ request: request() });
    s.transition(job.id, "running");
    s.transition(job.id, "completed");
    const before = JSON.stringify(s.getJob(job.id));
    const bytes = readFileSync(journal());

    expect(() => s.transition(job.id, "queued", {}, "retry")).toThrow(InvalidTransitionError);
    expect(() => s.transition(job.id, "failed")).toThrow(InvalidTransitionError);
    expect(JSON.stringify(s.getJob(job.id))).toBe(before);
    expect(readFileSync(journal()).equals(bytes)).toBe(true);

    s.close();
    expect(JSON.stringify(store().getJob(job.id))).toBe(before);
  });

  it("refuses completed or failed from unknown_external_state without reconcile", () => {
    const s = store();
    const job = s.createJob({ request: request() });
    s.transition(job.id, "submitting");
    s.transition(job.id, "unknown_external_state");
    const before = JSON.stringify(s.getJob(job.id));
    expect(() => s.transition(job.id, "completed", {}, "reconcile")).toThrow(
      InvalidTransitionError
    );
    expect(() => s.transition(job.id, "failed")).toThrow(InvalidTransitionError);
    expect(() => s.transition(job.id, "queued", {}, "retry")).toThrow(InvalidTransitionError);
    expect(JSON.stringify(s.getJob(job.id))).toBe(before);

    const retried = s.transition(job.id, "queued", { error: null }, "acknowledged_retry");
    expect(retried.attempts).toBe(2);
    expect(retried.history.at(-1)).toMatchObject({
      from: "unknown_external_state",
      to: "queued",
      reason: "acknowledged_retry",
      attempt: 2,
    });
  });

  it("adds one history entry and one event with a strictly greater seq per accepted transition", () => {
    const s = store();
    const job = s.createJob({ request: request() });
    const path = ["submitting", "waiting_external", "collecting", "completed"] as const;
    let previous = s.events(job.id);
    expect(previous).toHaveLength(1);
    expect(previous[0]).toMatchObject({ type: "created", state: "queued" });

    for (const to of path) {
      const historyBefore = s.getJob(job.id)!.history.length;
      const patch =
        to === "waiting_external"
          ? { external: { provider: "fake", id: "task_1", handle: null } }
          : {};
      const after = s.transition(job.id, to, patch);
      expect(after.state).toBe(to);
      expect(after.history).toHaveLength(historyBefore + 1);
      const events = s.events(job.id);
      expect(events).toHaveLength(previous.length + 1);
      const last = events.at(-1)!;
      expect(last.seq).toBeGreaterThan(previous.at(-1)!.seq);
      expect(last).toMatchObject({ type: "transition", state: to, data: { to } });
      previous = events;
    }
    expect(s.getJob(job.id)!.external).toEqual({ provider: "fake", id: "task_1", handle: null });
    expect(s.getJob(job.id)!.history.map((h) => h.to)).toEqual(["queued", ...path]);
  });

  it("numbers events across jobs and reads only those after a given seq", () => {
    const s = store();
    const a = s.createJob({ request: request("a") });
    const b = s.createJob({ request: request("b") });
    s.transition(a.id, "running");
    s.transition(b.id, "running");
    s.patchJob(
      a.id,
      { cancelError: { code: "CANCEL_UNSUPPORTED", message: "no cancel API" } },
      { type: "cancel_failed" }
    );
    s.transition(a.id, "completed");

    const all = s.events(a.id);
    const seqs = all.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(all.map((e) => e.type)).toEqual([
      "created",
      "transition",
      "cancel_failed",
      "transition",
    ]);
    expect(s.getJob(a.id)!.cancelError?.code).toBe("CANCEL_UNSUPPORTED");

    const after = s.events(a.id, { after: all[1].seq });
    expect(after.map((e) => e.seq)).toEqual(seqs.slice(2));
    expect(s.events(a.id, { after: seqs.at(-1) })).toEqual([]);

    const note = s.appendEvent(b.id, "note", { message: "hello" });
    expect(note.seq).toBeGreaterThan(seqs.at(-1)!);
    expect(note.state).toBe("running");
  });

  it("creates a job waiting for approval and moves it only by approval, rejection or failure", () => {
    const s = store();
    const estimate = { status: "estimated" as const, usd: "2.50", basis: "catalog", source: "test" };
    const policy = { outcome: "approval_required" as const, rules: ["approval_threshold"] };
    const job = s.createJob({ request: request(), state: "waiting_approval", estimate, policy });
    expect(job).toMatchObject({ state: "waiting_approval", estimate, policy });
    expect(job.reservation).toBeUndefined();
    expect(job.history).toEqual([
      expect.objectContaining({ from: null, to: "waiting_approval", reason: "submitted" }),
    ]);
    expect(s.events(job.id)[0]).toMatchObject({ type: "created", state: "waiting_approval" });

    expect(() => s.transition(job.id, "running")).toThrow(InvalidTransitionError);
    expect(() => s.transition(job.id, "queued")).toThrow(InvalidTransitionError);
    const approvedPolicy = { ...policy, approvedBy: { via: "cli" as const, at: job.createdAt } };
    const approved = s.transition(job.id, "queued", { policy: approvedPolicy }, "approved");
    expect(approved).toMatchObject({ state: "queued", attempts: 1, policy: approvedPolicy });

    const other = s.createJob({ request: request("other"), state: "waiting_approval" });
    const rejected = s.transition(
      other.id,
      "cancelled",
      { error: { code: "JOB_REJECTED", message: "rejected from the CLI" } },
      "rejected"
    );
    expect(rejected.state).toBe("cancelled");
    const retried = s.transition(other.id, "waiting_approval", { error: null }, "retry");
    expect(retried).toMatchObject({ state: "waiting_approval", attempts: 2 });
    expect(s.transition(other.id, "failed").state).toBe("failed");

    s.close();
    const ro = store({ readOnly: true });
    expect(ro.getJob(job.id)!.policy).toEqual(approvedPolicy);
    expect(ro.getJob(job.id)!.estimate).toEqual(estimate);
    expect(ro.countsByState().waiting_approval).toBe(0);
  });

  it("refuses binary values", () => {
    const s = store();
    const job = s.createJob({ request: request() });
    expect(() =>
      s.createJob({ request: { ...request(), params: { image: Buffer.from("png") } } })
    ).toThrow(expect.objectContaining({ code: "STORE_BINARY_VALUE" }));
    expect(() => s.appendEvent(job.id, "bytes", { data: new Uint8Array(4) })).toThrow(
      JobStoreError
    );
    expect(s.listJobs()).toHaveLength(1);
  });

  it("refuses writes on a read-only store and on an unknown job", () => {
    store().close();
    const ro = store({ readOnly: true });
    expect(() => ro.createJob({ request: request() })).toThrow(
      expect.objectContaining({ code: "STORE_READ_ONLY" })
    );
    const s = store();
    expect(() => s.transition("job_missing", "running")).toThrow(
      expect.objectContaining({ code: "JOB_NOT_FOUND" })
    );
  });
});

describe("reopen and crash safety", () => {
  function populate(): { ids: string[]; snapshot: string } {
    const s = store();
    const a = s.createJob({ request: request("a"), provider: "mock", idempotencyKey: "key-a" });
    const b = s.createJob({ request: request("b") });
    s.transition(a.id, "running");
    s.transition(a.id, "completed", {
      artifacts: [
        {
          hash: { algorithm: "sha256", value: "ab".repeat(32) },
          bytes: 10,
          mimeType: "image/png",
          path: "/work/kite.png",
        },
      ],
    });
    s.transition(b.id, "running");
    const snapshot = JSON.stringify({
      jobs: s.listJobs(),
      a: s.events(a.id),
      b: s.events(b.id),
      counts: s.countsByState(),
    });
    s.close();
    return { ids: [a.id, b.id], snapshot };
  }

  function snapshotOf(s: JobStore, ids: string[]): string {
    return JSON.stringify({
      jobs: s.listJobs(),
      a: s.events(ids[0]),
      b: s.events(ids[1]),
      counts: s.countsByState(),
    });
  }

  it("reopens to identical state", () => {
    const { ids, snapshot } = populate();
    expect(snapshotOf(store(), ids)).toBe(snapshot);
    expect(snapshotOf(store({ readOnly: true }), ids)).toBe(snapshot);
  });

  it("drops a truncated last line and truncates it away when writable", () => {
    const { ids, snapshot } = populate();
    const committed = readFileSync(journal());
    appendFileSync(journal(), '{"seq":99,"at":"2026-01-01T00:00:00.000Z","ops":[{"op":"put"');

    expect(snapshotOf(store({ readOnly: true }), ids)).toBe(snapshot);
    expect(readFileSync(journal()).length).toBeGreaterThan(committed.length);

    const s = store();
    expect(snapshotOf(s, ids)).toBe(snapshot);
    expect(readFileSync(journal()).equals(committed)).toBe(true);

    // The next commit follows the last good line and survives a reopen.
    s.transition(ids[1], "failed", { error: { code: "RUNTIME_INTERRUPTED", message: "stopped" } });
    s.close();
    expect(store().getJob(ids[1])!.state).toBe("failed");
  });

  it("drops a complete last line whose crc does not match", () => {
    const { ids, snapshot } = populate();
    const lines = journalLines();
    const last = JSON.parse(lines.at(-1)!) as { crc: number };
    last.crc = (last.crc + 1) >>> 0;
    writeFileSync(journal(), [...lines.slice(0, -1), JSON.stringify(last)].join("\n") + "\n");

    const s = store();
    expect(s.getJob(ids[1])!.state).toBe("queued");
    expect(snapshotOf(s, ids)).not.toBe(snapshot);
    expect(journalLines()).toHaveLength(lines.length - 1);
    expect(s.events(ids[1]).map((e) => e.type)).toEqual(["created"]);
  });

  it("refuses a damaged line that is not the last", () => {
    populate();
    const lines = journalLines();
    const damaged = JSON.parse(lines[2]) as { crc: number };
    damaged.crc = (damaged.crc + 1) >>> 0;
    lines[2] = JSON.stringify(damaged);
    writeFileSync(journal(), lines.join("\n") + "\n");
    const bytes = readFileSync(journal());

    expect(() => store()).toThrow(expect.objectContaining({ code: "STORE_CORRUPT" }));
    expect(() => store({ readOnly: true })).toThrow(
      expect.objectContaining({ code: "STORE_CORRUPT" })
    );
    expect(readFileSync(journal()).equals(bytes)).toBe(true);
  });
});

describe("schema versions", () => {
  const header = () => JSON.parse(journalLines()[0]) as { type: string; schemaVersion: number };

  it("initialises a missing or empty journal at the current version", () => {
    store().close();
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });

    writeFileSync(journal(), "");
    const s = store();
    expect(s.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });
    expect(s.listJobs()).toEqual([]);
  });

  it("migrates a journal written at an older schema version on open", () => {
    const { id, events } = (() => {
      const s = store();
      const job = s.createJob({ request: request() });
      s.transition(job.id, "running");
      const result = { id: job.id, events: s.events(job.id) };
      s.close();
      return result;
    })();
    const lines = journalLines();
    const older = STORE_SCHEMA_VERSION - 1;
    writeFileSync(
      journal(),
      [JSON.stringify({ type: "header", schemaVersion: older }), ...lines.slice(1)].join("\n") +
        "\n"
    );

    // A read-only view migrates in memory and leaves the file alone.
    const ro = store({ readOnly: true });
    expect(ro.getJob(id)!.state).toBe("running");
    expect(header().schemaVersion).toBe(older);

    const s = store();
    expect(header().schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(s.getJob(id)!.state).toBe("running");
    expect(s.events(id)).toEqual(events);
    s.transition(id, "completed");
    s.close();
    expect(store().getJob(id)!.state).toBe("completed");
  });

  it("opens a hand-written schema version 1 journal writable and read-only and rewrites it at the current version", () => {
    const at = "2026-11-01T00:00:00.000Z";
    const m2Request = request();
    const m2Job = {
      id: "job_m2",
      operation: m2Request.operation,
      request: m2Request,
      requestHash: hashJobRequest(m2Request),
      provider: "mock",
      model: null,
      state: "queued",
      history: [{ from: null, to: "queued", at, reason: "submitted", attempt: 1 }],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: "m2-key",
      cost: null,
      receipt: null,
      createdAt: at,
      updatedAt: at,
    };
    const ops = [
      { op: "put", job: m2Job },
      {
        op: "event",
        event: {
          seq: 1,
          jobId: "job_m2",
          at,
          type: "created",
          state: "queued",
          data: { operation: m2Job.operation, attempt: 1 },
        },
      },
    ];
    const tx = { seq: 1, at, ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      journal(),
      `${JSON.stringify({ type: "header", schemaVersion: 1 })}\n${JSON.stringify(tx)}\n`,
      { mode: 0o600 }
    );

    const ro = store({ readOnly: true });
    expect(ro.getJob("job_m2")).toMatchObject({ state: "queued", idempotencyKey: "m2-key" });
    expect(ro.getJob("job_m2")!.reservation).toBeUndefined();
    expect(ro.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "0.00",
      settled: "0.00",
      remaining: "1.00",
    });
    expect(header().schemaVersion).toBe(1);

    const s = store();
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });
    expect(s.findByIdempotencyKey("m2-key")?.id).toBe("job_m2");
    expect(s.events("job_m2").map((e) => e.type)).toEqual(["created"]);
    // A version 1 job holds nothing: settling it changes nothing in the ledger.
    s.transition("job_m2", "running");
    s.transition("job_m2", "completed", {}, "done", {
      settle: { usd: "0.04", status: "committed" },
    });
    expect(s.budget().settled).toBe("0.00");
    s.close();
    expect(store().getJob("job_m2")!.state).toBe("completed");
  });

  it("refuses a journal newer than this build", () => {
    store().close();
    writeFileSync(
      journal(),
      `${JSON.stringify({ type: "header", schemaVersion: STORE_SCHEMA_VERSION + 1 })}\n`
    );
    expect(() => store()).toThrow(expect.objectContaining({ code: "STORE_SCHEMA_UNSUPPORTED" }));
    expect(() => store({ readOnly: true })).toThrow(
      expect.objectContaining({ code: "STORE_SCHEMA_UNSUPPORTED" })
    );
  });
});

describe("read-only views", () => {
  it("returns an empty view of a missing directory without creating it", () => {
    const ro = store({ readOnly: true });
    expect(ro.listJobs()).toEqual([]);
    expect(ro.getJob("job_x")).toBeUndefined();
    expect(ro.events("job_x")).toEqual([]);
    expect(Object.values(ro.countsByState()).every((n) => n === 0)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("sees committed jobs while a writer holds the journal open", () => {
    const writer = store();
    const job = writer.createJob({ request: request() });
    writer.transition(job.id, "running");
    const ro = store({ readOnly: true });
    expect(ro.getJob(job.id)!.state).toBe("running");
    expect(ro.listJobs({ state: "running" })).toHaveLength(1);
    expect(ro.listJobs({ state: ["queued", "completed"] })).toHaveLength(0);
  });
});

describe("idempotency keys", () => {
  it("finds a job by key and refuses a second job with the same key", () => {
    const s = store();
    const job = s.createJob({ request: request(), idempotencyKey: "k1" });
    expect(s.findByIdempotencyKey("k1")?.id).toBe(job.id);
    expect(s.findByIdempotencyKey("k2")).toBeUndefined();
    expect(() => s.createJob({ request: request(), idempotencyKey: "k1" })).toThrow(
      expect.objectContaining({ code: "IDEMPOTENCY_KEY_EXISTS" })
    );
    s.close();
    expect(store({ readOnly: true }).findByIdempotencyKey("k1")?.id).toBe(job.id);
  });

  it("hashes equal requests equally regardless of key order", () => {
    const a = request();
    const b: JobRequest = {
      ...a,
      params: { output: "kite.png", provider: "mock", prompt: "a red kite" },
      via: "mcp",
    };
    expect(hashJobRequest(a)).toBe(hashJobRequest(b));
    expect(hashJobRequest(a)).not.toBe(hashJobRequest(request("another")));
    const s = store();
    expect(s.createJob({ request: a }).requestHash).toBe(hashJobRequest(a));
  });
});

describe("schema 4", () => {
  const header = () => JSON.parse(journalLines()[0]) as { type: string; schemaVersion: number };

  it("is reached from 3 by an identity migration that names the http origin and the correlation id", () => {
    expect(STORE_SCHEMA_VERSION).toBe(6);
    const step = MIGRATIONS.find((m) => m.from === 3);
    expect(step).toBeDefined();
    expect(step!.describe).toMatch(/http/);
    expect(step!.describe).toMatch(/correlationId/);
    const ops = [{ op: "budget" as const, kind: "reserve" as const, jobId: "job_x", usd: "0.10" }];
    expect(step!.up(ops)).toEqual(ops);
  });

  it("migrates a hand-written schema version 3 journal to the current version on open, its jobs unchanged", () => {
    const at = "2026-12-05T00:00:00.000Z";
    const req = request();
    const m4Job = {
      id: "job_m4",
      operation: req.operation,
      request: req,
      requestHash: hashJobRequest(req),
      provider: "mock",
      model: null,
      state: "queued",
      history: [{ from: null, to: "queued", at, reason: "submitted", attempt: 1 }],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: "m4-key",
      cost: null,
      receipt: null,
      policy: { outcome: "allowed", rules: [] },
      workflow: { runId: "wfr_1", stepId: "hero" },
      createdAt: at,
      updatedAt: at,
    };
    const created = { seq: 1, jobId: "job_m4", at, type: "created", state: "queued", data: { operation: req.operation, attempt: 1 } };
    const ops = [
      { op: "put", job: m4Job },
      { op: "event", event: created },
    ];
    const tx = { seq: 1, at, ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(journal(), `${JSON.stringify({ type: "header", schemaVersion: 3 })}\n${JSON.stringify(tx)}\n`, { mode: 0o600 });

    const ro = store({ readOnly: true });
    expect(ro.getJob("job_m4")).toEqual(m4Job);
    expect(header().schemaVersion).toBe(3);

    const s = store();
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });
    expect(s.getJob("job_m4")).toEqual(m4Job);
    expect(s.getJob("job_m4")!.correlationId).toBeUndefined();
    expect(s.findByIdempotencyKey("m4-key")?.id).toBe("job_m4");
    expect(s.events("job_m4")).toEqual([created]);
    s.close();
    expect(store({ readOnly: true }).getJob("job_m4")).toEqual(m4Job);
  });
});

describe("schema 5", () => {
  const header = () => JSON.parse(journalLines()[0]) as { type: string; schemaVersion: number };

  it("is reached from 4 by an identity migration that names the caller context", () => {
    expect(STORE_SCHEMA_VERSION).toBe(6);
    const step = MIGRATIONS.find((m) => m.from === 4);
    expect(step).toBeDefined();
    expect(step!.describe).toMatch(/caller/);
    const ops = [{ op: "budget" as const, kind: "reserve" as const, jobId: "job_x", usd: "0.10" }];
    expect(step!.up(ops)).toEqual(ops);
  });

  it("opens a hand-written schema version 4 journal with its jobs unchanged, and migrates it to the current version", () => {
    const at = "2026-12-10T00:00:00.000Z";
    const req: JobRequest = { ...request(), via: "http" };
    const m5Job = {
      id: "job_m5",
      operation: req.operation,
      request: req,
      requestHash: hashJobRequest(req),
      provider: "mock",
      model: null,
      state: "completed",
      history: [
        { from: null, to: "queued", at, reason: "submitted", attempt: 1 },
        { from: "queued", to: "running", at, reason: "started", attempt: 1 },
        { from: "running", to: "completed", at, reason: "the operation completed", attempt: 1 },
      ],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: "m5-key",
      cost: null,
      receipt: null,
      policy: { outcome: "allowed", rules: [] },
      correlationId: "order-7",
      createdAt: at,
      updatedAt: at,
    };
    const created = { seq: 1, jobId: "job_m5", at, type: "created", state: "queued", data: { operation: req.operation, attempt: 1 } };
    const ops = [
      { op: "put", job: m5Job },
      { op: "event", event: created },
    ];
    const tx = { seq: 1, at, ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(journal(), `${JSON.stringify({ type: "header", schemaVersion: 4 })}\n${JSON.stringify(tx)}\n`, { mode: 0o600 });

    const ro = store({ readOnly: true });
    expect(ro.getJob("job_m5")).toEqual(m5Job);
    expect(header().schemaVersion).toBe(4);

    const s = store();
    expect(header()).toEqual({ type: "header", schemaVersion: STORE_SCHEMA_VERSION });
    expect(s.getJob("job_m5")).toEqual(m5Job);
    expect(s.getJob("job_m5")!.caller).toBeUndefined();
    expect(s.listJobs({ correlationId: "order-7" }).map((job) => job.id)).toEqual(["job_m5"]);
    expect(s.findByIdempotencyKey("m5-key")?.id).toBe("job_m5");
    expect(s.events("job_m5")).toEqual([created]);
    s.close();
    expect(store({ readOnly: true }).getJob("job_m5")).toEqual(m5Job);
  });
});

describe("schema 6", () => {
  const header = () => JSON.parse(journalLines()[0]) as { type: string; schemaVersion: number };

  it("is reached from 5 by an identity migration that names routing and the release-and-reserve step", () => {
    expect(STORE_SCHEMA_VERSION).toBe(6);
    const step = MIGRATIONS.find((m) => m.from === 5);
    expect(step).toBeDefined();
    expect(step!.describe).toMatch(/routing/);
    expect(step!.describe).toMatch(/releases/);
    const ops = [{ op: "budget" as const, kind: "reserve" as const, jobId: "job_x", usd: "0.10" }];
    expect(step!.up(ops)).toEqual(ops);
  });

  it("opens a hand-written schema version 5 journal with its jobs unchanged and no routing, and migrates it to version 6", () => {
    const at = "2026-12-11T00:00:00.000Z";
    const req: JobRequest = { ...request(), via: "http" };
    const m6Job = {
      id: "job_m6",
      operation: req.operation,
      request: req,
      requestHash: hashJobRequest(req),
      provider: "mock",
      model: null,
      state: "completed",
      history: [
        { from: null, to: "queued", at, reason: "submitted", attempt: 1 },
        { from: "queued", to: "running", at, reason: "started", attempt: 1 },
        { from: "running", to: "completed", at, reason: "the operation completed", attempt: 1 },
      ],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: "m6-key",
      cost: null,
      receipt: null,
      policy: { outcome: "allowed", rules: [] },
      correlationId: "order-9",
      caller: { application: "Studio app", correlationId: "order-9" },
      createdAt: at,
      updatedAt: at,
    };
    const created = { seq: 1, jobId: "job_m6", at, type: "created", state: "queued", data: { operation: req.operation, attempt: 1 } };
    const ops = [
      { op: "put", job: m6Job },
      { op: "event", event: created },
    ];
    const tx = { seq: 1, at, ops, crc: crc32(Buffer.from(JSON.stringify(ops), "utf-8")) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(journal(), `${JSON.stringify({ type: "header", schemaVersion: 5 })}\n${JSON.stringify(tx)}\n`, { mode: 0o600 });

    const ro = store({ readOnly: true });
    expect(ro.getJob("job_m6")).toEqual(m6Job);
    expect(header().schemaVersion).toBe(5);

    const s = store();
    expect(header()).toEqual({ type: "header", schemaVersion: 6 });
    expect(s.getJob("job_m6")).toEqual(m6Job);
    expect(s.getJob("job_m6")!.routing).toBeUndefined();
    expect(s.getJob("job_m6")!.request.routing).toBeUndefined();
    // A request without routing hashes as it did before routing existed.
    expect(hashJobRequest(req)).toBe(m6Job.requestHash);
    expect(s.findByIdempotencyKey("m6-key")?.id).toBe("job_m6");
    expect(s.events("job_m6")).toEqual([created]);
    s.close();
    expect(store({ readOnly: true }).getJob("job_m6")).toEqual(m6Job);
  });

  it("hashes a routing member only when the request has one, and keeps a job's routing decision through reopen", () => {
    const plain = request();
    const routed: JobRequest = { ...plain, params: { prompt: "a red kite", output: "kite.png" }, routing: { policy: "cheapest" } };
    const unrouted: JobRequest = { ...routed, routing: undefined };
    expect(hashJobRequest(routed)).not.toBe(hashJobRequest(unrouted));
    expect(hashJobRequest({ ...routed, routing: { policy: "cheapest" } })).toBe(hashJobRequest(routed));
    expect(hashJobRequest({ ...routed, routing: { policy: "cheapest", execution: "cloud_only" } })).not.toBe(hashJobRequest(routed));

    const decision = {
      version: "1" as const,
      operation: "image.generate" as const,
      requested: { provider: null, model: null },
      policy: "cheapest" as const,
      placement: { requested: null, policyLocalOnly: false, effective: "any" as const },
      candidates: [],
      winner: null,
      rule: "cheapest: the lowest catalog estimate among eligible candidates",
    };
    const s = store();
    const job = s.createJob({ request: routed, routing: decision });
    expect(job.request.routing).toEqual({ policy: "cheapest" });
    expect(job.routing).toEqual(decision);
    s.transition(job.id, "running");
    const step = { attempt: 1, from: "openai", to: "gemini", kind: "rate-limit", outcome: "taken" as const, estimateUsd: "0.04" };
    const moved = s.transition(job.id, "queued", { routing: { ...decision, fallback: [step] }, provider: "gemini" }, "fallback");
    expect(moved.attempts).toBe(2);
    expect(moved.history.at(-1)).toMatchObject({ from: "running", to: "queued", reason: "fallback", attempt: 2 });
    s.close();
    const reopened = store();
    expect(reopened.getJob(job.id)!.routing).toEqual({ ...decision, fallback: [step] });
    expect(reopened.getJob(job.id)!.requestHash).toBe(hashJobRequest(routed));
  });
});

describe("caller context", () => {
  it("keeps a job's caller context verbatim through close and reopen, outside the request hash, and lists by correlation id", () => {
    const s = store();
    const req: JobRequest = { ...request(), via: "http" };
    const caller = { application: "Studio app", correlationId: "run/../42", externalProjectRef: "https://example.test/p?id=1" };
    const job = s.createJob({ request: req, caller, correlationId: caller.correlationId });
    const other = s.createJob({ request: request("other"), correlationId: "order-8" });
    const plain = s.createJob({ request: request("plain") });
    expect(job.caller).toEqual(caller);
    expect(job.requestHash).toBe(hashJobRequest(req));
    expect(other.caller).toBeUndefined();
    s.close();

    const reopened = store();
    expect(reopened.getJob(job.id)!.caller).toEqual(caller);
    expect(reopened.listJobs({ correlationId: "run/../42" }).map((j) => j.id)).toEqual([job.id]);
    expect(reopened.listJobs({ correlationId: "order-8" }).map((j) => j.id)).toEqual([other.id]);
    expect(reopened.listJobs({ correlationId: "unknown" })).toEqual([]);
    expect(reopened.listJobs({ correlationId: "order-8", state: "completed" })).toEqual([]);
    expect(reopened.listJobs({ correlationId: "order-8", state: "queued" }).map((j) => j.id)).toEqual([other.id]);
    expect(reopened.listJobs()).toHaveLength(3);
    expect(reopened.getJob(plain.id)!.caller).toBeUndefined();
    reopened.close();
  });
});

describe("correlation ids", () => {
  it("keeps a correlation id on the job through close and reopen, outside the request hash", () => {
    const s = store();
    const req: JobRequest = { ...request(), via: "http" };
    const job = s.createJob({ request: req, correlationId: "order-42" });
    const plain = s.createJob({ request: request("plain") });
    expect(job.correlationId).toBe("order-42");
    expect(job.requestHash).toBe(hashJobRequest(req));
    expect(plain.correlationId).toBeUndefined();
    s.close();

    const reopened = store();
    expect(reopened.getJob(job.id)!.correlationId).toBe("order-42");
    expect(reopened.getJob(job.id)!.request.via).toBe("http");
    expect(reopened.listJobs().find((j) => j.id === job.id)!.correlationId).toBe("order-42");
    expect(reopened.getJob(plain.id)!.correlationId).toBeUndefined();
    reopened.close();
    expect(store({ readOnly: true }).getJob(job.id)!.correlationId).toBe("order-42");
  });
});

describe("event subscription", () => {
  it("hears exactly the committed events, in seq order, until unsubscribed", () => {
    const s = store();
    const heard: JobEvent[] = [];
    const stop = s.subscribe((event) => heard.push(event));
    const job = s.createJob({ request: request(), reserve: { usd: "0.10", limit: "1.00" } });
    s.transition(job.id, "running");
    s.appendEvent(job.id, "progress", { percent: 50 });
    s.transition(job.id, "completed", {}, "done", { settle: { usd: "0.10", status: "committed" } });
    const other = s.createJob({ request: request("another") });

    expect(heard.filter((e) => e.jobId === job.id)).toEqual(s.events(job.id));
    expect(heard.filter((e) => e.jobId === other.id)).toEqual(s.events(other.id));
    const seqs = heard.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);

    stop();
    s.appendEvent(job.id, "after");
    expect(heard.some((e) => e.type === "after")).toBe(false);
  });

  it("commits even when a listener throws, and other listeners still hear the event", () => {
    const s = store();
    const heard: string[] = [];
    s.subscribe(() => {
      throw new Error("listener failure");
    });
    s.subscribe((event) => heard.push(event.type));
    const job = s.createJob({ request: request() });
    expect(heard).toEqual(["created"]);
    expect(s.getJob(job.id)!.state).toBe("queued");
    s.close();
    expect(store({ readOnly: true }).events(job.id).map((e) => e.type)).toEqual(["created"]);
  });

  it("hands each listener its own copy of the event", () => {
    const s = store();
    s.subscribe((event) => {
      event.type = "mutated";
    });
    const job = s.createJob({ request: request() });
    expect(s.events(job.id)[0].type).toBe("created");
  });
});

/**
 * The shared budget ledger in the job store: reservations are checked
 * synchronously against the limit, every budget step is committed in the
 * same transaction as the job put it belongs to, the figures are exact
 * decimal strings, and the ledger is rebuilt identically on reopen.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { crc32 } from "../execution/mock-image.js";
import { ZERO, add, formatUsd, parseUsd } from "../policy/money.js";
import {
  JOURNAL_FILE,
  JobStoreError,
  openJobStore,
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
  operation: "video.generate",
  params: { prompt, provider: "runway", output: "kite.mp4" },
  cwd: "/work",
  via: "cli",
});

const journal = () => join(dir, JOURNAL_FILE);

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "vibe-budget-")), "state");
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

describe("reservations against a limit", () => {
  it("admits exactly ten reservations of 0.10 under a budget of 1.00 and refuses the eleventh", () => {
    const s = store();
    for (let i = 0; i < 10; i++) {
      const job = s.createJob({
        request: request(`kite ${i}`),
        reserve: { usd: "0.10", limit: "1.00" },
      });
      expect(job.reservation).toEqual({ usd: "0.10", state: "reserved" });
    }
    expect(s.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "1.00",
      settled: "0.00",
      remaining: "0.00",
    });

    const bytes = readFileSync(journal());
    const error = thrown(() =>
      s.createJob({ request: request("kite 10"), reserve: { usd: "0.10", limit: "1.00" } })
    );
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.data).toEqual({ estimate: "0.10", remaining: "0.00", limit: "1.00" });
    // Refused before anything was written: no job, no journal bytes.
    expect(readFileSync(journal()).equals(bytes)).toBe(true);
    expect(s.listJobs()).toHaveLength(10);
  });

  it("sums many small reservations exactly", () => {
    const s = store();
    for (let i = 0; i < 1000; i++) {
      s.createJob({ request: request(`k${i}`), reserve: { usd: "0.001", limit: "1.000" } });
    }
    expect(s.budget("1")).toMatchObject({ reserved: "1.00", remaining: "0.00" });
    expect(() =>
      s.createJob({ request: request("one more"), reserve: { usd: "0.000001", limit: "1" } })
    ).toThrow(expect.objectContaining({ code: "BUDGET_EXCEEDED" }));
  });

  it("records a reservation with no limit and reports no remaining figure", () => {
    const s = store();
    s.createJob({ request: request(), reserve: { usd: "12.50", limit: null } });
    expect(s.budget()).toEqual({ limit: null, reserved: "12.50", settled: "0.00", remaining: null });
    expect(s.budget(null)).toEqual(s.budget());
  });

  it("refuses a malformed amount before writing anything", () => {
    const s = store();
    expect(() =>
      s.createJob({ request: request(), reserve: { usd: "0.1e-1", limit: "1.00" } })
    ).toThrow();
    expect(() =>
      s.createJob({ request: request(), reserve: { usd: "-1", limit: "1.00" } })
    ).toThrow();
    expect(s.listJobs()).toEqual([]);
  });
});

describe("settle and release", () => {
  it("returns the ledger to exact values on release and settle", () => {
    const s = store();
    const a = s.createJob({ request: request("a"), reserve: { usd: "0.10", limit: "1.00" } });
    const b = s.createJob({ request: request("b"), reserve: { usd: "0.20", limit: "1.00" } });
    const c = s.createJob({ request: request("c"), reserve: { usd: "0.30", limit: "1.00" } });
    expect(s.budget("1.00")).toMatchObject({ reserved: "0.60", remaining: "0.40" });

    s.transition(a.id, "cancelled", {}, "cancelled before it started", { release: true });
    expect(s.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "0.50",
      settled: "0.00",
      remaining: "0.50",
    });

    s.transition(b.id, "running");
    const done = s.transition(b.id, "completed", {}, "done", {
      settle: { usd: "0.20", status: "committed" },
    });
    expect(done.reservation).toEqual({ usd: "0.20", state: "committed" });
    expect(s.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "0.30",
      settled: "0.20",
      remaining: "0.50",
    });

    // The provider reported a different charge: the settled figure is the charge.
    s.transition(c.id, "submitting");
    s.transition(c.id, "waiting_external");
    s.transition(c.id, "collecting");
    const confirmed = s.transition(c.id, "completed", {}, "done", {
      settle: { usd: "0.25", status: "confirmed" },
    });
    expect(confirmed.reservation).toEqual({ usd: "0.30", state: "confirmed" });
    expect(s.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "0.00",
      settled: "0.45",
      remaining: "0.55",
    });
    expect(s.events(c.id).at(-1)).toMatchObject({
      type: "settled",
      state: "completed",
      data: { usd: "0.25", status: "confirmed", reserved: "0.30" },
    });
    expect(s.getJob(a.id)!.reservation).toEqual({ usd: "0.10", state: "released" });
  });

  it("treats settling or releasing a job with no open reservation as a no-op for the ledger", () => {
    const s = store();
    const free = s.createJob({ request: request("free") });
    s.transition(free.id, "running");
    const done = s.transition(free.id, "completed", {}, "done", {
      settle: { usd: "5.00", status: "committed" },
    });
    expect(done.reservation).toBeUndefined();
    expect(s.events(free.id).map((e) => e.type)).toEqual(["created", "transition", "transition"]);

    const held = s.createJob({ request: request("held"), reserve: { usd: "1", limit: "10" } });
    s.transition(held.id, "cancelled", {}, "cancelled", { release: true });
    s.transition(held.id, "queued", {}, "retry");
    const again = s.transition(held.id, "cancelled", {}, "cancelled", { release: true });
    expect(again.reservation).toEqual({ usd: "1.00", state: "released" });
    expect(s.budget("10")).toEqual({
      limit: "10.00",
      reserved: "0.00",
      settled: "0.00",
      remaining: "10.00",
    });
  });

  it("counts a confirmed charge of a job with no reservation as settled spend, once, across reopen", () => {
    const s = store();
    const unpriced = s.createJob({ request: request("unpriced") });
    s.transition(unpriced.id, "running");
    const done = s.transition(unpriced.id, "completed", {}, "done", { settle: { usd: "0.8125", status: "confirmed" } });
    expect(done.reservation).toBeUndefined();
    expect(s.events(unpriced.id).find((e) => e.type === "settled")?.data).toEqual({ usd: "0.8125", status: "confirmed", reserved: null });
    expect(s.budget("1.00")).toEqual({ limit: "1.00", reserved: "0.00", settled: "0.8125", remaining: "0.1875" });
    s.close();
    expect(store({ readOnly: true }).budget("1.00")).toMatchObject({ settled: "0.8125" });
  });

  it("adds a charge reported after a job ended to settled spend, once, across reopen, and refuses a non-positive one", () => {
    const s = store();
    const ended = s.createJob({ request: request("ended"), reserve: { usd: "0.50", limit: "1.00" } });
    s.transition(ended.id, "running");
    s.transition(ended.id, "failed", {}, "max_duration", { settle: { usd: "0.50", status: "committed" } });
    const event = s.recordCharge(ended.id, "0.25", { late: true });
    expect(event).toMatchObject({ type: "settled", data: { late: true, usd: "0.25", status: "confirmed", reserved: null } });
    expect(s.budget("1.00")).toEqual({ limit: "1.00", reserved: "0.00", settled: "0.75", remaining: "0.25" });
    expect(() => s.recordCharge(ended.id, "0")).toThrow(RangeError);
    expect(() => s.recordCharge(ended.id, "-1")).toThrow();
    s.close();
    expect(store({ readOnly: true }).budget("1.00")).toMatchObject({ settled: "0.75" });
  });

  it("can settle above the reservation, leaving a negative remaining figure", () => {
    const s = store();
    const job = s.createJob({ request: request(), reserve: { usd: "0.90", limit: "1.00" } });
    s.transition(job.id, "running");
    s.transition(job.id, "completed", {}, "done", { settle: { usd: "1.20", status: "confirmed" } });
    expect(s.budget("1.00")).toMatchObject({ settled: "1.20", remaining: "-0.20" });
  });
});

describe("reservations on transitions", () => {
  it("takes a new reservation on a retry and refuses one that does not fit before writing", () => {
    const s = store();
    const job = s.createJob({ request: request(), reserve: { usd: "0.60", limit: "1.00" } });
    s.transition(job.id, "submitting");
    s.transition(job.id, "failed", {}, "the provider refused it", { release: true });
    s.createJob({ request: request("other"), reserve: { usd: "0.50", limit: "1.00" } });

    const bytes = readFileSync(journal());
    const before = JSON.stringify(s.getJob(job.id));
    const error = thrown(() =>
      s.transition(job.id, "queued", {}, "retry", { reserve: { usd: "0.60", limit: "1.00" } })
    );
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.data).toMatchObject({ estimate: "0.60", remaining: "0.50" });
    expect(readFileSync(journal()).equals(bytes)).toBe(true);
    expect(JSON.stringify(s.getJob(job.id))).toBe(before);

    const retried = s.transition(job.id, "queued", {}, "retry", {
      reserve: { usd: "0.50", limit: "1.00" },
    });
    expect(retried).toMatchObject({
      state: "queued",
      attempts: 2,
      reservation: { usd: "0.50", state: "reserved" },
    });
    expect(s.events(job.id).slice(-2).map((e) => e.type)).toEqual(["transition", "reserved"]);
    expect(s.budget("1.00")).toMatchObject({ reserved: "1.00", remaining: "0.00" });
  });

  it("keeps an unknown external state's reservation held and settles it as committed when a retry reserves again", () => {
    const s = store();
    const job = s.createJob({ request: request(), reserve: { usd: "0.40", limit: "1.00" } });
    s.transition(job.id, "submitting");
    s.transition(job.id, "unknown_external_state");
    expect(s.budget("1.00")).toMatchObject({ reserved: "0.40", settled: "0.00" });

    const retried = s.transition(job.id, "queued", {}, "acknowledged_retry", {
      reserve: { usd: "0.40", limit: "1.00" },
    });
    expect(retried.reservation).toEqual({ usd: "0.40", state: "reserved" });
    expect(s.budget("1.00")).toEqual({
      limit: "1.00",
      reserved: "0.40",
      settled: "0.40",
      remaining: "0.20",
    });
    const events = s.events(job.id).slice(-3);
    expect(events.map((e) => e.type)).toEqual(["transition", "settled", "reserved"]);
    expect(events[1].data).toMatchObject({ usd: "0.40", status: "committed" });
    const seqs = s.events(job.id).map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
  });

  it("releases a failed attempt's hold and reserves the fallback candidate's in one commit, counting the released hold as gone", () => {
    const s = store();
    const job = s.createJob({ request: request(), reserve: { usd: "0.40", limit: "1.00" } });
    s.createJob({ request: request("other"), reserve: { usd: "0.30", limit: "1.00" } });
    s.transition(job.id, "running");
    // 0.70 fits only because the job's own 0.40 is released in the same commit (1.00 - 0.30 = 0.70).
    const lines = readFileSync(journal(), "utf-8").split("\n").filter(Boolean).length;
    const moved = s.transition(job.id, "queued", { provider: "runway" }, "fallback", {
      releaseAndReserve: { usd: "0.70", limit: "1.00" },
    });
    expect(readFileSync(journal(), "utf-8").split("\n").filter(Boolean)).toHaveLength(lines + 1);
    expect(moved).toMatchObject({ state: "queued", attempts: 2, reservation: { usd: "0.70", state: "reserved" } });
    const events = s.events(job.id).slice(-3);
    expect(events.map((e) => e.type)).toEqual(["transition", "released", "reserved"]);
    expect(events[1].data).toMatchObject({ usd: "0.40" });
    expect(events[2].data).toEqual({ usd: "0.70", limit: "1.00" });
    expect(s.budget("1.00")).toEqual({ limit: "1.00", reserved: "1.00", settled: "0.00", remaining: "0.00" });

    s.close();
    expect(store().budget("1.00")).toEqual({ limit: "1.00", reserved: "1.00", settled: "0.00", remaining: "0.00" });
  });

  it("leaves the job and its open hold untouched when the fallback candidate's reservation does not fit", () => {
    const s = store();
    const job = s.createJob({ request: request(), reserve: { usd: "0.40", limit: "1.00" } });
    s.createJob({ request: request("other"), reserve: { usd: "0.30", limit: "1.00" } });
    s.transition(job.id, "running");
    const before = JSON.stringify(s.getJob(job.id));
    const bytes = readFileSync(journal());

    const error = thrown(() =>
      s.transition(job.id, "queued", {}, "fallback", { releaseAndReserve: { usd: "0.71", limit: "1.00" } })
    );
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.data).toEqual({ estimate: "0.71", remaining: "0.70", limit: "1.00" });
    expect(readFileSync(journal()).equals(bytes)).toBe(true);
    expect(JSON.stringify(s.getJob(job.id))).toBe(before);
    expect(s.budget("1.00")).toMatchObject({ reserved: "0.70", remaining: "0.30" });
  });

  it("holds a waiting_approval job's reservation and releases it on reject", () => {
    const s = store();
    const job = s.createJob({
      request: request(),
      state: "waiting_approval",
      reserve: { usd: "3.00", limit: "5.00" },
    });
    expect(job.state).toBe("waiting_approval");
    expect(s.budget("5.00")).toMatchObject({ reserved: "3.00", remaining: "2.00" });

    const rejected = s.transition(
      job.id,
      "cancelled",
      { error: { code: "JOB_REJECTED", message: "rejected" } },
      "rejected",
      { release: true }
    );
    expect(rejected.reservation).toEqual({ usd: "3.00", state: "released" });
    expect(s.budget("5.00")).toEqual({
      limit: "5.00",
      reserved: "0.00",
      settled: "0.00",
      remaining: "5.00",
    });
  });
});

describe("transactions and restart", () => {
  it("never leaves a reservation without its job nor settled spend without a reservation, whatever line the journal ends on", () => {
    const s = store();
    const a = s.createJob({ request: request("a"), reserve: { usd: "0.10", limit: "1.00" } });
    const b = s.createJob({ request: request("b"), reserve: { usd: "0.20", limit: "1.00" } });
    s.transition(a.id, "running");
    s.transition(a.id, "completed", {}, "done", { settle: { usd: "0.10", status: "committed" } });
    s.transition(b.id, "cancelled", {}, "cancelled", { release: true });
    s.transition(b.id, "queued", {}, "retry", { reserve: { usd: "0.30", limit: "1.00" } });
    s.transition(b.id, "submitting");
    s.transition(b.id, "unknown_external_state");
    s.transition(b.id, "queued", {}, "acknowledged_retry", {
      reserve: { usd: "0.30", limit: "1.00" },
    });
    s.close();

    const full = readFileSync(journal(), "utf-8");
    const lines = full.split("\n").filter(Boolean);
    for (let keep = 1; keep <= lines.length; keep++) {
      // Every whole-line prefix, and the same prefix followed by a torn next line.
      const prefix = `${lines.slice(0, keep).join("\n")}\n`;
      const torn = keep < lines.length ? lines[keep].slice(0, lines[keep].length >> 1) : "";
      for (const content of [prefix, prefix + torn]) {
        writeFileSync(journal(), content);
        for (const readOnly of [true, false]) {
          const view = store({ readOnly });
          const jobs = view.listJobs();
          const open = jobs.filter((job) => job.reservation?.state === "reserved");
          let reserved = ZERO;
          for (const job of open) reserved = add(reserved, parseUsd(job.reservation!.usd));
          let settled = ZERO;
          for (const job of jobs) {
            for (const event of view.events(job.id)) {
              if (event.type === "settled") {
                settled = add(settled, parseUsd(String(event.data!.usd)));
              }
            }
          }
          const snapshot = view.budget("1.00");
          expect(snapshot.reserved, `line ${keep} (${readOnly ? "ro" : "rw"})`).toBe(
            formatUsd(reserved)
          );
          expect(snapshot.settled, `line ${keep} (${readOnly ? "ro" : "rw"})`).toBe(
            formatUsd(settled)
          );
          view.close();
        }
      }
    }
  });

  it("rebuilds the same figures after close and reopen, writable and read-only", () => {
    const s = store();
    const a = s.createJob({ request: request("a"), reserve: { usd: "0.15", limit: "2.00" } });
    const b = s.createJob({ request: request("b"), reserve: { usd: "0.35", limit: "2.00" } });
    s.createJob({ request: request("c"), reserve: { usd: "0.05", limit: "2.00" } });
    s.transition(a.id, "running");
    s.transition(a.id, "completed", {}, "done", { settle: { usd: "0.12", status: "confirmed" } });
    s.transition(b.id, "cancelled", {}, "cancelled", { release: true });
    const before = s.budget("2.00");
    expect(before).toEqual({ limit: "2.00", reserved: "0.05", settled: "0.12", remaining: "1.83" });
    s.close();

    expect(store({ readOnly: true }).budget("2.00")).toEqual(before);
    const reopened = store();
    expect(reopened.budget("2.00")).toEqual(before);
    // The rebuilt ledger still enforces the limit.
    expect(() =>
      reopened.createJob({ request: request("d"), reserve: { usd: "1.84", limit: "2.00" } })
    ).toThrow(expect.objectContaining({ code: "BUDGET_EXCEEDED" }));
    reopened.createJob({ request: request("d"), reserve: { usd: "1.83", limit: "2.00" } });
    expect(reopened.budget("2.00").remaining).toBe("0.00");
  });

  it("refuses a budget operation with a malformed amount as corrupt, even under a valid crc", () => {
    const s = store();
    s.createJob({ request: request("a"), reserve: { usd: "0.10", limit: "1.00" } });
    s.createJob({ request: request("b"), reserve: { usd: "0.20", limit: "1.00" } });
    s.close();
    const lines = readFileSync(journal(), "utf-8").split("\n").filter(Boolean);
    const tx = JSON.parse(lines[1]) as { ops: Array<Record<string, unknown>>; crc: number };
    const budgetOp = tx.ops.find((op) => op.op === "budget")!;
    budgetOp.usd = "0.1e-1";
    tx.crc = crc32(Buffer.from(JSON.stringify(tx.ops), "utf-8"));
    lines[1] = JSON.stringify(tx);
    writeFileSync(journal(), `${lines.join("\n")}\n`);

    expect(() => store({ readOnly: true })).toThrow(
      expect.objectContaining({ code: "STORE_CORRUPT" })
    );
    expect(() => store()).toThrow(expect.objectContaining({ code: "STORE_CORRUPT" }));
  });
});

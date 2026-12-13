/**
 * The bounded improvement loop of the durable job engine, on the fake
 * provider network through the real Grok provider class (only `fetch` is
 * faked), with real clips made once by FFmpeg and judged by ffprobe.
 *
 * A request with an outcome contract runs one attempt at a time. After
 * each, the engine appends the attempt's evidence and settles its hold,
 * then either ends the job (outcome met, attempts exhausted, not
 * retryable, stalled, over the contract's spend limit, refused by the
 * shared or a workflow run's budget, rejected) or queues the next attempt
 * of the same request, priced and reserved again, before anything is sent.
 * The provider's submit counts, the bodies it received, the job store's
 * budget ledger and the receipt's outcome section are the evidence.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { Receipt } from "../execution/contract.js";
import { estimateOperation } from "../execution/execute.js";
import { hashFile } from "../takes/take.js";
import { artifactPath } from "../jobs/artifact-store.js";
import { isTerminalState } from "../jobs/states.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { add, formatUsd, parseUsd, sub, ZERO, type Usd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { registerCountedEvaluator, type CountedEvaluator } from "../testing/counted-evaluator.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork, type SimulateAsyncVideoOptions } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine, type JobSubmitInput } from "./engine.js";

const here = dirname(fileURLToPath(import.meta.url));
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(readFileSync(resolve(here, "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8")) as Record<string, unknown>,
);

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };
/** A 4 to 6 second clip: every short clip below misses it. */
const UNMET = { requirements: { durationSeconds: { min: 4, max: 6 } } };

let clips: string;
const clip: Record<"short" | "shorter" | "whole" | "corrupt" | "frame", Buffer> = { short: Buffer.alloc(0), shorter: Buffer.alloc(0), whole: Buffer.alloc(0), corrupt: Buffer.alloc(0), frame: Buffer.alloc(0) };

let root: string;
let stateDir: string;
let cwd: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
let evaluator: CountedEvaluator | undefined;
const savedEnv = { ...process.env };

function ffmpeg(name: string, args: string[]): Buffer {
  const path = join(clips, name);
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, path], { encoding: "utf-8" });
  if (made.status !== 0) throw new Error(`ffmpeg ${name}: ${made.stderr}`);
  return readFileSync(path);
}

const encode = (name: string, seconds: number, pattern = "testsrc") =>
  ffmpeg(name, ["-f", "lavfi", "-i", `${pattern}=size=64x36:rate=24:duration=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p"]);

beforeAll(() => {
  if (!ffmpegToolsAvailable()) return;
  clips = mkdtempSync(join(tmpdir(), "vibe-outcome-loop-clips-"));
  clip.short = encode("short.mp4", 2);
  clip.shorter = encode("shorter.mp4", 3, "testsrc2");
  clip.whole = encode("whole.mp4", 5);
  clip.frame = ffmpeg("frame.png", ["-f", "lavfi", "-i", "testsrc=size=64x36:rate=1:duration=1", "-frames:v", "1", "-update", "1"]);
  // A valid MP4 signature (an ftyp box) followed by bytes that are no MP4 at all.
  const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from("ftypisom"), 0x00, 0x00, 0x02, 0x00, ...Buffer.from("isomiso2")]);
  clip.corrupt = Buffer.concat([ftyp, Buffer.alloc(4096, 0x5a)]);
}, 60_000);

afterAll(() => {
  if (clips) rmSync(clips, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-outcome-loop-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
  Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
});

afterEach(() => {
  engine.halt();
  store.close();
  net.uninstall();
  evaluator?.unregister();
  evaluator = undefined;
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

/** The catalog estimate of one Grok attempt: the figure each attempt reserves. */
async function grokEstimate(): Promise<Usd> {
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  return parseUsd(estimated.estimate.estimate.usd);
}

function simulate(options: SimulateAsyncVideoOptions) {
  return simulateAsyncVideoProvider(net, { pollsUntilDone: 0, ...options });
}

async function submit(outcome: Record<string, unknown>, extra: Partial<JobSubmitInput> = {}): Promise<string> {
  const submitted = await engine.submit({ operation: "video.generate", params: GROK, cwd, via: "cli", outcome, ...extra } as JobSubmitInput);
  if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
  return submitted.job.id;
}

const resting = (job: Job) => isTerminalState(job.state) || job.state === "waiting_approval" || job.state === "unknown_external_state";

/** Tick the engine until the job rests: ended, waiting for approval, or in unknown_external_state. */
async function drive(id: string, until: (job: Job) => boolean = resting): Promise<Job> {
  for (let i = 0; i < 40; i++) {
    await engine.tick();
    await engine.idle();
    const job = store.getJob(id)!;
    if (until(job)) return job;
  }
  throw new Error(`job ${id} did not rest: ${store.getJob(id)?.state}`);
}

function receiptOf(job: Job): Receipt {
  if (!job.receipt) throw new Error(`job ${job.id} has no receipt (${job.state})`);
  expect(validateReceipt(job.receipt), JSON.stringify(validateReceipt.errors)).toBe(true);
  return job.receipt;
}

/** The sum of the attempts' settled costs in a receipt. */
function attemptSpend(receipt: Receipt): Usd {
  return receipt.outcome!.attempts.reduce((sum, attempt) => add(sum, parseUsd(attempt.cost.usd ?? "0")), ZERO);
}

describe.skipIf(!ffmpegToolsAvailable())("the bounded improvement loop", () => {
  it("AC-3: a corrupt file the provider delivered as a success fails integrity, skips compliance, and fails the receipt", async () => {
    const sim = simulate({ video: clip.corrupt });
    const id = await submit(UNMET);
    const job = await drive(id);

    // The provider accepted the submit and reported the job done; the bytes it served are not media.
    expect(sim.counts.grok).toMatchObject({ submits: 1, downloads: 1 });
    expect(job.history.map((h) => h.to)).toEqual(["queued", "submitting", "waiting_external", "collecting", "failed"]);
    const receipt = receiptOf(job);
    const { verdicts } = receipt.outcome!;
    expect(verdicts.execution.status).toBe("passed");
    expect(verdicts.integrity.status).toBe("failed");
    expect(verdicts.integrity.checks.find((c) => c.status === "failed")?.name).toMatch(/probe|decode/);
    expect(verdicts.compliance.status).toBe("skipped");
    expect(verdicts.compliance.reason).toContain("integrity failed");
    expect(receipt.status).toBe("failed");
    expect(job.state).toBe("failed");
    expect(job.error?.code).toBe("INTEGRITY_FAILED");
    // The artifact is kept for inspection.
    expect(job.artifacts).toHaveLength(1);
  });

  it("AC-5: with attempts.max 2 and a persistent failure, stops after exactly 2 submissions with the evidence of both", async () => {
    const sim = simulate({ videos: [clip.short, clip.shorter] });
    const id = await submit({ ...UNMET, attempts: { max: 2 } }, { params: { ...GROK, output: "clip.mp4" } });
    const job = await drive(id);

    expect(sim.counts.grok.submits).toBe(2);
    expect(job.state).toBe("failed");
    expect(job.attempts).toBe(2);
    expect(job.error?.code).toBe("OUTCOME_UNMET");
    const receipt = receiptOf(job);
    expect(receipt.status).toBe("partial");
    const outcome = receipt.outcome!;
    expect(outcome.stopReason).toBe("attempts_exhausted");
    expect(outcome.submissions).toBe(2);
    expect(outcome.attempts.map((a) => a.attempt)).toEqual([1, 2]);
    expect(outcome.attempts.map((a) => a.verdicts.compliance.checks.map((c) => [c.name, c.status, c.actual]))).toEqual([
      [["duration", "failed", "2.000 s"]],
      [["duration", "failed", "3.000 s"]],
    ]);
    expect(job.outcome).toMatchObject({ stopReason: "attempts_exhausted" });
    expect(job.outcome?.attempts).toHaveLength(2);
    expect(job.outcome?.pending).toBeUndefined();
    // The second attempt replaced the file the first delivered; the first's bytes stay in the artifact store.
    expect((await hashFile(join(cwd, "clip.mp4"))).sha256).toBe(outcome.attempts[1].outputs[0].hash.value);
    expect(existsSync(join(stateDir, "artifacts", "sha256", outcome.attempts[0].outputs[0].hash.value.slice(0, 2), outcome.attempts[0].outputs[0].hash.value))).toBe(true);
    const types = store.events(id).map((e) => e.type);
    expect(types.filter((t) => t === "outcome_evaluated")).toHaveLength(2);
    expect(types.filter((t) => t === "improvement_attempt")).toHaveLength(1);
    expect(types.filter((t) => t === "improvement_stopped")).toHaveLength(1);
    expect(job.history.filter((h) => h.reason === "improve")).toHaveLength(1);
  });

  it("AC-6: a retry over what remains of outcome.maxSpendUsd is not sent, nothing stays reserved, and the amounts are strings", async () => {
    const per = await grokEstimate();
    setPolicy({ maxSpendUsd: "100.00" });
    // Finished jobs report no charge, so each attempt settles at the estimate it reserved.
    const sim = simulate({ video: clip.short, reportUsage: false });
    const maxSpendUsd = formatUsd(per + per / 2n);
    const id = await submit({ ...UNMET, attempts: { max: 3 }, maxSpendUsd });
    const job = await drive(id);

    expect(sim.counts.grok.submits).toBe(1);
    expect(job.state).toBe("failed");
    const outcome = receiptOf(job).outcome!;
    expect(outcome.stopReason).toBe("budget_exhausted");
    expect(outcome.stopDetail).toMatchObject({ estimateUsd: formatUsd(per), remainingUsd: formatUsd(sub(parseUsd(maxSpendUsd), per)) });
    expect(typeof outcome.stopDetail?.estimateUsd).toBe("string");
    expect(typeof outcome.stopDetail?.remainingUsd).toBe("string");
    expect(store.budget("100.00")).toMatchObject({ reserved: "0.00", settled: formatUsd(per) });
    expect(engine.budget()).toMatchObject({ reserved: "0.00" });
  });

  it("AC-6: a user retry after budget_exhausted is refused against what remains of outcome.maxSpendUsd, with nothing sent or reserved", async () => {
    const per = await grokEstimate();
    setPolicy({ maxSpendUsd: "100.00" });
    const sim = simulate({ video: clip.short, reportUsage: false });
    const maxSpendUsd = formatUsd(per + per / 2n);
    const id = await submit({ ...UNMET, attempts: { max: 3 }, maxSpendUsd });
    const stopped = await drive(id);
    expect(receiptOf(stopped).outcome?.stopReason).toBe("budget_exhausted");

    const retried = await engine.retry(id);
    expect(retried.ok ? "accepted" : retried.failure.code).toBe("JOB_NOT_RETRYABLE");
    if (retried.ok) return;
    expect(retried.failure.data).toMatchObject({ estimateUsd: formatUsd(per), remainingUsd: formatUsd(sub(parseUsd(maxSpendUsd), per)) });
    expect(typeof retried.failure.data?.estimateUsd).toBe("string");
    expect(typeof retried.failure.data?.remainingUsd).toBe("string");
    await engine.tick();
    await engine.idle();

    // Nothing was written or sent: the job is as the loop left it.
    expect(sim.counts.grok.submits).toBe(1);
    const job = store.getJob(id)!;
    expect(job.state).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.history).toEqual(stopped.history);
    expect(attemptSpend(receiptOf(job))).toBe(per);
    expect(store.budget("100.00")).toMatchObject({ reserved: "0.00", settled: formatUsd(per) });
  });

  it("AC-6: a first attempt whose estimate is above outcome.maxSpendUsd is refused before any submit", async () => {
    const per = await grokEstimate();
    const sim = simulate({ video: clip.short });
    const refused = await engine.submit({ operation: "video.generate", params: GROK, cwd, via: "cli", outcome: { ...UNMET, maxSpendUsd: formatUsd(per - 1n) } });
    expect(refused.ok ? "accepted" : refused.failure.code).toBe("POLICY_DENIED");
    await engine.tick();
    await engine.idle();
    expect(sim.counts.grok.submits).toBe(0);
    expect(store.listJobs()).toHaveLength(0);
  });

  describe("AC-7: a retry above the approval threshold", () => {
    beforeEach(() => {
      setPolicy({ maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
    });

    async function firstAttempt(): Promise<{ id: string; sim: ReturnType<typeof simulate> }> {
      const sim = simulate({ video: clip.short });
      const id = await submit({ ...UNMET, attempts: { max: 2 } });
      expect(store.getJob(id)?.state).toBe("waiting_approval");
      const approved = await engine.approve(id, "cli");
      if (!approved.ok) throw new Error(approved.failure.error);
      const waiting = await drive(id, (job) => job.state === "waiting_approval" || isTerminalState(job.state));
      expect(waiting.state).toBe("waiting_approval");
      expect(sim.counts.grok.submits).toBe(1);
      return { id, sim };
    }

    it("waits in waiting_approval with nothing sent, and an approve sends exactly one more attempt", async () => {
      const per = await grokEstimate();
      const { id, sim } = await firstAttempt();
      const waiting = store.getJob(id)!;
      expect(waiting.attempts).toBe(2);
      expect(waiting.outcome?.pending).toMatchObject({ attempt: 2, waiting: "approval", estimateUsd: formatUsd(per) });
      expect(waiting.reservation).toEqual({ usd: formatUsd(per), state: "reserved" });
      expect(waiting.receipt).toBeNull();

      // An agent over MCP never approves.
      const viaMcp = await engine.approve(id, "mcp");
      expect(viaMcp.ok ? "approved" : viaMcp.failure.code).toBe("APPROVAL_NOT_ALLOWED");
      await drive(id, () => true);
      expect(sim.counts.grok.submits).toBe(1);

      const approved = await engine.approve(id, "cli");
      if (!approved.ok) throw new Error(approved.failure.error);
      const done = await drive(id);
      expect(sim.counts.grok.submits).toBe(2);
      expect(done.state).toBe("failed");
      expect(receiptOf(done).outcome).toMatchObject({ stopReason: "attempts_exhausted", submissions: 2 });
      expect(store.budget("100.00").reserved).toBe("0.00");
    });

    it("a reject ends the job with no further submit, the evidence so far and approval_rejected, its hold released", async () => {
      const { id, sim } = await firstAttempt();
      const rejected = await engine.reject(id, "cli", "not worth another try");
      if (!rejected.ok) throw new Error(rejected.failure.error);
      await drive(id);
      expect(sim.counts.grok.submits).toBe(1);

      const job = store.getJob(id)!;
      expect(job.state).toBe("failed");
      expect(job.error?.code).toBe("OUTCOME_UNMET");
      expect(job.error?.message).toContain("not worth another try");
      const receipt = receiptOf(job);
      expect(receipt.status).toBe("partial");
      expect(receipt.outcome).toMatchObject({ stopReason: "approval_rejected", submissions: 1 });
      expect(receipt.outcome!.attempts).toHaveLength(1);
      expect(receipt.outcome!.stopDetail?.message).toContain("rejected via cli");
      expect(job.outcome).toMatchObject({ stopReason: "approval_rejected" });
      expect(job.outcome?.pending).toBeUndefined();
      expect(job.reservation?.state).toBe("released");
      expect(store.budget("100.00").reserved).toBe("0.00");
      expect(job.artifacts).toHaveLength(1);
    });
  });

  describe("AC-8: a failure kind that is not retryable is not retried", () => {
    for (const answer of ["auth", "invalid-request"] as const) {
      it(`an ${answer} refusal makes exactly one submission and stops as not_retryable with its kind`, async () => {
        const sim = simulate({ submits: [answer], video: clip.short });
        const id = await submit({ ...UNMET, attempts: { max: 3 } });
        const job = await drive(id);

        expect(sim.counts.grok.submits).toBe(1);
        expect(job.state).toBe("failed");
        expect(job.error?.kind).toBe(answer);
        const receipt = receiptOf(job);
        expect(receipt.status).toBe("failed");
        expect(receipt.outcome).toMatchObject({ stopReason: "not_retryable", stopDetail: { kind: answer }, submissions: 1 });
        expect(receipt.outcome!.verdicts.execution.status).toBe("failed");
        expect(receipt.outcome!.verdicts.integrity.status).toBe("skipped");
      });
    }

    it("a submit that timed out after the provider took it ends in unknown_external_state with one submission", async () => {
      const sim = simulate({ submit: "timeout-after-accept", video: clip.short });
      const id = await submit({ ...UNMET, attempts: { max: 3 } });
      const job = await drive(id);
      expect(job.state).toBe("unknown_external_state");
      expect(sim.counts.grok.submits).toBe(1);
      await drive(id);
      expect(sim.counts.grok.submits).toBe(1);
    });

    it("a retryable refusal (rate limit) is tried again under the contract", async () => {
      const sim = simulate({ submits: ["rate-limited"], video: clip.whole });
      const id = await submit({ ...UNMET, attempts: { max: 2 } });
      const job = await drive(id);
      expect(sim.counts.grok.submits).toBe(2);
      expect(job.state).toBe("completed");
      const outcome = receiptOf(job).outcome!;
      expect(outcome.stopReason).toBe("outcome_met");
      expect(outcome.attempts.map((a) => a.verdicts.execution.status)).toEqual(["failed", "passed"]);
    });

    it("two identical retryable refusals in a row are not a stall: the loop goes on to the attempt limit", async () => {
      const sim = simulate({ submits: ["rate-limited", "rate-limited"], video: clip.whole });
      const id = await submit({ ...UNMET, attempts: { max: 3 } });
      const job = await drive(id);
      expect(sim.counts.grok.submits).toBe(3);
      expect(job.state).toBe("completed");
      const outcome = receiptOf(job).outcome!;
      expect(outcome.stopReason).toBe("outcome_met");
      expect(outcome.attempts.map((a) => a.verdicts.execution.status)).toEqual(["failed", "failed", "passed"]);
    });
  });

  it("AC-9: the identical failing artifact every time stops as stalled before the attempt limit", async () => {
    const sim = simulate({ video: clip.short });
    const id = await submit({ ...UNMET, attempts: { max: 3 } });
    const job = await drive(id);
    expect(sim.counts.grok.submits).toBe(2);
    expect(sim.counts.grok.submits).toBeLessThan(3);
    const outcome = receiptOf(job).outcome!;
    expect(outcome.stopReason).toBe("stalled");
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.stopDetail?.message).toContain("compliance.duration");
  });

  it("AC-9: a request whose own duration the clip measures is not retried, since the same request cannot meet the requirement", async () => {
    const sim = simulate({ video: clip.short });
    const id = await submit({ ...UNMET, attempts: { max: 3 } }, { params: { ...GROK, duration: 2 } });
    const job = await drive(id);
    expect(sim.counts.grok.submits).toBe(1);
    expect(receiptOf(job).outcome).toMatchObject({ stopReason: "not_retryable" });
    expect(receiptOf(job).outcome!.stopDetail?.message).toContain("duration 2");
  });

  it("AC-10: every submission of one execution carries the same prompt and parameters", async () => {
    const sim = simulate({ videos: [clip.short, clip.shorter, clip.short] });
    const id = await submit({ ...UNMET, attempts: { max: 3 } }, { params: { ...GROK, ratio: "16:9", seed: 7 } });
    await drive(id);
    expect(sim.submitBodies).toHaveLength(3);
    const [first, ...rest] = sim.submitBodies;
    expect((first.body as { prompt?: string }).prompt).toBe(GROK.prompt);
    for (const later of rest) expect(later.body).toEqual(first.body);
    expect(store.getJob(id)?.request.params).toEqual({ ...GROK, ratio: "16:9", seed: 7 });
  });

  describe("AC-11: every attempt goes through the budget ledger", () => {
    it("reserves each attempt before its submit and settles it when it ends: the ledger equals the receipt's attempt costs", async () => {
      const per = await grokEstimate();
      setPolicy({ maxSpendUsd: "100.00" });
      const sim = simulate({ videos: [clip.short, clip.shorter] });
      const snapshots: Array<{ submits: number; reserved: string; settled: string }> = [];
      const unsubscribe = store.subscribe((event) => {
        if (event.type === "transition" && (event.data?.to === "submitting" || event.data?.reason === "improve")) {
          const budget = store.budget("100.00");
          snapshots.push({ submits: sim.counts.grok.submits, reserved: budget.reserved, settled: budget.settled });
        }
      });
      const id = await submit({ ...UNMET, attempts: { max: 2 } });
      const job = await drive(id);
      unsubscribe();

      expect(sim.counts.grok.submits).toBe(2);
      // Each submit is preceded by a held reservation; between attempts the first is settled and the second held.
      expect(snapshots[0]).toEqual({ submits: 0, reserved: formatUsd(per), settled: "0.00" });
      const settledOne = snapshots[1].settled;
      expect(snapshots[1]).toMatchObject({ submits: 1, reserved: formatUsd(per) });
      expect(parseUsd(settledOne)).toBeGreaterThan(0n);
      expect(snapshots[2]).toEqual({ submits: 1, reserved: formatUsd(per), settled: settledOne });
      const receipt = receiptOf(job);
      const final = store.budget("100.00");
      expect(final.reserved).toBe("0.00");
      expect(final.settled).toBe(formatUsd(attemptSpend(receipt)));
      expect(receipt.outcome!.attempts.every((a) => a.cost.status === "confirmed")).toBe(true);
    });

    it("a retry the shared budget cannot hold is refused with BUDGET_EXCEEDED and not sent", async () => {
      const per = await grokEstimate();
      const limit = formatUsd(per + per / 2n);
      setPolicy({ maxSpendUsd: limit });
      const sim = simulate({ video: clip.short, reportUsage: false });
      const id = await submit({ ...UNMET, attempts: { max: 3 } });
      const job = await drive(id);

      expect(sim.counts.grok.submits).toBe(1);
      expect(job.state).toBe("failed");
      expect(job.error?.code).toBe("BUDGET_EXCEEDED");
      expect(job.error?.data).toMatchObject({ estimateUsd: formatUsd(per), remainingUsd: formatUsd(per / 2n), limitUsd: limit });
      const receipt = receiptOf(job);
      expect(receipt.outcome).toMatchObject({ stopReason: "budget_exhausted", stopDetail: { estimateUsd: formatUsd(per), remainingUsd: formatUsd(per / 2n) } });
      expect(store.budget(limit)).toEqual({ limit, reserved: "0.00", settled: formatUsd(per), remaining: formatUsd(per / 2n) });
      expect(formatUsd(attemptSpend(receipt))).toBe(formatUsd(per));
    });

    it("a retry a workflow run's budget cannot hold is refused and not sent", async () => {
      const per = await grokEstimate();
      const budgetUsd = formatUsd(per + per / 2n);
      const at = new Date().toISOString();
      store.putWorkflowRun({
        id: "wf_loop",
        name: "loop budget",
        version: "1",
        status: "running",
        definition: {},
        inputs: {},
        definitionHash: "00".repeat(32),
        sourcePath: null,
        cwd,
        via: "cli",
        budgetUsd,
        parallelism: 1,
        steps: {},
        createdAt: at,
        updatedAt: at,
      });
      const sim = simulate({ video: clip.short, reportUsage: false });
      const id = await submit({ ...UNMET, attempts: { max: 3 } }, { workflow: { runId: "wf_loop", stepId: "clip", budgetUsd } });
      const job = await drive(id);

      expect(sim.counts.grok.submits).toBe(1);
      expect(job.error).toMatchObject({ code: "BUDGET_EXCEEDED", data: { scope: "workflow", runId: "wf_loop" } });
      expect(receiptOf(job).outcome?.stopReason).toBe("budget_exhausted");
      expect(store.groupBudget("wf_loop", budgetUsd)).toMatchObject({ reserved: "0.00", settled: formatUsd(per) });
    });

    it("a restart between attempts neither loses the evidence nor sends an extra submission", async () => {
      setPolicy({ maxSpendUsd: "100.00" });
      const sim = simulate({ videos: [clip.short, clip.shorter] });
      // Stop the engine right after the commit that queues the next attempt, as a crash would.
      const unsubscribe = store.subscribe((event) => {
        if (event.type === "transition" && event.data?.reason === "improve") engine.halt();
      });
      const id = await submit({ ...UNMET, attempts: { max: 2 } });
      await drive(id, (job) => job.state === "queued" && job.attempts === 2);
      unsubscribe();
      expect(sim.counts.grok.submits).toBe(1);
      store.close();

      store = openJobStore(stateDir);
      const reopened = store.getJob(id)!;
      expect(reopened.state).toBe("queued");
      expect(reopened.outcome?.attempts).toHaveLength(1);
      expect(reopened.outcome?.pending).toMatchObject({ attempt: 2 });
      engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
      const report = await engine.recover();
      expect(report.actions).toEqual([]);
      const job = await drive(id);

      expect(sim.counts.grok.submits).toBe(2);
      const receipt = receiptOf(job);
      expect(receipt.outcome!.attempts.map((a) => a.attempt)).toEqual([1, 2]);
      expect(receipt.outcome!.stopReason).toBe("attempts_exhausted");
      expect(store.budget("100.00").reserved).toBe("0.00");
      expect(store.budget("100.00").settled).toBe(formatUsd(attemptSpend(receipt)));
    });
  });

  describe("AC-12: semantic evaluation is off by default and adds no submission", () => {
    it("without an evaluator the outcome section says not_performed", async () => {
      simulate({ video: clip.whole });
      const job = await drive(await submit(UNMET));
      const receipt = receiptOf(job);
      expect(job.state).toBe("completed");
      expect(receipt.status).toBe("completed");
      expect(receipt.outcome!.semantic.status).toBe("not_performed");
      expect(receipt.validation.semantic.status).toBe("not-performed");
    });

    it("the evaluator is not called when a deterministic verdict failed", async () => {
      evaluator = registerCountedEvaluator();
      simulate({ video: clip.short });
      const job = await drive(await submit({ ...UNMET, semantic: { evaluator: evaluator.id } }));
      expect(evaluator.calls).toHaveLength(0);
      expect(receiptOf(job).outcome!.semantic).toMatchObject({ status: "not_performed", evaluator: { id: evaluator.id, version: "1" } });
    });

    it("a failing semantic verdict is recorded as probabilistic and causes no further submission", async () => {
      evaluator = registerCountedEvaluator({ verdict: "failed" });
      const sim = simulate({ video: clip.whole });
      const job = await drive(await submit({ ...UNMET, attempts: { max: 3 }, semantic: { evaluator: evaluator.id } }));
      expect(sim.counts.grok.submits).toBe(1);
      expect(evaluator.calls).toHaveLength(1);
      const receipt = receiptOf(job);
      expect(job.state).toBe("completed");
      expect(receipt.outcome!.stopReason).toBe("outcome_met");
      expect(receipt.outcome!.semantic).toMatchObject({ status: "failed", probabilistic: true, evaluator: { id: evaluator.id, version: "1" } });
      expect(receipt.outcome!.semantic.limitations?.length).toBeGreaterThan(0);
      expect(receipt.outcome!.semantic.evidence?.length).toBeGreaterThan(0);
      expect(receipt.validation.semantic.status).toBe("performed");
    });
  });

  it("the mock provider's local attempts replace the output the attempt before delivered, and a user retry respects attempts.max", async () => {
    // The mock provider runs in the engine; its first frame is a real PNG.
    writeFileSync(join(cwd, "frame.png"), clip.frame);
    const id = await submit(
      { ...UNMET, attempts: { max: 2 } },
      { params: { provider: "mock", prompt: "a paper boat drifts", image: "frame.png", output: "mock.mp4" } },
    );
    const job = await drive(id);
    expect(job.state).toBe("failed");
    const outcome = receiptOf(job).outcome!;
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.stopReason).toBe("attempts_exhausted");
    expect(existsSync(join(cwd, "mock.mp4"))).toBe(true);
    expect(outcome.attempts.every((a) => a.provider === "mock" && a.cost.usd === "0.00")).toBe(true);

    const retried = await engine.retry(id);
    expect(retried.ok ? "retried" : retried.failure.code).toBe("JOB_NOT_RETRYABLE");
  });

  it("a user retry of a stalled mock job with attempts left runs a third attempt that replaces the output it delivered", async () => {
    writeFileSync(join(cwd, "frame.png"), clip.frame);
    const id = await submit(
      { ...UNMET, attempts: { max: 3 } },
      { params: { provider: "mock", prompt: "a paper boat drifts", image: "frame.png", output: "retry3.mp4" } },
    );
    const stalled = await drive(id);
    expect(stalled.state).toBe("failed");
    expect(stalled.attempts).toBe(2);
    expect(receiptOf(stalled).outcome!.stopReason).toBe("stalled");
    const delivered = stalled.artifacts.find((artifact) => artifact.path === join(cwd, "retry3.mp4"));
    expect(delivered).toBeDefined();

    const retried = await engine.retry(id);
    expect(retried.ok ? "retried" : retried.failure.code).toBe("retried");
    // The bytes the earlier attempts delivered stay in the artifact store before the file may be replaced.
    expect(existsSync(artifactPath(stateDir, delivered!.hash.value))).toBe(true);

    const job = await drive(id);
    expect(job.attempts).toBe(3);
    expect(job.state).toBe("failed");
    expect(job.error?.code).toBe("OUTCOME_UNMET");
    const outcome = receiptOf(job).outcome!;
    expect(outcome.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(outcome.stopReason).toBe("attempts_exhausted");
    expect(existsSync(join(cwd, "retry3.mp4"))).toBe(true);
    expect(job.artifacts.some((artifact) => artifact.path === join(cwd, "retry3.mp4"))).toBe(true);
    expect(job.outcome?.pending).toBeUndefined();
  });

  it("a user retry refused when it is dispatched ends the job with the last receipt and a stop reason", async () => {
    engine.halt();
    // A policy changed after the retry was accepted refuses the third attempt at dispatch.
    engine = createJobEngine({
      store,
      stateDir,
      concurrency: 4,
      pollIntervalMs: 1000,
      hooks: { beforeRun: (job) => (job.attempts >= 3 ? setPolicy({ allowedProviders: ["grok"] }) : undefined) },
    });
    writeFileSync(join(cwd, "frame.png"), clip.frame);
    const id = await submit(
      { ...UNMET, attempts: { max: 3 } },
      { params: { provider: "mock", prompt: "a paper boat drifts", image: "frame.png", output: "refused.mp4" } },
    );
    const stalled = await drive(id);
    expect(receiptOf(stalled).outcome!.stopReason).toBe("stalled");

    const retried = await engine.retry(id);
    expect(retried.ok ? "retried" : retried.failure.code).toBe("retried");
    const job = await drive(id);
    expect(job.state).toBe("failed");
    expect(job.attempts).toBe(3);
    const outcome = receiptOf(job).outcome!;
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.stopReason).toBe("not_retryable");
    expect(job.outcome).toMatchObject({ stopReason: "not_retryable" });
    expect(job.outcome?.pending).toBeUndefined();
  });
});

/**
 * Outcome contracts on the synchronous execute path with real FFmpeg. The
 * mock video provider's call succeeds and its clip decodes, so a 2-second
 * clip against a 4 to 6 second contract is `partial`: execution and
 * integrity passed, compliance failed with the expected range and the
 * measured duration, and the caller's structured error exits non-zero. A
 * clip that meets the contract is `completed`. A request without an
 * outcome member gets the receipt it got before outcome contracts existed:
 * the same members, no outcome section, nothing measured beyond the
 * technical checks. A first attempt priced above the contract's spend
 * limit is refused before anything runs.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { ExitCode } from "../commands/output.js";
import type { ExecutionResult, Receipt } from "./contract.js";
import { estimateOperation, executeOperation, receiptFailure, validateOperation } from "./execute.js";

const here = dirname(fileURLToPath(import.meta.url));
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(readFileSync(resolve(here, "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8")) as Record<string, unknown>,
);
const preM6 = JSON.parse(readFileSync(join(here, "fixtures", "receipts", "pre-m6.json"), "utf-8")) as Receipt;

let root: string;
let cwd: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-exec-outcome-"));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

const run = (operation: string, params: Record<string, unknown>, outcome?: Record<string, unknown>) =>
  executeOperation({ operation, params, ...(outcome !== undefined ? { outcome } : {}) }, { cwd, via: "cli", stateDir });

async function frame(): Promise<void> {
  receiptOf(await run("image.generate", { provider: "mock", prompt: "a paper boat", width: 64, height: 36, output: "frame.png" }));
}

const video = (output: string, duration: number) => ({ provider: "mock", prompt: "a paper boat drifts", image: "frame.png", output, duration });

/** The top-level members a receipt carried before outcome contracts, in order. */
function members(receipt: Receipt): string[] {
  return Object.keys(receipt);
}

describe.skipIf(!ffmpegToolsAvailable())("outcome contracts on operation execute", () => {
  it("a 2-second mock clip against a 4 to 6 second contract is partial, with the expected range and the measured duration", async () => {
    await frame();
    const receipt = receiptOf(await run("video.generate", video("short.mp4", 2), { requirements: { durationSeconds: { min: 4, max: 6 }, format: "video/mp4" } }));

    expect(receipt.status).toBe("partial");
    const outcome = receipt.outcome!;
    expect(outcome.verdicts.execution.status).toBe("passed");
    expect(outcome.verdicts.integrity.status).toBe("passed");
    expect(outcome.verdicts.technical.status).toBe("passed");
    expect(outcome.verdicts.compliance.status).toBe("failed");
    expect(outcome.verdicts.compliance.checks).toEqual([
      expect.objectContaining({ name: "format", status: "passed", expected: "video/mp4" }),
      { name: "duration", status: "failed", expected: "4 to 6 s, inclusive, with 0.1 s tolerance", actual: "2.000 s" },
    ]);
    expect(outcome.contract).toEqual({ requirements: { durationSeconds: { min: 4, max: 6 }, format: "video/mp4" } });
    expect(outcome.semantic).toEqual({ status: "not_performed", reason: "No semantic evaluator was selected." });
    expect(outcome.attempts).toHaveLength(1);
    expect(outcome.attempts[0]).toMatchObject({ attempt: 1, provider: "mock", model: null, cost: { status: "confirmed", usd: "0.00", basis: "none" } });
    expect(outcome.attempts[0].verdicts).toEqual(outcome.verdicts);
    expect(outcome.attempts[0].outputs).toEqual(receipt.outputs);
    expect(outcome).toMatchObject({ submissions: 1, stopReason: "attempts_exhausted" });
    expect(receipt.error?.code).toBe("OUTCOME_UNMET");
    expect(receipt.error?.message).toContain("duration (expected 4 to 6 s");
    // The artifact stays: it is whole, only its length is wrong.
    expect(receipt.outputs).toHaveLength(1);
    expect(existsSync(join(cwd, "short.mp4"))).toBe(true);
    expect(validateReceipt(receipt), JSON.stringify(validateReceipt.errors)).toBe(true);

    // The caller's structured error: non-zero exit, the receipt in data.
    const failure = receiptFailure(receipt);
    expect(failure.exitCode).toBe(ExitCode.GENERAL);
    expect(failure.data?.receipt).toBe(receipt);
  });

  it("a clip that meets the contract completes with every verdict passed", async () => {
    await frame();
    const receipt = receiptOf(
      await run("video.generate", video("long.mp4", 5), {
        requirements: { durationSeconds: { min: 4, max: 6 }, format: "video/mp4", resolution: { width: 64, height: 36 }, aspectRatio: "16:9", audio: "absent", artifactCount: 1 },
        attempts: { max: 1 },
        maxSpendUsd: "0.00",
      }),
    );
    expect(receipt.status).toBe("completed");
    for (const verdict of Object.values(receipt.outcome!.verdicts)) expect(verdict.status).toBe("passed");
    expect(receipt.outcome).toMatchObject({ submissions: 1, stopReason: "outcome_met" });
    expect(receipt.error).toBeUndefined();
    expect(validateReceipt(receipt), JSON.stringify(validateReceipt.errors)).toBe(true);
  });

  it("a request without an outcome member gets the receipt it always got", async () => {
    await frame();
    const plain = receiptOf(await run("video.generate", video("plain.mp4", 2)));
    expect(plain.status).toBe("completed");
    expect("outcome" in plain).toBe(false);
    expect(plain.validation).toEqual({ technical: { status: "passed", checks: plain.validation.technical.checks }, semantic: { status: "not-performed" } });
    expect(plain.validation.technical.checks.map((check) => check.name)).toEqual(["exists", "mime", "dimensions"]);
    expect(members(plain)).toEqual(["schemaVersion", "executionId", "operation", "status", "request", "provider", "model", "inputs", "outputs", "timing", "cost", "validation", "accounting", "routing"]);

    // The mock image receipt has exactly the members of the committed pre-M6 fixture, in the same order.
    const image = receiptOf(await run("image.generate", { provider: "mock", prompt: "a title card", width: 48, height: 24, output: "card.png" }));
    expect(members(image)).toEqual(members(preM6));
    expect(image.validation).toEqual(preM6.validation);
  });

  it("refuses a first attempt the contract's spend limit cannot cover, before anything runs", async () => {
    const ctx = { cwd, via: "cli" as const, stateDir };
    // A catalog-priced image: its estimate is above a one-micro-dollar limit.
    const priced = { operation: "image.generate", params: { provider: "openai", prompt: "a paper boat", output: "paid.png" }, outcome: { maxSpendUsd: "0.000001" } };
    // A video request the catalog cannot price: no amount to hold against the limit.
    const unpriced = { operation: "video.generate", params: { provider: "seedance", prompt: "a paper boat", output: "paid.mp4" }, outcome: { maxSpendUsd: "100" } };
    for (const [request, rule] of [
      [priced, "outcome_max_spend"],
      [unpriced, "outcome_unknown_cost"],
    ] as const) {
      // operation execute refuses the async video request as async before its contract; a job submit gets validate's refusal.
      const execute = request.operation === "image.generate" ? [await executeOperation(request, ctx)] : [];
      for (const result of [await validateOperation(request, ctx), await estimateOperation(request, ctx), ...execute]) {
        if (result.ok) throw new Error("expected a refusal");
        expect(result.failure).toMatchObject({ code: "POLICY_DENIED", data: { rule, maxSpendUsd: request.outcome.maxSpendUsd } });
      }
    }
    expect(existsSync(join(cwd, "paid.png"))).toBe(false);
    expect(existsSync(join(cwd, "paid.mp4"))).toBe(false);
  });
});

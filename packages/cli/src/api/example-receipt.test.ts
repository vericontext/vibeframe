/**
 * The example client's receipt reader (`examples/eikonexus-integration/
 * receipt.mjs`) on receipts with and without an outcome section.
 *
 * - A receipt without an outcome section (`completed.json`, `m7-routing.json`)
 *   reads as before: no outcome summary, and `completed` is a success.
 * - The M8 fixture (`m8-outcome.json`) has an outcome section: the summary
 *   names the stop reason and the four verdicts.
 * - A `partial` receipt (the M8 fixture with compliance failed, as a run
 *   whose whole output misses a requirement writes it) is not a success,
 *   and `requireSucceeded` refuses it naming the failed verdict, as it
 *   refuses a `failed` one.
 * - `check-receipt` prints the status and the outcome line, and exits 0
 *   for every receipt of the supported major whatever its status.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import type { Receipt } from "../execution/contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(here, "..", "..", "..", "..", "examples", "eikonexus-integration");
const FIXTURES = resolve(here, "..", "execution", "fixtures", "receipts");

interface ReceiptReader {
  receiptSucceeded(receipt: Receipt): boolean;
  outcomeSummary(receipt: Receipt): string | null;
  requireSucceeded(receipt: Receipt): void;
}

let reader: ReceiptReader;
const roots: string[] = [];

beforeAll(async () => {
  reader = (await import(pathToFileURL(join(EXAMPLE, "receipt.mjs")).href)) as ReceiptReader;
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fixture = (name: string): Receipt => JSON.parse(readFileSync(join(FIXTURES, name), "utf-8")) as Receipt;

/** The M8 fixture as a run whose whole output missed its duration requirement writes it. */
function partialReceipt(): Receipt {
  const receipt = fixture("m8-outcome.json");
  const outcome = receipt.outcome;
  if (!outcome) throw new Error("m8-outcome.json has no outcome section");
  const compliance = { status: "failed" as const, reason: "duration is 2.000 s, outside 4 to 6 s", checks: [{ name: "duration", status: "failed" as const, expected: "4 to 6 s", actual: "2.000 s" }] };
  return {
    ...receipt,
    status: "partial",
    error: { code: "OUTCOME_UNMET", message: "Output does not meet the outcome contract." },
    outcome: { ...outcome, verdicts: { ...outcome.verdicts, compliance }, stopReason: "attempts_exhausted" },
  };
}

function checkReceipt(receipt: Receipt): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), "vibe-example-receipt-"));
  roots.push(root);
  const file = join(root, "receipt.json");
  writeFileSync(file, JSON.stringify({ receipt }));
  const result = spawnSync(process.execPath, [join(EXAMPLE, "client.mjs"), "check-receipt", file], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "" } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the example client's receipt reader", () => {
  it("reads a receipt without an outcome section as before: no summary, and completed is a success", () => {
    for (const name of ["completed.json", "m7-routing.json", "pre-m6.json"]) {
      const receipt = fixture(name);
      expect(receipt.outcome, name).toBeUndefined();
      expect(reader.outcomeSummary(receipt), name).toBeNull();
      expect(reader.receiptSucceeded(receipt), name).toBe(true);
      expect(() => reader.requireSucceeded(receipt), name).not.toThrow();
    }
  });

  it("summarizes the outcome section of an M8 receipt: the stop reason and the four verdicts", () => {
    const receipt = fixture("m8-outcome.json");
    expect(reader.receiptSucceeded(receipt)).toBe(true);
    expect(reader.outcomeSummary(receipt)).toBe(
      "stopped outcome_met after 1 attempt(s): execution passed, integrity passed, technical passed, compliance passed, semantic passed",
    );
  });

  it("treats a partial receipt, like a failed one, as not successful", () => {
    const partial = partialReceipt();
    expect(reader.receiptSucceeded(partial)).toBe(false);
    expect(reader.outcomeSummary(partial)).toContain("compliance failed");
    expect(() => reader.requireSucceeded(partial)).toThrow(/is partial, not completed: compliance failed \(duration is 2\.000 s, outside 4 to 6 s\)/);
    let code: unknown;
    try {
      reader.requireSucceeded(partial);
    } catch (error) {
      code = (error as { code?: unknown }).code;
    }
    expect(code).toBe("RECEIPT_NOT_COMPLETED");

    const failed = fixture("failed.json");
    expect(reader.receiptSucceeded(failed)).toBe(false);
    expect(() => reader.requireSucceeded(failed)).toThrow(/is failed, not completed/);
  });

  it("check-receipt prints the status and the outcome line and exits 0 for receipts with and without an outcome section", () => {
    const plain = checkReceipt(fixture("completed.json"));
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("status: completed, a success");
    expect(plain.stdout).not.toContain("outcome:");

    const partial = checkReceipt(partialReceipt());
    expect(partial.status, partial.stderr).toBe(0);
    expect(partial.stdout).toContain("schemaVersion 1");
    expect(partial.stdout).toContain("status: partial, not a success");
    expect(partial.stdout).toContain("outcome: stopped attempts_exhausted after 1 attempt(s): execution passed, integrity passed, technical passed, compliance failed");
  });
});

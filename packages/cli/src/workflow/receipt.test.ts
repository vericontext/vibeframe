/**
 * The committed workflow receipt schema: a receipt a real run produced (two
 * mock image steps and a skipped step, through the runtime) validates
 * against it, with each step's execution receipt validated by reference to
 * the execution receipt schema; receipts with a missing total, an unknown
 * field, a float amount or a malformed step are rejected. The receipt is
 * the one stored on the run record, and carries no key.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HARNESS_KEYS, openWorkflowHarness, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();

const WORKFLOW = `
version: 1
name: two stills
inputs:
  prompt:
    type: string
    default: a paper boat
  extra:
    type: boolean
    default: false
steps:
  - id: first
    operation: image.generate
    params:
      provider: mock
      prompt: \${{ inputs.prompt }}
      output: first.png
      width: 32
      height: 18
  - id: second
    operation: image.generate
    needs: [first]
    params:
      provider: mock
      prompt: \${{ inputs.prompt }} at dusk
      output: second.png
      width: 32
      height: 18
  - id: maybe
    operation: image.generate
    when: { ref: inputs.extra, equals: true }
    params:
      provider: mock
      prompt: never
      output: maybe.png
`;

let h: WorkflowHarness;

beforeEach(async () => {
  h = await openWorkflowHarness();
});

afterEach(async () => {
  await h.close();
});

async function producedReceipt(): Promise<WorkflowReceipt> {
  const result = await h.run(h.file("stills.yaml", WORKFLOW));
  if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  expect(result.run.status).toBe("completed");
  return result.receipt!;
}

describe("the workflow receipt schema", () => {
  it("accepts a receipt a real run produced, and it is the one stored on the run", async () => {
    const receipt = await producedReceipt();
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(h.record(receipt.runId).receipt).toEqual(receipt);

    expect(receipt).toMatchObject({ schemaVersion: "1", workflow: { name: "two stills", version: "1" }, status: "completed", inputs: { prompt: "a paper boat", extra: false } });
    expect(receipt.steps.map((step) => [step.id, step.status])).toEqual([
      ["first", "completed"],
      ["second", "completed"],
      ["maybe", "skipped"],
    ]);
    const [first, second, maybe] = receipt.steps;
    for (const step of [first, second]) {
      expect(step.jobId).toBeTruthy();
      expect(step.executionId).toBe(step.receipt?.executionId);
      expect(step.receipt?.jobId).toBe(step.jobId);
      expect(step.artifacts).toHaveLength(1);
      expect(step.artifacts[0].sha256).toBe(step.receipt?.outputs[0].hash.value);
      expect(step.cost).toEqual({ status: "confirmed", usd: "0.00", basis: "none" });
    }
    expect(maybe.jobId).toBeUndefined();
    expect(maybe.artifacts).toEqual([]);
    expect(receipt.totals).toEqual({ estimatedUsd: "0.00", confirmedUsd: "0.00", committedUsd: "0.00", unknownSteps: [] });
    expect(receipt.budget).toEqual({ limit: null, reserved: "0.00", settled: "0.00", remaining: null });
    const text = JSON.stringify(receipt);
    for (const key of Object.values(HARNESS_KEYS)) expect(text).not.toContain(key);
  });

  it("rejects receipts that break it", async () => {
    const receipt = await producedReceipt();
    const broken: Array<[string, unknown]> = [
      ["no totals", { ...receipt, totals: undefined }],
      ["an unknown field", { ...receipt, secret: "x" }],
      ["a float amount", { ...receipt, totals: { ...receipt.totals, confirmedUsd: 0.5 } }],
      ["an unknown status", { ...receipt, status: "paused" }],
      ["a step with no cost", { ...receipt, steps: [{ ...receipt.steps[0], cost: undefined }] }],
      ["an unknown cost with an amount", { ...receipt, steps: [{ ...receipt.steps[0], cost: { status: "unknown", usd: "1.00", basis: "none" } }] }],
      ["a step receipt that is not an execution receipt", { ...receipt, steps: [{ ...receipt.steps[0], receipt: { executionId: "x" } }] }],
      ["an artifact with no hash", { ...receipt, steps: [{ ...receipt.steps[0], artifacts: [{ path: "/a.png", mimeType: "image/png", bytes: 1 }] }] }],
    ];
    for (const [what, value] of broken) {
      expect(validate(JSON.parse(JSON.stringify(value))), what).toBe(false);
    }
  });
});

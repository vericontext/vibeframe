/**
 * Workflow steps with outcome contracts, on an in-process runtime with the
 * mock providers and local FFmpeg (no key, nothing billed).
 *
 * - A run whose still and clip meet their contracts completes: each
 *   contracted step's job ran with the contract, and its execution receipt
 *   in the workflow receipt carries the outcome section with the four
 *   verdicts passed and the stop reason `outcome_met`; the step without a
 *   contract has no outcome section.
 * - A run whose clip cannot meet its duration requirement (a 2-second mock
 *   clip against 4 to 6 seconds) does not complete: the clip's job makes
 *   the attempts its contract allows (2, not the step's retry.maxAttempts
 *   of 3) and ends `failed` with OUTCOME_UNMET, the step is `failed`, the
 *   transcode after it is `not_run` and wrote nothing, the run is `failed`,
 *   and the workflow receipt carries the clip's partial receipt with
 *   compliance failed (the expected range and the measured duration) and
 *   the evidence of both attempts.
 *
 * Both workflow receipts validate against the committed schema.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { OUTCOME_UNMET } from "../runtime/engine.js";
import { openWorkflowHarness, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import type { WorkflowReceipt } from "./receipt.js";

let h: WorkflowHarness;

beforeEach(async () => {
  h = await openWorkflowHarness();
});

afterEach(async () => {
  await h.close();
});

/**
 * A mock still and a mock image-to-video clip under contracts, then a local
 * transcode of the clip. The clip asks for no duration (the mock's default
 * is 2 seconds): a request that asked for 2 seconds against a 4-to-6
 * contract would stop after one attempt as not retryable.
 */
function workflow(clipDuration: { min: number; max: number }): string {
  return `
version: 1
name: outcome steps
budget:
  usd: "0.10"
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: a paper boat, width: 64, height: 36, output: out/still.png }
    outcome:
      requirements: { format: image/png, resolution: { width: 64, height: 36 }, aspectRatio: "16:9" }
      maxSpendUsd: "0.05"
  - id: clip
    operation: video.generate
    retry: { maxAttempts: 3 }
    params: { provider: mock, prompt: a paper boat drifts, image: "\${{ steps.still.output }}", output: out/clip.mp4 }
    outcome:
      requirements: { format: video/mp4, durationSeconds: { min: ${clipDuration.min}, max: ${clipDuration.max} }, audio: absent }
      attempts: { max: 2 }
      maxSpendUsd: "0.05"
  - id: final
    operation: media.transcode
    params: { input: "\${{ steps.clip.output }}", output: out/final.mp4 }
`;
}

const PASSED = { status: "passed" };
const ALL_PASSED = { execution: PASSED, integrity: PASSED, technical: PASSED, compliance: PASSED };

describe.skipIf(!ffmpegToolsAvailable())("workflow steps with outcome contracts", () => {
  it("completes a run whose steps meet their contracts, each step receipt carrying its outcome section", async () => {
    const result = await h.run(h.file("pass.yaml", workflow({ min: 1.5, max: 2.5 })));
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.run.status).toBe("completed");
    const receipt = result.receipt as WorkflowReceipt;
    const validate = workflowReceiptValidator();
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.status).toBe("completed");
    expect(receipt.steps.map((step) => [step.id, step.status])).toEqual([
      ["still", "completed"],
      ["clip", "completed"],
      ["final", "completed"],
    ]);

    const [still, clip, final] = receipt.steps;
    // The step's job ran with the step's contract.
    expect(h.runtime.store.getJob(clip.jobId!)?.request.outcome).toEqual({
      requirements: { format: "video/mp4", durationSeconds: { min: 1.5, max: 2.5 }, audio: "absent" },
      attempts: { max: 2 },
      maxSpendUsd: "0.05",
    });
    for (const step of [still, clip]) {
      expect(step.receipt?.status).toBe("completed");
      expect(step.receipt?.outcome).toMatchObject({ verdicts: ALL_PASSED, stopReason: "outcome_met", submissions: 1, semantic: { status: "not_performed" } });
      expect(step.receipt?.outcome?.attempts).toHaveLength(1);
    }
    expect(clip.receipt?.outcome?.verdicts.compliance.checks.find((check) => check.name === "duration")).toMatchObject({ status: "passed" });
    expect(final.receipt?.status).toBe("completed");
    expect(final.receipt?.outcome).toBeUndefined();
    expect(existsSync(join(h.cwd, "out", "final.mp4"))).toBe(true);
  }, 90_000);

  it("fails a run whose clip misses its duration requirement: the clip fails, the transcode does not run, the receipt carries the outcome section", async () => {
    const result = await h.run(h.file("fail.yaml", workflow({ min: 4, max: 6 })));
    if (result.success) throw new Error(`expected the run to fail; it is ${result.run.status}`);
    expect(result.failure.code).toBe("WORKFLOW_STEP_FAILED");
    const runId = (result.failure.data as { runId: string }).runId;
    const run = h.record(runId);
    expect(run.status).toBe("failed");
    expect(run.error).toMatchObject({ code: "WORKFLOW_STEP_FAILED", stepId: "clip", data: { stepError: { code: OUTCOME_UNMET } } });

    const receipt = run.receipt as unknown as WorkflowReceipt;
    const validate = workflowReceiptValidator();
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.status).toBe("failed");
    expect(receipt.steps.map((step) => [step.id, step.status])).toEqual([
      ["still", "completed"],
      ["clip", "failed"],
      ["final", "not_run"],
    ]);

    const clip = receipt.steps[1];
    const job = h.runtime.store.getJob(clip.jobId!);
    expect(job?.state).toBe("failed");
    expect(job?.error?.code).toBe(OUTCOME_UNMET);
    // The contract's attempts.max governs, not the step's retry.maxAttempts.
    expect(job?.attempts).toBe(2);
    expect(clip.error).toMatchObject({ code: OUTCOME_UNMET, stepId: "clip" });

    expect(clip.receipt?.status).toBe("partial");
    const outcome = clip.receipt?.outcome;
    expect(outcome).toMatchObject({
      verdicts: { execution: PASSED, integrity: PASSED, technical: PASSED, compliance: { status: "failed" } },
      semantic: { status: "not_performed" },
      stopReason: "attempts_exhausted",
      submissions: 2,
    });
    const duration = outcome?.verdicts.compliance.checks.find((check) => check.name === "duration");
    expect(duration?.status).toBe("failed");
    expect(duration?.expected).toContain("4 to 6 s");
    expect(Number.parseFloat(duration?.actual ?? "")).toBeCloseTo(2, 1);
    expect(outcome?.attempts.map((attempt) => [attempt.attempt, attempt.verdicts.compliance.status])).toEqual([
      [1, "failed"],
      [2, "failed"],
    ]);

    // Nothing ran on the artifact that missed its contract.
    expect(receipt.steps[2].jobId).toBeUndefined();
    expect(existsSync(join(h.cwd, "out", "final.mp4"))).toBe(false);
    expect(receipt.budget).toMatchObject({ reserved: "0.00" });
  }, 90_000);
});

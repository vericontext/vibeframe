/**
 * A workflow step whose submit outcome is unknown, on the fake provider
 * network through the runtime: the simulated Grok takes the request and
 * then times out, so the provider may have it and may bill it. The step is
 * `unknown`, the run ends failed once nothing else runs, and inspection
 * says so. Neither the step's retry policy, nor a resume, nor a resume
 * after a runtime restart submits it again: one submit in all.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openWorkflowHarness, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();

const WORKFLOW = `
version: 1
name: ambiguous submit
steps:
  - id: clip
    operation: video.generate
    retry: { maxAttempts: 3 }
    params:
      provider: grok
      prompt: a paper boat drifts
      duration: 5
  - id: card
    operation: image.generate
    needs: [clip]
    params:
      provider: mock
      prompt: the end
      output: card.png
      width: 32
      height: 18
`;

let h: WorkflowHarness;

beforeEach(async () => {
  h = await openWorkflowHarness({ simulate: { submit: "timeout-after-accept" } });
});

afterEach(async () => {
  await h.close();
});

/** A few more rounds of the engine and the orchestrator, so anything that would resubmit has had its chance. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await h.runtime.engine.tick();
    await h.runtime.engine.idle();
    await h.runtime.orchestrator.advance();
  }
}

async function expectUnknownFailure(file: string, options: { resume?: boolean; runId?: string } = {}): Promise<string> {
  const result = await h.run(file, options);
  expect(result.success).toBe(false);
  if (result.success) throw new Error("the run should fail");
  expect(result.failure.code).toBe("WORKFLOW_STEP_FAILED");
  expect(result.failure.data).toMatchObject({ step: "clip", stepStatus: "unknown", status: "failed" });
  return result.failure.data!.runId as string;
}

describe("a step left in unknown_external_state", () => {
  it("is reported as unknown and never submitted again, by its retry policy, a resume, or a resume after a restart", async () => {
    const runId = await expectUnknownFailure(h.file("ambiguous.yaml", WORKFLOW));
    await settle();

    const inspected = await h.inspect(runId);
    expect(inspected.run.status).toBe("failed");
    const [clip, card] = inspected.steps;
    expect(clip).toMatchObject({ status: "unknown", jobState: "unknown_external_state", attempts: 1, error: { code: "EXTERNAL_STATE_UNKNOWN" } });
    expect(card.status).toBe("not_run");
    expect(card.jobId).toBeUndefined();
    const receipt = inspected.run.receipt as unknown as WorkflowReceipt;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    // Its hold stays: the provider may bill it, so its cost is not known.
    expect(receipt.totals.unknownSteps).toEqual(["clip"]);
    expect(h.sim.counts.grok.submits).toBe(1);

    expect(await expectUnknownFailure("ambiguous.yaml", { resume: true })).toBe(runId);
    await settle();
    expect(h.sim.counts.grok.submits).toBe(1);

    await h.restart();
    expect(await expectUnknownFailure("ambiguous.yaml", { resume: true, runId })).toBe(runId);
    await settle();
    expect(h.sim.counts.grok.submits).toBe(1);
    const job = h.runtime.store.getJob(clip.jobId!);
    expect(job?.state).toBe("unknown_external_state");
    expect(job?.attempts).toBe(1);
    expect(h.record(runId).steps.card.jobId).toBeUndefined();
  });
});

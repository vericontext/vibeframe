/**
 * Approval in a workflow, on the fake provider network through the runtime
 * and the executors behind `vibe workflow approve|reject`.
 *
 * An `approval` step pauses the run: the run and the step wait for
 * approval, the paid step after it has no job and no request is made for
 * it. Approving from the CLI lets the rest run and the run completes;
 * rejecting ends the run rejected without running it; an MCP caller cannot
 * approve. A step the execution policy holds for approval pauses the run
 * the same way, and is sent once approved.
 */

import { afterEach, describe, expect, it } from "vitest";

import { openWorkflowHarness, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import { executeWorkflowApprove, executeWorkflowReject } from "./executors.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();

const GATED = `
version: 1
name: gated
steps:
  - id: still
    operation: image.generate
    params:
      provider: mock
      prompt: a paper boat
      output: still.png
      width: 32
      height: 18
  - id: review
    operation: approval
    needs: [still]
  - id: clip
    operation: video.generate
    needs: [review]
    params:
      provider: grok
      prompt: a paper boat drifts
      duration: 5
`;

const PAID = `
version: 1
name: paid
steps:
  - id: clip
    operation: video.generate
    params:
      provider: grok
      prompt: a paper boat drifts
      duration: 5
`;

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Run a workflow until it waits for approval, and return its run id. */
async function paused(harness: WorkflowHarness, file: string, waiting: string): Promise<string> {
  const result = await harness.run(file);
  if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  expect(result.run.status).toBe("waiting_approval");
  expect(result.note).toContain(`vibe workflow approve ${result.run.id}`);
  const inspected = await harness.inspect(result.run.id);
  expect(inspected.run.status).toBe("waiting_approval");
  expect(inspected.steps.find((step) => step.id === waiting)?.status).toBe("waiting_approval");
  // A few more rounds change nothing: the run waits.
  for (let i = 0; i < 3; i += 1) {
    await harness.runtime.engine.tick();
    await harness.runtime.engine.idle();
    await harness.runtime.orchestrator.advance();
  }
  expect(harness.record(result.run.id).status).toBe("waiting_approval");
  return result.run.id;
}

describe("an approval step", () => {
  it("pauses the run with nothing sent downstream until the user approves from the CLI, then completes", async () => {
    h = await openWorkflowHarness();
    const runId = await paused(h, h.file("gated.yaml", GATED), "review");
    const inspected = await h.inspect(runId);
    expect(inspected.steps.map((step) => [step.id, step.status])).toEqual([
      ["still", "completed"],
      ["review", "waiting_approval"],
      ["clip", "pending"],
    ]);
    expect(inspected.steps[2].jobId).toBeUndefined();
    expect(h.runtime.store.listJobs().map((job) => job.workflow?.stepId)).toEqual(["still"]);
    expect(h.sim.counts.grok.submits).toBe(0);

    // No caller but the CLI approves.
    const byAgent = await executeWorkflowApprove({ stateDir: h.stateDir, runId, via: "mcp" });
    expect(byAgent.success).toBe(false);
    if (!byAgent.success) expect(byAgent.failure.code).toBe("APPROVAL_NOT_ALLOWED");
    expect(h.record(runId).status).toBe("waiting_approval");

    const approved = await executeWorkflowApprove({ stateDir: h.stateDir, runId, via: "cli" });
    if (!approved.success) throw new Error(`${approved.failure.code}: ${approved.failure.error}`);
    expect(approved.steps).toEqual(["review"]);
    const done = await h.untilStatus(runId, ["completed", "failed"]);
    expect(done.status).toBe("completed");
    expect(done.steps.review.approval).toMatchObject({ decision: "approved", via: "cli" });
    expect(h.sim.counts.grok.submits).toBe(1);
    expect(validate(done.receipt), JSON.stringify(validate.errors)).toBe(true);

    // Nothing waits any more.
    const late = await executeWorkflowApprove({ stateDir: h.stateDir, runId, via: "cli" });
    expect(late.success ? "approved" : late.failure.code).toBe("WORKFLOW_NOT_WAITING_APPROVAL");
  });

  it("ends the run rejected when rejected, without running the steps after it", async () => {
    h = await openWorkflowHarness();
    const runId = await paused(h, h.file("gated.yaml", GATED), "review");

    const rejected = await executeWorkflowReject({ stateDir: h.stateDir, runId, via: "cli", reason: "wrong boat" });
    if (!rejected.success) throw new Error(`${rejected.failure.code}: ${rejected.failure.error}`);
    const ended = await h.untilStatus(runId, ["rejected"]);
    expect(ended.steps.review).toMatchObject({ status: "rejected", approval: { decision: "rejected", via: "cli", reason: "wrong boat" } });
    expect(ended.steps.clip.status).toBe("not_run");
    expect(ended.steps.clip.jobId).toBeUndefined();
    expect(ended.error).toMatchObject({ code: "WORKFLOW_REJECTED", stepId: "review" });
    expect(h.sim.counts.grok.submits).toBe(0);
    const receipt = ended.receipt as unknown as WorkflowReceipt;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.status).toBe("rejected");

    // A rejected run is not resumed.
    const resumed = await h.run("gated.yaml", { resume: true, runId });
    expect(resumed.success ? "resumed" : resumed.failure.code).toBe("WORKFLOW_NOT_RESUMABLE");
    expect(h.sim.counts.grok.submits).toBe(0);
  });
});

describe("a step the policy holds for approval", () => {
  it("pauses the run the same way, and is sent once the user approves the workflow", async () => {
    // Any priced Grok request is over a threshold of one cent.
    h = await openWorkflowHarness({ policy: { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" } });
    const runId = await paused(h, h.file("paid.yaml", PAID), "clip");
    const [clip] = (await h.inspect(runId)).steps;
    expect(clip.jobState).toBe("waiting_approval");
    expect(h.sim.counts.grok.submits).toBe(0);

    const byAgent = await executeWorkflowApprove({ stateDir: h.stateDir, runId, via: "mcp", step: "clip" });
    expect(byAgent.success ? "approved" : byAgent.failure.code).toBe("APPROVAL_NOT_ALLOWED");
    expect(h.runtime.store.getJob(clip.jobId!)?.state).toBe("waiting_approval");

    const approved = await executeWorkflowApprove({ stateDir: h.stateDir, runId, via: "cli", step: "clip" });
    if (!approved.success) throw new Error(`${approved.failure.code}: ${approved.failure.error}`);
    const done = await h.untilStatus(runId, ["completed", "failed"]);
    expect(done.status).toBe("completed");
    expect(h.runtime.store.getJob(clip.jobId!)?.policy?.approvedBy?.via).toBe("cli");
    expect(h.sim.counts.grok.submits).toBe(1);
  });
});

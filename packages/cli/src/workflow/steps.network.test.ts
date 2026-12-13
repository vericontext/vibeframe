/**
 * Conditions, substitution and per-step retry, on the fake provider
 * network through the runtime.
 *
 * A step whose condition is false is skipped with no job and no cost, a
 * step that reads a skipped step is skipped too, and a step only whose
 * condition reads it is not. Workflow inputs and earlier steps' outputs
 * are substituted into the job requests the steps submit. A step with a
 * retry policy is retried after a retryable provider failure (a failed
 * generation, a 429) up to its declared attempts, and never beyond the
 * policy's maximum attempts; a non-retryable failure (a 400) is not
 * retried.
 */

import { afterEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { SimulateAsyncVideoOptions } from "../testing/fake-provider-network.js";
import { openWorkflowHarness, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

function jobOf(harness: WorkflowHarness, runId: string, stepId: string) {
  const jobId = harness.record(runId).steps[stepId].jobId;
  return jobId ? harness.runtime.store.getJob(jobId) : undefined;
}

const BRANCHES = `
version: 1
name: branches
inputs:
  subject:
    type: string
    default: a paper boat
  extra:
    type: boolean
    default: false
steps:
  - id: still
    operation: image.generate
    params:
      provider: mock
      prompt: \${{ inputs.subject }} at dawn
      output: still.png
      width: 32
      height: 18
  - id: clip
    operation: video.generate
    params:
      provider: grok
      prompt: \${{ inputs.subject }} drifts
      duration: 5
  - id: extra
    operation: image.generate
    when: { ref: inputs.extra, equals: true }
    params:
      provider: mock
      prompt: an extra still
      output: extra.png
  - id: after_extra
    operation: image.generate
    needs: [extra]
    params:
      provider: mock
      prompt: after the extra still
      output: after.png
  - id: fallback
    operation: image.generate
    when: { ref: steps.extra.status, equals: skipped }
    params:
      provider: mock
      prompt: instead of the extra still
      output: fallback.png
      width: 32
      height: 18
`;

describe("conditions and substitution", () => {
  it("skips a step whose condition is false (and what reads it) with no job, and substitutes inputs into requests", async () => {
    h = await openWorkflowHarness();
    const result = await h.run(h.file("branches.yaml", BRANCHES), { inputs: { subject: "a red kite" } });
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const runId = result.run.id;
    expect(Object.fromEntries(Object.entries(result.run.steps).map(([id, state]) => [id, state.status]))).toEqual({
      still: "completed",
      clip: "completed",
      extra: "skipped",
      after_extra: "skipped",
      fallback: "completed",
    });
    expect(jobOf(h, runId, "extra")).toBeUndefined();
    expect(jobOf(h, runId, "after_extra")).toBeUndefined();
    expect(h.runtime.store.listJobs()).toHaveLength(3);
    expect(jobOf(h, runId, "still")?.request.params.prompt).toBe("a red kite at dawn");
    expect(jobOf(h, runId, "clip")?.request.params.prompt).toBe("a red kite drifts");
    expect(h.sim.counts.grok.submits).toBe(1);
    const receipt = result.receipt!;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.inputs).toEqual({ subject: "a red kite", extra: false });
    const skipped = receipt.steps.find((step) => step.id === "extra")!;
    expect(skipped).toMatchObject({ status: "skipped", artifacts: [], cost: { status: "confirmed", usd: "0.00", basis: "none" } });
    expect(skipped.jobId).toBeUndefined();
  });

  it.skipIf(!ffmpegToolsAvailable())("passes a step's output path to the step that reads it", async () => {
    h = await openWorkflowHarness();
    const result = await h.run(
      h.file(
        "chain.yaml",
        `
version: 1
name: chain
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: a paper boat, output: still.png, width: 64, height: 36 }
  - id: clip
    operation: video.generate
    params: { provider: mock, prompt: a paper boat drifts, image: "\${{ steps.still.output }}", output: clip.mp4 }
`,
      ),
    );
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const still = jobOf(h, result.run.id, "still")!;
    expect(jobOf(h, result.run.id, "clip")?.request.params.image).toBe(still.artifacts[0].path);
    expect(result.receipt?.steps[1].receipt?.inputs[0].hash.value).toBe(still.artifacts[0].hash.value);
  });
});

function retried(maxAttempts: number): string {
  return `
version: 1
name: retried
steps:
  - id: clip
    operation: video.generate
    retry: { maxAttempts: ${maxAttempts} }
    params:
      provider: grok
      prompt: a paper boat drifts
      duration: 5
`;
}

async function runRetried(simulate: SimulateAsyncVideoOptions, maxAttempts: number, policy?: Record<string, unknown>) {
  h = await openWorkflowHarness({ simulate, ...(policy ? { policy } : {}) });
  const result = await h.run(h.file("retried.yaml", retried(maxAttempts)));
  const runId = result.success ? result.run.id : (result.failure.data!.runId as string);
  return { result, run: h.record(runId), job: jobOf(h, runId, "clip")! };
}

describe("per-step retry", () => {
  it("retries a failed generation up to the declared attempts, then fails", async () => {
    const { result, run, job } = await runRetried({ failFirst: { grok: 5 } }, 3);
    expect(result.success).toBe(false);
    expect(run.status).toBe("failed");
    expect(run.steps.clip.error).toMatchObject({ code: "PROVIDER_JOB_FAILED", kind: "provider" });
    expect(job.attempts).toBe(3);
    expect(h!.sim.counts.grok.submits).toBe(3);
  });

  it("retries a rate-limited submit up to the declared attempts", async () => {
    const { run, job } = await runRetried({ submit: "rate-limited" }, 3);
    expect(run.status).toBe("failed");
    expect(run.steps.clip.error?.kind).toBe("rate-limit");
    expect(job.attempts).toBe(3);
    expect(h!.sim.counts.grok.submits).toBe(3);
  });

  it("completes when a retry succeeds", async () => {
    const { result, job } = await runRetried({ failFirst: { grok: 1 } }, 2);
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.run.status).toBe("completed");
    expect(job.attempts).toBe(2);
    expect(h!.sim.counts.grok.submits).toBe(2);
  });

  it("does not retry a non-retryable refusal", async () => {
    const { run, job } = await runRetried({ submit: "invalid-request" }, 3);
    expect(run.status).toBe("failed");
    expect(run.steps.clip.error?.kind).toBe("invalid-request");
    expect(job.attempts).toBe(1);
    expect(h!.sim.counts.grok.submits).toBe(1);
  });

  it("never goes past the policy's maximum attempts", async () => {
    const { run, job } = await runRetried({ failFirst: { grok: 5 } }, 3, { maxAttempts: 2 });
    expect(run.status).toBe("failed");
    expect(job.attempts).toBe(2);
    expect(h!.sim.counts.grok.submits).toBe(2);
    expect(run.steps.clip.error?.data).toMatchObject({ retryRefused: { code: "POLICY_DENIED" } });
    const receipt = run.receipt as unknown as WorkflowReceipt;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
  });
});

/**
 * A workflow's budget, on the fake provider network through the runtime:
 * catalog-priced Grok steps reserve their estimates under the run's budget
 * in the job store ledger (the M3 money type, no floats).
 *
 * Sequentially, the steps that fit complete and the step that would cross
 * the budget is never sent (nor anything after it): the run ends
 * budget_stopped with WORKFLOW_BUDGET_EXCEEDED naming the step and the
 * budget, amounts as decimal strings, the receipt records it, and no
 * reservation stays open. Two parallel steps that each fit but not
 * together cannot both start: one is sent, the other refused.
 */

import { afterEach, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import { readStore } from "../runtime/executors.js";
import { formatUsd, parseUsd, type Usd } from "../policy/money.js";
import { openWorkflowHarness, until, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();
const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The catalog estimate of one Grok step, in micro-dollars: what each step reserves. */
async function grokEstimate(harness: WorkflowHarness): Promise<Usd> {
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd: harness.cwd, via: "cli", stateDir: harness.stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  return parseUsd(estimated.estimate.estimate.usd);
}

function grokStep(id: string, needs: string[] = []): string {
  return `
  - id: ${id}
    operation: video.generate
${needs.length > 0 ? `    needs: [${needs.join(", ")}]\n` : ""}    params:
      provider: grok
      prompt: ${GROK.prompt}, ${id}
      duration: ${GROK.duration}`;
}

function workflow(budget: string, parallelism: number, steps: string): string {
  return `
version: 1
name: budgeted
budget:
  usd: "${budget}"
parallelism: ${parallelism}
steps:${steps}
`;
}

/** The run's budget as the store's ledger holds it, read-only as `vibe budget show` reads it. */
function ledger(harness: WorkflowHarness, runId: string, budget: string) {
  return readStore(harness.stateDir, (store) => store.groupBudget(runId, budget));
}

describe("a workflow budget", () => {
  it("stops before the step that would cross it, sends nothing for it or after it, and closes every reservation", async () => {
    h = await openWorkflowHarness({ simulate: { reportUsage: false } });
    const per = await grokEstimate(h);
    const budget = formatUsd(per * 2n + per / 2n);
    const file = h.file(
      "budget.yaml",
      workflow(
        budget,
        2,
        `${grokStep("a")}${grokStep("b", ["a"])}${grokStep("c", ["b"])}
  - id: card
    operation: image.generate
    needs: [c]
    params:
      provider: mock
      prompt: the end
      output: card.png`,
      ),
    );

    const result = await h.run(file);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.failure.code).toBe("WORKFLOW_BUDGET_EXCEEDED");
    expect(result.failure.exitCode).not.toBe(0);
    expect(result.failure.data).toMatchObject({
      step: "c",
      status: "budget_stopped",
      scope: "workflow",
      budgetUsd: budget,
      limitUsd: budget,
      estimateUsd: formatUsd(per),
      remainingUsd: formatUsd(per / 2n),
    });
    expect(result.failure.error).toContain('Step "c"');
    expect(h.sim.counts.grok.submits).toBe(2);

    const runId = result.failure.data!.runId as string;
    const inspected = await h.inspect(runId);
    expect(inspected.run.status).toBe("budget_stopped");
    expect(inspected.steps.map((step) => [step.id, step.status])).toEqual([
      ["a", "completed"],
      ["b", "completed"],
      ["c", "not_run"],
      ["card", "not_run"],
    ]);
    expect(inspected.steps[2].jobId).toBeUndefined();
    expect(inspected.steps[2].error?.code).toBe("WORKFLOW_BUDGET_EXCEEDED");
    expect(h.runtime.store.listJobs().map((job) => job.workflow?.stepId).sort()).toEqual(["a", "b"]);

    const receipt = inspected.run.receipt as unknown as WorkflowReceipt;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.status).toBe("budget_stopped");
    expect(receipt.error).toMatchObject({ code: "WORKFLOW_BUDGET_EXCEEDED", stepId: "c" });
    expect(receipt.totals).toEqual({ estimatedUsd: formatUsd(per * 2n), confirmedUsd: "0.00", committedUsd: formatUsd(per * 2n), unknownSteps: [] });
    const closed = { limit: budget, reserved: "0.00", settled: formatUsd(per * 2n), remaining: formatUsd(per / 2n) };
    expect(receipt.budget).toEqual(closed);
    expect(ledger(h, runId, budget)).toEqual(closed);
  });

  it("lets only one of two parallel steps start when each fits alone but not both", async () => {
    h = await openWorkflowHarness({ simulate: { held: true, reportUsage: false } });
    const per = await grokEstimate(h);
    const budget = formatUsd(per + per / 2n);
    const file = h.file("parallel.yaml", workflow(budget, 2, `${grokStep("left")}${grokStep("right")}`));

    const started = await h.run(file, { wait: false });
    if (!started.success) throw new Error(`${started.failure.code}: ${started.failure.error}`);
    const runId = started.run.id;
    // One step holds its reservation at the provider; the other was refused before any request.
    // The refusal can be recorded before the held step's request is sent (it reserves at submit,
    // and sends once dispatched), so wait for both: the refusal, and the held step's job at the provider.
    const stopping = await until(() => {
      const run = h!.record(runId);
      if (run.error?.code !== "WORKFLOW_BUDGET_EXCEEDED") return undefined;
      const held = Object.values(run.steps).some((step) => step.jobId !== undefined && h!.runtime.store.getJob(step.jobId)?.state === "waiting_external");
      return held ? run : undefined;
    }, "the budget to refuse one step while the other waits at the provider");
    expect(stopping.status).toBe("running");
    expect(h.sim.counts.grok.submits).toBe(1);
    expect(ledger(h, runId, budget)).toEqual({ limit: budget, reserved: formatUsd(per), settled: "0.00", remaining: formatUsd(per / 2n) });

    h.sim.release();
    const ended = await h.untilStatus(runId, ["budget_stopped"]);
    const statuses = Object.values(ended.steps).map((step) => step.status).sort();
    expect(statuses).toEqual(["completed", "not_run"]);
    const refused = ended.error!.stepId!;
    expect(ended.steps[refused]).toMatchObject({ status: "not_run", error: { code: "WORKFLOW_BUDGET_EXCEEDED" } });
    expect(ended.steps[refused].jobId).toBeUndefined();
    expect(ended.error?.data).toMatchObject({ scope: "workflow", estimateUsd: formatUsd(per), remainingUsd: formatUsd(per / 2n), limitUsd: budget });
    expect(h.sim.counts.grok.submits).toBe(1);

    const receipt = ended.receipt as unknown as WorkflowReceipt;
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(receipt.budget).toEqual({ limit: budget, reserved: "0.00", settled: formatUsd(per), remaining: formatUsd(per / 2n) });
    expect(ledger(h, runId, budget)).toEqual(receipt.budget);
  });
});

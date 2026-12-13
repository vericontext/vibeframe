/**
 * The workflow receipt: what one workflow run did, built once the run
 * reaches an ending status and stored on its run record.
 *
 * It lists every step in file order with its status, the durable job it
 * became, that job's execution receipt (the M1 receipt), the artifacts it
 * wrote with their sha256, and its cost; the totals of those costs; and
 * where the run's own budget stands in the job store ledger. Amounts are
 * decimal strings of USD read from each receipt's accounting (or, for a
 * job with no receipt, from its reservation), never floats. It carries no
 * key and nothing derived from one.
 *
 * A step with an outcome contract carries its job's receipt with the
 * outcome section (execution/outcome.ts): the contract, the four verdicts,
 * the evidence of every attempt and the stop reason. That receipt may be
 * `partial` (the artifact is whole but misses a requirement); the step is
 * then `failed`, and the run does not end `completed`.
 *
 * A step is reported by its last job. When a resume ran a step again as a
 * new job (its request or input files changed), the job it replaced is
 * listed in the run record's `supersededJobIds`, not here, and its cost is
 * not in `totals`; `budget.settled` covers every job of the run, so the
 * whole run's spend is there.
 *
 * The JSON Schema of this receipt is
 * `packages/cli/schemas/workflow/receipt.schema.json`; bump
 * WORKFLOW_RECEIPT_VERSION and the schema together.
 */

import type { CostBasis, Receipt } from "../execution/contract.js";
import type { Job, JobStore } from "../jobs/store.js";
import type { WorkflowRunError, WorkflowRunRecord, WorkflowRunStatus, WorkflowStepStatus } from "../jobs/workflow-runs.js";
import type { BudgetSnapshot, CostStatus } from "../policy/accounting.js";
import { ZERO, add, formatUsd, fromEstimatorUsd, parseUsd, type Usd } from "../policy/money.js";
import type { NormalizedWorkflow } from "./types.js";

export const WORKFLOW_RECEIPT_VERSION = "1";

/** The statuses a run ends in; a receipt is built for each of them. */
export type WorkflowEndStatus = Exclude<WorkflowRunStatus, "running" | "waiting_approval">;

export interface WorkflowStepCost {
  status: CostStatus;
  /** Decimal-string USD; absent when the status is `unknown`. */
  usd?: string;
  basis: CostBasis;
}

export interface WorkflowReceiptArtifact {
  /** Where the step delivered the file. */
  path: string;
  mimeType: string;
  bytes: number;
  sha256: string;
}

export interface WorkflowStepReceipt {
  id: string;
  operation: string;
  status: WorkflowStepStatus;
  jobId?: string;
  executionId?: string;
  /** The execution receipt of the step's job, when the job produced one; under an outcome contract it has the outcome section. */
  receipt?: Receipt;
  artifacts: WorkflowReceiptArtifact[];
  cost: WorkflowStepCost;
  error?: WorkflowRunError;
}

export interface WorkflowReceipt {
  schemaVersion: typeof WORKFLOW_RECEIPT_VERSION;
  workflow: { name: string; version: string; definitionHash: string };
  runId: string;
  status: WorkflowEndStatus;
  inputs: Record<string, unknown>;
  timing: { startedAt: string; finishedAt: string; durationMs: number };
  error?: WorkflowRunError;
  steps: WorkflowStepReceipt[];
  /** The sums over `steps`, so over each step's last job only; spend on jobs a resume replaced is in `budget.settled`. */
  totals: {
    /** What the steps that became jobs were expected to cost before they ran. */
    estimatedUsd: string;
    /** Spend settled at a reported or metered charge (or nothing billed). */
    confirmedUsd: string;
    /** Spend settled at the estimate, because no charge was reported. */
    committedUsd: string;
    /** Steps whose cost is not known: unpriced, or held while the provider's outcome is unknown. */
    unknownSteps: string[];
  };
  /** The run's own budget in the job store ledger (limit null: the workflow sets none), over every job of the run, replaced ones included. */
  budget: BudgetSnapshot;
}

const NOTHING: WorkflowStepCost = { status: "confirmed", usd: "0.00", basis: "none" };

function chargeOf(job: Job): string | undefined {
  const cost = job.cost;
  if (!cost || (cost.basis !== "reported" && cost.basis !== "metered")) return undefined;
  return formatUsd(fromEstimatorUsd(cost.usd));
}

/** Where a step job's cost ended: its receipt's accounting, else its reservation, else what the provider reported. */
export function stepCost(job: Job): WorkflowStepCost {
  const accounted = job.receipt?.accounting?.cost;
  if (accounted) return { ...accounted };
  const held = job.reservation;
  if (held && (held.state === "confirmed" || held.state === "committed")) {
    return { status: held.state, usd: held.usd, basis: held.state === "committed" ? "estimate" : (job.cost?.basis ?? "reported") };
  }
  if (held?.state === "reserved") return { status: "reserved", usd: held.usd, basis: "estimate" };
  const charged = chargeOf(job);
  if (charged !== undefined) return { status: "confirmed", usd: charged, basis: job.cost!.basis };
  if (job.state === "unknown_external_state") return { status: "unknown", basis: "none" };
  return { ...NOTHING };
}

function stepArtifacts(job: Job): WorkflowReceiptArtifact[] {
  return job.artifacts.map((artifact) => ({ path: artifact.path, mimeType: artifact.mimeType, bytes: artifact.bytes, sha256: artifact.hash.value }));
}

/**
 * Build the receipt of a run that has ended, from its record and the jobs
 * its steps became, read from `store`.
 */
export function buildWorkflowReceipt(
  run: WorkflowRunRecord,
  status: WorkflowEndStatus,
  store: Pick<JobStore, "getJob" | "groupBudget">,
  finishedAt: Date,
): WorkflowReceipt {
  const workflow = run.definition as unknown as NormalizedWorkflow;
  let estimated: Usd = ZERO;
  let confirmed: Usd = ZERO;
  let committed: Usd = ZERO;
  const unknownSteps: string[] = [];
  const steps: WorkflowStepReceipt[] = workflow.steps.map((step) => {
    const state = run.steps[step.id] ?? { status: "not_run" as const };
    const job = state.jobId ? store.getJob(state.jobId) : undefined;
    const entry: WorkflowStepReceipt = {
      id: step.id,
      operation: step.operation,
      status: state.status,
      artifacts: [],
      cost: { ...NOTHING },
    };
    if (state.jobId) entry.jobId = state.jobId;
    if (job) {
      if (job.receipt) {
        entry.receipt = job.receipt;
        entry.executionId = job.receipt.executionId;
      }
      entry.artifacts = stepArtifacts(job);
      entry.cost = stepCost(job);
      if (job.estimate?.status === "estimated" && job.estimate.usd !== undefined) estimated = add(estimated, parseUsd(job.estimate.usd));
    }
    if (state.error) entry.error = state.error;
    const { status: costStatus, usd } = entry.cost;
    if (costStatus === "unknown" || costStatus === "reserved") unknownSteps.push(step.id);
    else if (costStatus === "confirmed" && usd !== undefined) confirmed = add(confirmed, parseUsd(usd));
    else if (costStatus === "committed" && usd !== undefined) committed = add(committed, parseUsd(usd));
    return entry;
  });
  const startedAt = new Date(run.createdAt);
  return {
    schemaVersion: WORKFLOW_RECEIPT_VERSION,
    workflow: { name: run.name, version: run.version, definitionHash: run.definitionHash },
    runId: run.id,
    status,
    inputs: run.inputs,
    timing: {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    },
    ...(run.error ? { error: run.error } : {}),
    steps,
    totals: { estimatedUsd: formatUsd(estimated), confirmedUsd: formatUsd(confirmed), committedUsd: formatUsd(committed), unknownSteps },
    budget: store.groupBudget(run.id, run.budgetUsd),
  };
}

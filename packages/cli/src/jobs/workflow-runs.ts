/**
 * The stored record of one workflow run, kept in the job journal next to
 * the jobs its steps became (see `store.ts`, the `workflow` op). The record
 * is plain JSON: the definition and inputs as the run was started, the
 * state of each step, and the receipt once the run ends. Each write puts
 * the whole record, so the last put is the run as it stands.
 *
 * Amounts are decimal strings of USD (see `policy/money.ts`), never floats.
 */

import { randomBytes } from "node:crypto";

import type { JobVia } from "./store.js";

export const WORKFLOW_RUN_STATUSES = ["running", "waiting_approval", "completed", "failed", "budget_stopped", "rejected"] as const;

export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];

export const WORKFLOW_STEP_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
  "waiting_approval",
  "not_run",
  "unknown",
  "rejected",
] as const;

export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

/** A structured error as the run records it. */
export interface WorkflowRunError {
  code: string;
  message: string;
  /** The step the error belongs to, when it belongs to one. */
  stepId?: string;
  kind?: string;
  data?: Record<string, unknown>;
}

/** Who approved or rejected an approval step, and when (ISO 8601). */
export interface WorkflowStepApproval {
  decision: "approved" | "rejected";
  via: JobVia;
  at: string;
  reason?: string;
}

export interface WorkflowStepState {
  status: WorkflowStepStatus;
  /** The durable job the step became; absent for a step with no job (approval, skipped, not run). */
  jobId?: string;
  /** The hash of the job request the step submitted, to tell on resume whether the request changed. */
  requestHash?: string;
  /**
   * sha256 hex of each file the step's job reads, by parameter, taken when
   * the job was submitted. The request names an input file only by its
   * path, so this is how a resume tells that a file changed in place.
   */
  inputHashes?: Record<string, string>;
  error?: WorkflowRunError;
  approval?: WorkflowStepApproval;
  /**
   * Earlier jobs of this step that a resume replaced with a new job, oldest
   * first: the step's request (or what it reads) changed, so the new job
   * gets its own idempotency key.
   */
  supersededJobIds?: string[];
}

export interface WorkflowRunRecord {
  /** `wf_<base36 time>_<hex>`. */
  id: string;
  name: string;
  /** The workflow format version the definition declared. */
  version: string;
  status: WorkflowRunStatus;
  /** The validated definition as plain JSON. */
  definition: Record<string, unknown>;
  /** The resolved workflow inputs as plain JSON. */
  inputs: Record<string, unknown>;
  /** sha256 hex of the canonical definition. */
  definitionHash: string;
  /** The file the definition was read from, when it came from one. */
  sourcePath: string | null;
  /** Relative paths in the definition and inputs resolve against this directory. */
  cwd: string;
  via: JobVia;
  /** Decimal-string USD the run may spend, or null for no workflow budget. */
  budgetUsd: string | null;
  /** How many steps may run at once. */
  parallelism: number;
  /** Per-step state, by step id. */
  steps: Record<string, WorkflowStepState>;
  error?: WorkflowRunError;
  /** The workflow receipt, once the run has ended. */
  receipt?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** When the run reached an ending status. */
  finishedAt?: string;
}

export function newWorkflowRunId(now: Date = new Date()): string {
  return `wf_${now.getTime().toString(36)}_${randomBytes(4).toString("hex")}`;
}

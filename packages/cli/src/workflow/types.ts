/**
 * The workflow definition format: a versioned YAML file of typed inputs and
 * steps that name execution-contract operations.
 *
 * A step is `{ id, operation, params?, needs?, when?, retry?, outcome? }`.
 * `operation` is a contract operation id (`vibe capability list`) or the
 * literal `approval`, a pause gate that runs no job and takes no params.
 * `outcome` is the execution contract's outcome member (execution/outcome.ts),
 * checked against the step's operation and handed to the step's job. Params may
 * reference workflow inputs and earlier steps with `${{ ... }}` (see
 * `resolve.ts`); nothing else is substituted, environment variables
 * included. The JSON Schema of this format is
 * `packages/cli/schemas/workflow/workflow.schema.json`; bump
 * WORKFLOW_VERSION and the schema together.
 */

import type { OperationId } from "../execution/contract.js";
import type { OutcomeContract } from "../execution/outcome.js";

/** The workflow format version this VibeFrame reads. A file may write it as the number 1 or the string "1". */
export const WORKFLOW_VERSION = "1";

/** The step operation that pauses the workflow until the user approves it. */
export const APPROVAL_OPERATION = "approval";

/** How many steps run at once when the file does not say; the runtime's own concurrency caps it too. */
export const DEFAULT_PARALLELISM = 2;
/** The largest `parallelism` a file may ask for. */
export const MAX_PARALLELISM = 16;
/** The largest `retry.maxAttempts` a step may ask for; the state directory's policy may cap it lower. */
export const MAX_STEP_ATTEMPTS = 10;

/** Step ids and input names: a letter, then letters, digits, `_` or `-`. No dots, so references stay unambiguous. */
export const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const WORKFLOW_INPUT_TYPES = ["string", "number", "integer", "boolean", "image", "video", "audio"] as const;
export type WorkflowInputType = (typeof WORKFLOW_INPUT_TYPES)[number];

/** Input types whose value is a file path, checked by its magic bytes. */
export const FILE_INPUT_TYPES: readonly WorkflowInputType[] = ["image", "video", "audio"];

export function isFileInputType(type: WorkflowInputType): type is "image" | "video" | "audio" {
  return FILE_INPUT_TYPES.includes(type);
}

export interface WorkflowInput {
  type: WorkflowInputType;
  description?: string;
  /** Default: true when the input has no default, false when it has one. */
  required?: boolean;
  default?: unknown;
}

/** A scalar a condition compares against. */
export type ConditionValue = string | number | boolean | null;

/**
 * A step's condition: `ref` is `inputs.<name>`, `steps.<id>.status` or
 * `steps.<id>.result.<key>`, compared with exactly one of `equals`,
 * `notEquals` or `in`. A false condition skips the step.
 */
export interface WorkflowCondition {
  ref: string;
  equals?: ConditionValue;
  notEquals?: ConditionValue;
  in?: ConditionValue[];
}

export interface WorkflowStepRetry {
  /** Attempts in all, the first included. */
  maxAttempts: number;
}

/** A step as written in the file. */
export interface WorkflowStep {
  id: string;
  operation: string;
  description?: string;
  params?: Record<string, unknown>;
  needs?: string[];
  when?: WorkflowCondition;
  retry?: WorkflowStepRetry;
  /**
   * What the step's artifact must be, how many attempts its job may make
   * and what they may cost together. A step with one does not use
   * `retry.maxAttempts`: its job's improvement loop (attempts.max, at most
   * MAX_STEP_ATTEMPTS) decides what is tried again.
   */
  outcome?: OutcomeContract;
}

/** A workflow file as written. */
export interface WorkflowDefinition {
  version: 1 | "1";
  name: string;
  description?: string;
  inputs?: Record<string, WorkflowInput>;
  /** The most the run may spend, as a decimal string of USD. */
  budget?: { usd: string };
  parallelism?: number;
  steps: WorkflowStep[];
}

export type StepOperation = OperationId | typeof APPROVAL_OPERATION;

/** A checked step, with its dependencies worked out. */
export interface NormalizedStep {
  id: string;
  operation: StepOperation;
  description?: string;
  /** As written: references are not resolved yet (see `resolveParams`). */
  params: Record<string, unknown>;
  needs: string[];
  /** Every step this one waits for: its references, its condition and `needs`, in file order. */
  dependsOn: string[];
  when: WorkflowCondition | null;
  retry: WorkflowStepRetry | null;
  /** The step's outcome contract, parsed; absent when it has none (and on runs recorded before outcome contracts). */
  outcome?: OutcomeContract;
}

/** A checked workflow definition. */
export interface NormalizedWorkflow {
  version: typeof WORKFLOW_VERSION;
  name: string;
  description?: string;
  inputs: Record<string, WorkflowInput>;
  /** Decimal-string USD, normalized; null when the file sets no budget. */
  budget: { usd: string } | null;
  parallelism: number;
  /** In file order. */
  steps: NormalizedStep[];
}

/** A checked workflow and the input values it runs with (defaults applied, file inputs as absolute paths). */
export interface ValidatedWorkflow {
  workflow: NormalizedWorkflow;
  inputs: Record<string, unknown>;
}

/** Where a step of a run stands. */
export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "rejected"
  | "unknown_external_state";

/** What a later step can read of a step that has finished: its status, its first output's path and its result data. */
export interface StepState {
  status: WorkflowStepStatus;
  /** Absolute path of the step's first output artifact. */
  output?: string;
  /** The receipt's non-file result data. */
  result?: Record<string, unknown>;
}

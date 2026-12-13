/**
 * The execution plan of a validated workflow: each step's dependencies, and
 * the groups the steps run in. A group is a topological level: every step
 * in it depends only on steps of earlier groups, so the steps of one group
 * may run in parallel (up to the workflow's parallelism). Within a group,
 * steps keep their file order.
 */

import type { NormalizedWorkflow, StepOperation } from "./types.js";

export interface PlannedStep {
  id: string;
  operation: StepOperation;
  /** The steps this one waits for, in file order. */
  dependsOn: string[];
}

export interface WorkflowPlan {
  name: string;
  /** The most steps that run at once. */
  parallelism: number;
  steps: PlannedStep[];
  /** Topological levels of step ids; the steps of one group can run in parallel. */
  groups: string[][];
}

/** Plan a validated (and so acyclic) workflow. Pure: reads and writes nothing. */
export function planWorkflow(workflow: NormalizedWorkflow): WorkflowPlan {
  const level = new Map<string, number>();
  const byId = new Map(workflow.steps.map((step) => [step.id, step]));
  const levelOf = (id: string): number => {
    const known = level.get(id);
    if (known !== undefined) return known;
    const deps = byId.get(id)?.dependsOn ?? [];
    const value = deps.length === 0 ? 0 : Math.max(...deps.map(levelOf)) + 1;
    level.set(id, value);
    return value;
  };
  const groups: string[][] = [];
  for (const step of workflow.steps) {
    const at = levelOf(step.id);
    (groups[at] ??= []).push(step.id);
  }
  return {
    name: workflow.name,
    parallelism: workflow.parallelism,
    steps: workflow.steps.map((step) => ({ id: step.id, operation: step.operation, dependsOn: [...step.dependsOn] })),
    groups,
  };
}

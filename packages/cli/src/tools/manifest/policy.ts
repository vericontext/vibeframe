/**
 * @module manifest/policy
 * @description The execution policy and the shared budget as read-only MCP
 *   tools. Each calls the same executor as `vibe policy show` and
 *   `vibe budget show`, on the state directory the user configured
 *   ($VIBEFRAME_RUNTIME_DIR or the default); like the job tools they take no
 *   state directory. There is deliberately no tool that writes the policy:
 *   only the user sets or loosens it, with `vibe policy set`.
 */

import { z } from "zod";

import { defineTool, type AnyTool, type ToolExecuteResult } from "../define-tool.js";
import { executorFailure, failureFromError, type ExecutorFailure } from "../../commands/output.js";
import { executeBudgetShow, executePolicyShow } from "../../runtime/executors.js";

function failed(result: ExecutorFailure): ToolExecuteResult {
  return { success: false, error: result.failure.error, failure: result.failure };
}

/** Run an executor; an exception (an unreadable store) is a structured failure, not a crash. */
async function settle<T>(label: string, fn: () => T | ExecutorFailure | Promise<T | ExecutorFailure>): Promise<T | ExecutorFailure> {
  try {
    return await fn();
  } catch (error) {
    return executorFailure(failureFromError(error, `${label} failed`, { fallback: "general" }));
  }
}

export const policyShowTool = defineTool({
  name: "policy_show",
  category: "policy",
  cost: "free",
  title: "Show Execution Policy",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Show the execution policy the runtime and operation_execute enforce: allowed operations, providers and models, local-only, how unpriced work is handled (unknownCost), the approval threshold, the most attempts and the longest duration per job, and the shared spend limit (amounts are decimal-string USD). configured is false when no policy is set, and then nothing is restricted. A policy file that cannot be read or is invalid is POLICY_INVALID. Read-only: an agent cannot set or loosen the policy; the user does that with `vibe policy set`.",
  schema: z.object({}),
  async execute() {
    const result = await settle("policy_show", () => executePolicyShow());
    if (!result.success) return failed(result);
    const { stateDir, path, configured, policy, effective } = result;
    return {
      success: true,
      data: { stateDir, path, configured, policy, effective },
      humanLines: [configured ? `policy ${path}: ${JSON.stringify(policy)}` : `no policy in ${stateDir}: nothing is restricted`],
    };
  },
});

export const budgetShowTool = defineTool({
  name: "budget_show",
  category: "budget",
  cost: "free",
  title: "Show Shared Budget",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Show where the shared budget of the runtime state directory stands, as decimal-string USD: limit (the policy's maxSpendUsd, null when none is set), reserved (held by jobs that are not settled), settled (committed or confirmed spend), and remaining (limit minus settled minus reserved, null without a limit). A job reserves its estimate when it is accepted and settles it when it ends. Read from the job journal, so it answers with or without a runtime. Read-only: an agent cannot change the limit.",
  schema: z.object({}),
  async execute() {
    const result = await settle("budget_show", () => executeBudgetShow());
    if (!result.success) return failed(result);
    const { stateDir, budget, runtimeRunning } = result;
    return {
      success: true,
      data: { stateDir, budget, runtimeRunning },
      humanLines: [
        `limit ${budget.limit ?? "none"}, reserved ${budget.reserved}, settled ${budget.settled}, remaining ${budget.remaining ?? "no limit"}`,
      ],
    };
  },
});

export const policyTools: readonly AnyTool[] = [policyShowTool as unknown as AnyTool, budgetShowTool as unknown as AnyTool];

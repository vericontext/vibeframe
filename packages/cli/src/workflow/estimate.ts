/**
 * What a validated workflow is expected to cost, step by step, before it
 * runs.
 *
 * Each operation step is priced by the contract's `estimateOperation` (the
 * model catalog only; exactly zero for local work and the mock provider),
 * with its inputs substituted. A reference to another step's output is
 * replaced by a placeholder path, and one inside a prompt-like text by
 * placeholder text: neither changes what the request is priced at. A step
 * whose priced parameters come from another step's result cannot be priced
 * and is reported as unknown, like a step the catalog has no price for. An
 * approval step costs nothing.
 *
 * The total is a decimal string summed in bigint money; with any unknown
 * step it is a lower bound. Nothing here makes a request, starts a job,
 * resolves a key or writes a file.
 *
 * A step with an outcome contract is priced with it: a first attempt its
 * `maxSpendUsd` cannot cover is refused, as the run would refuse it, and
 * the step reports `maxUsd`, the most its job may spend over every attempt
 * the contract allows (each at this estimate, capped by `maxSpendUsd`).
 * `maxTotalUsd` sums those worst cases with the other steps' estimates; the
 * total and the budget check stay on the first attempts.
 */

import type { StructuredError } from "../commands/output.js";
import type { CapabilityDescriptor } from "../execution/contract.js";
import { getCapability } from "../execution/capabilities.js";
import { estimateOperation } from "../execution/execute.js";
import type { CostEstimate } from "../policy/accounting.js";
import { attemptLimit, type OutcomeContract } from "../execution/outcome.js";
import { ZERO, add, compare, formatUsd, parseUsd, type Usd } from "../policy/money.js";
import { lookupIn, parseTemplate, resolveTemplate, templateReferences } from "./resolve.js";
import { APPROVAL_OPERATION, type NormalizedStep, type StepOperation, type ValidatedWorkflow } from "./types.js";
import type { WorkflowContext } from "./validate.js";

export interface StepEstimate {
  id: string;
  operation: StepOperation;
  provider: string | null;
  model: string | null;
  estimate: CostEstimate;
  /** The refusal the policy would give the step, as `estimateOperation` reports it; null when it would not refuse. */
  refusal: StructuredError | null;
  /**
   * Under an outcome contract: the most the step's job may spend, every
   * allowed attempt at `estimate` capped by the contract's `maxSpendUsd`
   * (decimal-string USD). Absent for a step without a contract, and for an
   * unpriced one whose contract sets no `maxSpendUsd`.
   */
  maxUsd?: string;
}

export interface WorkflowEstimate {
  name: string;
  steps: StepEstimate[];
  /** Decimal-string USD: the sum of the priced steps. A lower bound when `lowerBound` is set. */
  totalUsd: string;
  /** The steps with no price. */
  unknownSteps: string[];
  /** True when some step has no price, so the real total may be higher. */
  lowerBound: boolean;
  /** The workflow's budget and whether the total is over it; null when the file sets none. */
  budget: { usd: string; exceeded: boolean } | null;
  /**
   * Present when a step has an outcome contract: the total with each such
   * step at its `maxUsd` (decimal-string USD), what the run may spend if
   * every allowed attempt runs. A lower bound when `lowerBound` is set.
   */
  maxTotalUsd?: string;
}

/** What a reference to another step stands for while pricing. */
const PLACEHOLDER_TEXT = "placeholder";
const placeholderPath = (step: string, parameter: string) => `workflow-placeholder/${step}-${parameter}`;

const APPROVAL_COST: CostEstimate = { status: "estimated", usd: formatUsd(ZERO), basis: "none", source: "workflow:approval" };

/**
 * A step's params for pricing: inputs substituted, references to other
 * steps replaced by placeholders where they cannot change the price, or the
 * first parameter that keeps the step from being priced.
 */
function pricingParams(step: NormalizedStep, inputs: Record<string, unknown>, descriptor: CapabilityDescriptor): { params: Record<string, unknown> } | { unpriced: string } {
  const params: Record<string, unknown> = {};
  for (const [parameter, raw] of Object.entries(step.params)) {
    const parsed = parseTemplate(raw);
    if (!parsed.ok) return { unpriced: parameter };
    const template = parsed.template;
    const where = { step: step.id, parameter };
    const readsStep = templateReferences(template).some((ref) => ref.kind !== "input");
    const spec = descriptor.parameters.properties[parameter];
    if (readsStep && spec?.file === "input") {
      params[parameter] = placeholderPath(step.id, parameter);
      continue;
    }
    if (readsStep && !(spec?.type === "string" && !spec.enum && !spec.pattern && !spec.file)) return { unpriced: parameter };
    const inputsOnly = lookupIn(inputs, {}, where);
    const resolved = resolveTemplate(template, (ref) => (ref.kind === "input" ? inputsOnly(ref) : { ok: true, value: PLACEHOLDER_TEXT }), where);
    if (!resolved.ok) return { unpriced: parameter };
    if (resolved.value !== undefined) params[parameter] = resolved.value;
  }
  return { params };
}

/** The most a step under `contract` may spend over all its attempts, or undefined when that is not known. */
function maxSpendOf(contract: OutcomeContract, estimate: CostEstimate): string | undefined {
  const cap = contract.maxSpendUsd !== undefined ? parseUsd(contract.maxSpendUsd) : undefined;
  if (estimate.status === "unknown" || estimate.usd === undefined) return cap !== undefined ? formatUsd(cap) : undefined;
  const every: Usd = parseUsd(estimate.usd) * BigInt(attemptLimit(contract));
  return formatUsd(cap !== undefined && compare(cap, every) < 0 ? cap : every);
}

function withMaxSpend(step: StepEstimate, contract: OutcomeContract | undefined): StepEstimate {
  if (contract === undefined) return step;
  const maxUsd = maxSpendOf(contract, step.estimate);
  return maxUsd !== undefined ? { ...step, maxUsd } : step;
}

async function estimateStep(step: NormalizedStep, inputs: Record<string, unknown>, ctx: WorkflowContext): Promise<{ ok: true; step: StepEstimate } | { ok: false; failure: StructuredError }> {
  const base = { id: step.id, operation: step.operation };
  if (step.operation === APPROVAL_OPERATION) return { ok: true, step: { ...base, provider: null, model: null, estimate: APPROVAL_COST, refusal: null } };
  const descriptor = getCapability(step.operation) as CapabilityDescriptor;
  const pricing = pricingParams(step, inputs, descriptor);
  if ("unpriced" in pricing) {
    const literal = (name: string) => (typeof step.params[name] === "string" && !String(step.params[name]).includes("${{") ? (step.params[name] as string) : null);
    return {
      ok: true,
      step: {
        ...base,
        provider: literal("provider"),
        model: literal("model"),
        estimate: { status: "unknown", basis: "none", source: `workflow:${step.id}.${pricing.unpriced} comes from another step` },
        refusal: null,
      },
    };
  }
  const request = { operation: step.operation, params: pricing.params, ...(step.outcome !== undefined ? { outcome: step.outcome } : {}) };
  const result = await estimateOperation(request, { cwd: ctx.cwd, via: ctx.via, ...(ctx.stateDir ? { stateDir: ctx.stateDir } : {}) });
  if (!result.ok) return { ok: false, failure: { ...result.failure, data: { ...(result.failure.data ?? {}), step: step.id } } };
  const { provider, model, estimate, refusal } = result.estimate;
  return { ok: true, step: { ...base, provider, model, estimate, refusal } };
}

/**
 * Estimate a validated workflow. `{ ok: false }` carries the contract's
 * refusal of a step's request (with `data.step` naming it), the refusal the
 * run would get too.
 */
export async function estimateWorkflow(
  validated: ValidatedWorkflow,
  ctx: WorkflowContext,
): Promise<{ ok: true; estimate: WorkflowEstimate } | { ok: false; failure: StructuredError }> {
  const steps: StepEstimate[] = [];
  let total = ZERO;
  const unknownSteps: string[] = [];
  let maxTotal = ZERO;
  let contracts = false;
  for (const step of validated.workflow.steps) {
    const estimated = await estimateStep(step, validated.inputs, ctx);
    if (!estimated.ok) return estimated;
    const priced = withMaxSpend(estimated.step, step.outcome);
    steps.push(priced);
    if (step.outcome !== undefined) contracts = true;
    const usd = priced.estimate.usd;
    if (priced.estimate.status === "unknown" || usd === undefined) unknownSteps.push(step.id);
    else total = add(total, parseUsd(usd));
    const worst = priced.maxUsd ?? (priced.estimate.status === "unknown" ? undefined : usd);
    if (worst !== undefined) maxTotal = add(maxTotal, parseUsd(worst));
  }
  const budget = validated.workflow.budget;
  return {
    ok: true,
    estimate: {
      name: validated.workflow.name,
      steps,
      totalUsd: formatUsd(total),
      unknownSteps,
      lowerBound: unknownSteps.length > 0,
      budget: budget ? { usd: budget.usd, exceeded: compare(total, parseUsd(budget.usd)) > 0 } : null,
      ...(contracts ? { maxTotalUsd: formatUsd(maxTotal) } : {}),
    },
  };
}

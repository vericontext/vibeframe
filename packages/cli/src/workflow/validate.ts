/**
 * Validating a workflow definition before anything runs.
 *
 * `validateWorkflow` checks, in this order, and refuses with the first
 * problem it finds as one structured error whose `data` names the step
 * (and the parameter, reference or input) at fault:
 *
 * 1. the shape and version (`WORKFLOW_INVALID`, `WORKFLOW_VERSION_UNSUPPORTED`,
 *    `WORKFLOW_MIXED_FORMAT`);
 * 2. step ids (`WORKFLOW_DUPLICATE_STEP`) and operations
 *    (`WORKFLOW_UNKNOWN_OPERATION`: only contract operations and `approval`
 *    exist, so there is no shell, script or plugin step), and each step's
 *    outcome contract, checked by the contract's own `parseOutcome` against
 *    the step's operation (`WORKFLOW_INVALID`, naming the step and the path;
 *    an `approval` step has none);
 * 3. parameter names against the operation's descriptor
 *    (`WORKFLOW_UNKNOWN_PARAMETER`);
 * 4. references in params, `needs` and `when` (`WORKFLOW_UNKNOWN_REFERENCE`)
 *    and the dependency graph (`WORKFLOW_CYCLE`, naming the steps on it);
 * 5. the input values (`WORKFLOW_INPUT_MISSING`, `WORKFLOW_INPUT_INVALID`,
 *    and `WORKFLOW_PATH_OUTSIDE_ROOT` for a file input outside the allowed
 *    roots, checked before the file is read);
 * 6. each parameter's value: one that references no step is checked with
 *    the contract's own `checkParameters` (`WORKFLOW_INVALID_PARAMETER`), and
 *    a literal file path must hold no control character
 *    (`WORKFLOW_INVALID_PARAMETER`) and stay inside the allowed roots
 *    (`WORKFLOW_PATH_OUTSIDE_ROOT`); a reference to a step's output must
 *    carry a media kind the receiving parameter accepts
 *    (`WORKFLOW_ARTIFACT_TYPE_MISMATCH`).
 *
 * The allowed roots are the working directory and the runtime's artifact
 * store, symlinks followed: a workflow definition is untrusted, so the
 * bounds are those of an agent's workspace even at the CLI. A step's output
 * path may not be built from another step's result, so every output path is
 * known, and checked, before the run, and a file a step reads from another
 * step is that step's output, whole: a path built from a step's result or
 * with text around a step reference could point anywhere once resolved. The
 * runner checks every resolved file path against the same roots again
 * before it submits the step.
 *
 * Validation resolves no key and makes no request. `validateSteps` is the
 * second pass, run by `vibe workflow validate` and when a run starts (not
 * by plan, estimate, the dry run or resume): the contract's own checks
 * (policy, paths, inputs, the output not taken, key) on the steps that
 * depend on no other step.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { workflowError, type StructuredError } from "../commands/output.js";
import { detectFileMime, mediaTypeOf, mimeForExtension } from "../execution/artifacts.js";
import { getCapability } from "../execution/capabilities.js";
import { isOperationId, type ArtifactMediaType, type CapabilityDescriptor, type ExecutionContext } from "../execution/contract.js";
import { checkParameters, prepareOperation } from "../execution/execute.js";
import { parseOutcome, type OutcomeContract } from "../execution/outcome.js";
import { artifactsDir, resolveStateDir } from "../jobs/paths.js";
import { formatUsd, isUsdString, parseUsd } from "../policy/money.js";
import { hasControlChars } from "../utils/input-validation.js";
import { staysInside } from "../utils/path-confine.js";
import { checkVersion, detectFormat, mixedFormat } from "./load.js";
import { evaluateWhen, lookupIn, parseReference, parseTemplate, referencedStep, resolveParams, resolveTemplate, templateReferences, type Reference, type Template } from "./resolve.js";
import {
  APPROVAL_OPERATION,
  DEFAULT_PARALLELISM,
  MAX_PARALLELISM,
  MAX_STEP_ATTEMPTS,
  NAME_PATTERN,
  WORKFLOW_INPUT_TYPES,
  WORKFLOW_VERSION,
  isFileInputType,
  type ConditionValue,
  type NormalizedStep,
  type NormalizedWorkflow,
  type StepOperation,
  type ValidatedWorkflow,
  type WorkflowCondition,
  type WorkflowInput,
  type WorkflowInputType,
} from "./types.js";

/** Where a workflow runs: relative paths resolve against `cwd`; `stateDir` holds the policy and the artifact store. */
export type WorkflowContext = Pick<ExecutionContext, "cwd" | "via" | "stateDir">;

export type WorkflowValidation = { ok: true; validated: ValidatedWorkflow } | { ok: false; failure: StructuredError };

type Refusal = { failure: StructuredError };

const TOP_KEYS = ["version", "name", "description", "inputs", "budget", "parallelism", "steps"];
const STEP_KEYS = ["id", "operation", "description", "params", "needs", "when", "retry", "outcome"];
const INPUT_KEYS = ["type", "description", "required", "default"];
const WHEN_KEYS = ["ref", "equals", "notEquals", "in"];
const COMPARATORS = ["equals", "notEquals", "in"];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScalar(value: unknown): value is ConditionValue {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function refuse(code: Parameters<typeof workflowError>[0], message: string, data?: Record<string, unknown>, suggestion?: string): Refusal {
  return { failure: workflowError(code, message, suggestion, data) };
}

function invalid(message: string, data: Record<string, unknown>, suggestion?: string): Refusal {
  return refuse("WORKFLOW_INVALID", message, data, suggestion);
}

function unknownKey(value: Record<string, unknown>, allowed: string[]): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key));
}

function optionalText(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && !hasControlChars(value));
}

// ── 1. shape ───────────────────────────────────────────────────────────────

function checkInputs(raw: unknown): Refusal | { inputs: Record<string, WorkflowInput> } {
  if (raw === undefined) return { inputs: {} };
  if (!isObject(raw)) return invalid("inputs must be a mapping of input names to their declarations.", { path: "inputs" });
  const inputs: Record<string, WorkflowInput> = {};
  for (const [name, spec] of Object.entries(raw)) {
    const path = `inputs.${name}`;
    if (!NAME_PATTERN.test(name)) return invalid(`Input name "${name}" must start with a letter and use only letters, digits, "_" and "-".`, { input: name, path });
    if (!isObject(spec)) return invalid(`Input "${name}" must be a mapping with a type.`, { input: name, path });
    const extra = unknownKey(spec, INPUT_KEYS);
    if (extra) return invalid(`Input "${name}" has an unknown field "${extra}". Known: ${INPUT_KEYS.join(", ")}.`, { input: name, path: `${path}.${extra}` });
    if (typeof spec.type !== "string" || !(WORKFLOW_INPUT_TYPES as readonly string[]).includes(spec.type)) {
      return invalid(`Input "${name}" must have a type, one of: ${WORKFLOW_INPUT_TYPES.join(", ")}.`, { input: name, path: `${path}.type` });
    }
    if (spec.required !== undefined && typeof spec.required !== "boolean") return invalid(`Input "${name}": required must be true or false.`, { input: name, path: `${path}.required` });
    if (!optionalText(spec.description)) return invalid(`Input "${name}": description must be text.`, { input: name, path: `${path}.description` });
    inputs[name] = {
      type: spec.type as WorkflowInputType,
      ...(spec.description !== undefined ? { description: spec.description as string } : {}),
      ...(spec.required !== undefined ? { required: spec.required } : {}),
      ...(Object.hasOwn(spec, "default") ? { default: spec.default } : {}),
    };
  }
  return { inputs };
}

function checkWhen(raw: unknown, step: string, path: string): Refusal | { when: WorkflowCondition } {
  if (!isObject(raw)) return invalid(`The when of step "${step}" must be a mapping with ref and one of ${COMPARATORS.join(", ")}.`, { step, path });
  const extra = unknownKey(raw, WHEN_KEYS);
  if (extra) return invalid(`The when of step "${step}" has an unknown field "${extra}". Known: ${WHEN_KEYS.join(", ")}.`, { step, path: `${path}.${extra}` });
  if (typeof raw.ref !== "string" || raw.ref.length === 0) return invalid(`The when of step "${step}" needs a ref, e.g. inputs.<name>.`, { step, path: `${path}.ref` });
  const comparators = COMPARATORS.filter((key) => Object.hasOwn(raw, key));
  if (comparators.length !== 1) {
    return invalid(`The when of step "${step}" needs exactly one of ${COMPARATORS.join(", ")}.`, { step, path });
  }
  const comparator = comparators[0];
  const value = raw[comparator];
  if (comparator === "in" ? !Array.isArray(value) || !value.every(isScalar) : !isScalar(value)) {
    return invalid(`The when of step "${step}": ${comparator} must be ${comparator === "in" ? "a list of " : ""}plain values (text, numbers, true/false or null).`, {
      step,
      path: `${path}.${comparator}`,
    });
  }
  return { when: { ref: raw.ref, [comparator]: value } as WorkflowCondition };
}

interface ShapedStep {
  id: string;
  operation: string;
  description?: string;
  params: Record<string, unknown>;
  needs: string[];
  when: WorkflowCondition | null;
  retry: { maxAttempts: number } | null;
  /** The outcome member as written; `checkSteps` parses it once the operation is known. */
  outcome?: unknown;
  /** Where the step is in the file, for error paths. */
  index: number;
}

function checkStep(raw: unknown, index: number): Refusal | { step: ShapedStep } {
  const path = `steps[${index}]`;
  if (!isObject(raw)) return invalid(`Step ${index + 1} must be a mapping with an id and an operation.`, { path });
  const id = raw.id;
  if (typeof id !== "string" || !NAME_PATTERN.test(id)) {
    return invalid(`Step ${index + 1} needs an id that starts with a letter and uses only letters, digits, "_" and "-".`, { path: `${path}.id` });
  }
  const at = { step: id };
  const extra = unknownKey(raw, STEP_KEYS);
  if (extra) return invalid(`Step "${id}" has an unknown field "${extra}". Known: ${STEP_KEYS.join(", ")}.`, { ...at, path: `${path}.${extra}` });
  if (typeof raw.operation !== "string" || raw.operation.length === 0) {
    return invalid(`Step "${id}" needs an operation (an id from vibe capability list, or ${APPROVAL_OPERATION}).`, { ...at, path: `${path}.operation` });
  }
  if (!optionalText(raw.description)) return invalid(`Step "${id}": description must be text.`, { ...at, path: `${path}.description` });
  if (raw.params !== undefined && !isObject(raw.params)) return invalid(`The params of step "${id}" must be a mapping.`, { ...at, path: `${path}.params` });
  if (raw.needs !== undefined && (!Array.isArray(raw.needs) || !raw.needs.every((need) => typeof need === "string"))) {
    return invalid(`The needs of step "${id}" must be a list of step ids.`, { ...at, path: `${path}.needs` });
  }
  let when: WorkflowCondition | null = null;
  if (raw.when !== undefined) {
    const checked = checkWhen(raw.when, id, `${path}.when`);
    if ("failure" in checked) return checked;
    when = checked.when;
  }
  let retry: { maxAttempts: number } | null = null;
  if (raw.retry !== undefined) {
    const attempts = isObject(raw.retry) ? raw.retry.maxAttempts : undefined;
    if (!isObject(raw.retry) || unknownKey(raw.retry, ["maxAttempts"]) || !Number.isInteger(attempts) || (attempts as number) < 1 || (attempts as number) > MAX_STEP_ATTEMPTS) {
      return invalid(`The retry of step "${id}" must be { maxAttempts: 1 to ${MAX_STEP_ATTEMPTS} }.`, { ...at, path: `${path}.retry` });
    }
    retry = { maxAttempts: attempts as number };
  }
  return {
    step: {
      id,
      operation: raw.operation,
      ...(raw.description !== undefined ? { description: raw.description as string } : {}),
      params: (raw.params as Record<string, unknown> | undefined) ?? {},
      needs: [...new Set((raw.needs as string[] | undefined) ?? [])],
      when,
      retry,
      ...(raw.outcome !== undefined ? { outcome: raw.outcome } : {}),
      index,
    },
  };
}

interface Shaped {
  name: string;
  description?: string;
  inputs: Record<string, WorkflowInput>;
  budget: { usd: string } | null;
  parallelism: number;
  steps: ShapedStep[];
}

function checkShape(definition: unknown): Refusal | { shaped: Shaped } {
  if (!isObject(definition)) return invalid("A workflow must be a mapping with version, name and steps.", { path: "" });
  const version = checkVersion(definition.version);
  if (version) return { failure: version };
  const format = detectFormat(definition);
  if (format === "mixed") return { failure: mixedFormat() };
  const extra = unknownKey(definition, TOP_KEYS);
  if (extra) return invalid(`Unknown workflow field "${extra}". Known: ${TOP_KEYS.join(", ")}.`, { path: extra });
  if (typeof definition.name !== "string" || definition.name.trim().length === 0 || hasControlChars(definition.name)) {
    return invalid("A workflow needs a name.", { path: "name" });
  }
  if (!optionalText(definition.description)) return invalid("The workflow description must be text.", { path: "description" });
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) return invalid("A workflow needs a non-empty steps list.", { path: "steps" });
  if (format === "legacy" && definition.steps.some((step) => isObject(step) && Object.hasOwn(step, "action"))) {
    return invalid("The steps name legacy pipeline actions (action:), not operations; this is a legacy pipeline, which vibe run runs as before.", { path: "steps" });
  }

  const inputs = checkInputs(definition.inputs);
  if ("failure" in inputs) return inputs;

  let budget: { usd: string } | null = null;
  if (definition.budget !== undefined) {
    const raw = definition.budget;
    if (!isObject(raw) || unknownKey(raw, ["usd"]) || !isUsdString(raw.usd)) {
      return invalid('budget must be { usd: "<decimal>" }, e.g. usd: "2.50" (quoted, at most six decimals).', { path: "budget" });
    }
    budget = { usd: formatUsd(parseUsd(raw.usd)) };
  }

  let parallelism = DEFAULT_PARALLELISM;
  if (definition.parallelism !== undefined) {
    const raw = definition.parallelism;
    if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > MAX_PARALLELISM) {
      return invalid(`parallelism must be a whole number from 1 to ${MAX_PARALLELISM}.`, { path: "parallelism" });
    }
    parallelism = raw as number;
  }

  const steps: ShapedStep[] = [];
  for (const [index, raw] of definition.steps.entries()) {
    const checked = checkStep(raw, index);
    if ("failure" in checked) return checked;
    steps.push(checked.step);
  }
  return {
    shaped: {
      name: definition.name,
      ...(definition.description !== undefined ? { description: definition.description as string } : {}),
      inputs: inputs.inputs,
      budget,
      parallelism,
      steps,
    },
  };
}

// ── 2-3. ids, operations, parameter names ─────────────────────────────────

function checkSteps(steps: ShapedStep[]): Refusal | { descriptors: Map<string, CapabilityDescriptor>; outcomes: Map<string, OutcomeContract> } {
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) return refuse("WORKFLOW_DUPLICATE_STEP", `Two steps have the id "${step.id}"; step ids must be unique.`, { step: step.id });
    seen.add(step.id);
  }
  const descriptors = new Map<string, CapabilityDescriptor>();
  for (const step of steps) {
    if (step.operation === APPROVAL_OPERATION) continue;
    const descriptor = isOperationId(step.operation) ? getCapability(step.operation) : undefined;
    if (!descriptor) {
      return refuse(
        "WORKFLOW_UNKNOWN_OPERATION",
        `Step "${step.id}" names the unknown operation "${step.operation}". A step runs a contract operation or is an ${APPROVAL_OPERATION} step; there are no shell, script or plugin steps.`,
        { step: step.id, operation: step.operation },
        "List the operations with: vibe capability list",
      );
    }
    descriptors.set(step.id, descriptor);
  }
  const outcomes = new Map<string, OutcomeContract>();
  for (const step of steps) {
    if (step.outcome === undefined) continue;
    const path = `steps[${step.index}].outcome`;
    if (step.operation === APPROVAL_OPERATION) {
      return invalid(`Step "${step.id}" is an ${APPROVAL_OPERATION} step, which writes no artifact, so it has no outcome.`, { step: step.id, path });
    }
    const parsed = parseOutcome(step.outcome, (descriptors.get(step.id) as CapabilityDescriptor).operation);
    if ("failure" in parsed) {
      return invalid(`The outcome of step "${step.id}" (${step.operation}): ${parsed.failure.error}`, { step: step.id, path }, parsed.failure.suggestion);
    }
    outcomes.set(step.id, parsed.outcome);
  }
  for (const step of steps) {
    const names = Object.keys(step.params);
    if (step.operation === APPROVAL_OPERATION) {
      if (names.length > 0) {
        return refuse("WORKFLOW_UNKNOWN_PARAMETER", `Step "${step.id}" is an ${APPROVAL_OPERATION} step, which takes no params; it has "${names[0]}".`, { step: step.id, parameter: names[0] });
      }
      if (step.retry) return invalid(`Step "${step.id}" is an ${APPROVAL_OPERATION} step, which has nothing to retry.`, { step: step.id, path: "retry" });
      continue;
    }
    const descriptor = descriptors.get(step.id) as CapabilityDescriptor;
    const known = Object.keys(descriptor.parameters.properties);
    const unknown = names.find((name) => !known.includes(name));
    if (unknown) {
      return refuse(
        "WORKFLOW_UNKNOWN_PARAMETER",
        `Step "${step.id}" (${step.operation}) has the unknown parameter "${unknown}". Known parameters: ${known.join(", ")}.`,
        { step: step.id, parameter: unknown },
        `See the operation's parameters with: vibe capability show ${step.operation}`,
      );
    }
  }
  return { descriptors, outcomes };
}

// ── 4. references and the dependency graph ────────────────────────────────

type Templates = Map<string, Map<string, Template>>;

function unknownReference(step: string, message: string, reference: string, parameter?: string): Refusal {
  return refuse("WORKFLOW_UNKNOWN_REFERENCE", message, { step, ...(parameter ? { parameter } : {}), reference });
}

/** Check one reference against the declared inputs and steps. */
function checkReference(ref: Reference, step: ShapedStep, inputs: Record<string, WorkflowInput>, byId: Map<string, ShapedStep>, parameter?: string): Refusal | undefined {
  const where = parameter ? `parameter "${parameter}" of step "${step.id}"` : `step "${step.id}"`;
  if (ref.kind === "input") {
    return Object.hasOwn(inputs, ref.name) ? undefined : unknownReference(step.id, `The ${where} references the undeclared input "${ref.name}".`, ref.text, parameter);
  }
  const target = byId.get(ref.step);
  if (!target) return unknownReference(step.id, `The ${where} references the step "${ref.step}", which does not exist.`, ref.text, parameter);
  if (ref.kind === "result" && target.operation === APPROVAL_OPERATION) {
    return unknownReference(step.id, `The ${where} references ${ref.text}, but an ${APPROVAL_OPERATION} step has no result.`, ref.text, parameter);
  }
  return undefined;
}

function checkReferences(steps: ShapedStep[], inputs: Record<string, WorkflowInput>): Refusal | { templates: Templates; dependsOn: Map<string, string[]> } {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const order = new Map(steps.map((step, index) => [step.id, index]));
  const templates: Templates = new Map();
  const dependsOn = new Map<string, string[]>();
  for (const step of steps) {
    const deps = new Set<string>();
    const parsed = new Map<string, Template>();
    for (const [parameter, raw] of Object.entries(step.params)) {
      const template = parseTemplate(raw);
      if (!template.ok) {
        if (template.reason === "unknown") return unknownReference(step.id, `Parameter "${parameter}" of step "${step.id}": ${template.message}`, template.reference ?? "", parameter);
        return refuse("WORKFLOW_INVALID_PARAMETER", `Parameter "${parameter}" of step "${step.id}": ${template.message}`, { step: step.id, parameter });
      }
      for (const ref of templateReferences(template.template)) {
        if (ref.kind === "status") {
          return unknownReference(step.id, `Parameter "${parameter}" of step "${step.id}" references ${ref.text}; a step's status can be read only in a when condition.`, ref.text, parameter);
        }
        const bad = checkReference(ref, step, inputs, byId, parameter);
        if (bad) return bad;
        const target = referencedStep(ref);
        if (target) deps.add(target);
      }
      parsed.set(parameter, template.template);
    }
    if (step.when) {
      const ref = parseReference(step.when.ref);
      if (!ref.ok) return unknownReference(step.id, `The when of step "${step.id}": ${ref.message}`, step.when.ref);
      if (ref.ref.kind === "output") {
        return unknownReference(step.id, `The when of step "${step.id}" reads ${ref.ref.text}; a condition reads an input, a step's status or a step's result.`, ref.ref.text);
      }
      const bad = checkReference(ref.ref, step, inputs, byId);
      if (bad) return bad;
      const target = referencedStep(ref.ref);
      if (target) deps.add(target);
    }
    for (const need of step.needs) {
      if (!byId.has(need)) return unknownReference(step.id, `Step "${step.id}" needs the step "${need}", which does not exist.`, need);
      deps.add(need);
    }
    templates.set(step.id, parsed);
    dependsOn.set(
      step.id,
      [...deps].sort((a, b) => (order.get(a) as number) - (order.get(b) as number)),
    );
  }
  return { templates, dependsOn };
}

/** The steps on a dependency cycle, first step repeated at the end, or undefined when there is none. */
export function findCycle(ids: string[], dependsOn: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | undefined => {
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of dependsOn.get(id) ?? []) {
      const seen = state.get(dep);
      if (seen === "visiting") return [...stack.slice(stack.indexOf(dep)), dep];
      if (seen === undefined) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, "done");
    return undefined;
  };
  for (const id of ids) {
    if (state.has(id)) continue;
    const found = visit(id);
    if (found) return found;
  }
  return undefined;
}

// ── 5. inputs ──────────────────────────────────────────────────────────────

/** The roots a workflow's files must stay inside: the working directory and the runtime's artifact store. */
export function allowedRoots(ctx: WorkflowContext): string[] {
  return [resolve(ctx.cwd), artifactsDir(ctx.stateDir ?? resolveStateDir())];
}

/** True when `path` (relative to the working directory), symlinks followed, stays inside one of the allowed roots. */
export function insideAllowedRoots(path: string, ctx: WorkflowContext): boolean {
  const absolute = resolve(ctx.cwd, path);
  return allowedRoots(ctx).some((root) => staysInside(absolute, root));
}

function outsideRoot(what: string, value: string, ctx: WorkflowContext, data: Record<string, unknown>): Refusal {
  const [cwd, artifacts] = allowedRoots(ctx);
  return refuse(
    "WORKFLOW_PATH_OUTSIDE_ROOT",
    `${what} points outside the allowed roots: ${JSON.stringify(value)}. A workflow reads and writes only inside the working directory (${cwd}) and the runtime's artifact store (${artifacts}).`,
    data,
    "Use a path inside the working directory.",
  );
}

const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;
const INTEGER_TEXT = /^-?\d+$/;

/** An input value of a scalar type, coerced from text (as a CLI passes it), or undefined when it is not of that type. */
function scalarInput(type: WorkflowInputType, value: unknown): unknown {
  switch (type) {
    case "string":
      return typeof value === "string" && !hasControlChars(value) ? value : undefined;
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      return typeof value === "string" && NUMBER_TEXT.test(value) ? Number(value) : undefined;
    case "integer":
      if (Number.isInteger(value)) return value;
      return typeof value === "string" && INTEGER_TEXT.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
    case "boolean":
      if (typeof value === "boolean") return value;
      return value === "true" ? true : value === "false" ? false : undefined;
    default:
      return undefined;
  }
}

async function checkInputValue(name: string, spec: WorkflowInput, value: unknown, ctx: WorkflowContext): Promise<Refusal | { value: unknown }> {
  const data = { input: name };
  if (!isFileInputType(spec.type)) {
    const coerced = scalarInput(spec.type, value);
    if (coerced === undefined) return refuse("WORKFLOW_INPUT_INVALID", `Input "${name}" must be ${spec.type === "integer" ? "an integer" : `a ${spec.type}`}; got ${JSON.stringify(value)}.`, data);
    return { value: coerced };
  }
  if (typeof value !== "string" || value.length === 0 || hasControlChars(value)) {
    return refuse("WORKFLOW_INPUT_INVALID", `Input "${name}" must be the path of a ${spec.type} file.`, data);
  }
  // Confinement first: nothing outside the roots is read, not even its header.
  if (!insideAllowedRoots(value, ctx)) return outsideRoot(`Input "${name}"`, value, ctx, data);
  const path = resolve(ctx.cwd, value);
  if (!existsSync(path) || !statSync(path).isFile()) return refuse("WORKFLOW_INPUT_INVALID", `Input "${name}" names ${value}, which is not an existing file.`, data);
  const mime = await detectFileMime(path);
  if (mediaTypeOf(mime) !== spec.type) {
    return refuse("WORKFLOW_INPUT_INVALID", `Input "${name}" must be a ${spec.type} file by its content; ${value} is ${mime}.`, data);
  }
  return { value: path };
}

async function checkInputValues(declared: Record<string, WorkflowInput>, given: Record<string, unknown>, ctx: WorkflowContext): Promise<Refusal | { values: Record<string, unknown> }> {
  const extra = Object.keys(given).find((name) => !Object.hasOwn(declared, name));
  if (extra) {
    const known = Object.keys(declared);
    return refuse("WORKFLOW_INPUT_INVALID", `The workflow has no input "${extra}". Declared inputs: ${known.length > 0 ? known.join(", ") : "none"}.`, { input: extra });
  }
  const values: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(declared)) {
    const hasDefault = Object.hasOwn(spec, "default");
    const value = given[name] !== undefined ? given[name] : spec.default;
    if (value === undefined || value === null) {
      if (spec.required ?? !hasDefault) {
        return refuse("WORKFLOW_INPUT_MISSING", `The workflow needs the input "${name}" (${spec.type}).`, { input: name }, `Pass it with --input ${name}=<value>.`);
      }
      continue;
    }
    const checked = await checkInputValue(name, spec, value, ctx);
    if ("failure" in checked) return checked;
    values[name] = checked.value;
  }
  return { values };
}

// ── 6. parameter values and artifact types ────────────────────────────────

function kindsOf(mimes: readonly string[]): ArtifactMediaType[] {
  return [...new Set(mimes.map(mediaTypeOf))];
}

/** The parameter of a descriptor that names the output file, if it has one. */
function outputParameter(descriptor: CapabilityDescriptor): string | undefined {
  return Object.entries(descriptor.parameters.properties).find(([, spec]) => spec.file === "output")?.[0];
}

/**
 * The media kinds a step's output can have: its descriptor's output types,
 * narrowed to the one its literal output path's extension names. Empty
 * when the step writes no file.
 */
function outputKinds(descriptor: CapabilityDescriptor | undefined, literalOutput: unknown): ArtifactMediaType[] {
  if (!descriptor || descriptor.outputMediaTypes.length === 0) return [];
  const named = typeof literalOutput === "string" ? mimeForExtension(literalOutput) : undefined;
  if (named && descriptor.outputMediaTypes.includes(named)) return [mediaTypeOf(named)];
  return kindsOf(descriptor.outputMediaTypes);
}

interface StepParamsContext {
  byId: Map<string, ShapedStep>;
  descriptors: Map<string, CapabilityDescriptor>;
  templates: Templates;
  inputs: Record<string, WorkflowInput>;
  values: Record<string, unknown>;
  ctx: WorkflowContext;
}

/** True when a template reads another step (its output, result or status), so its value is known only during the run. */
function readsStep(template: Template): boolean {
  return templateReferences(template).some((ref) => ref.kind !== "input");
}

/** A step's params that reference no other step, with the inputs substituted. */
function literalParams(step: ShapedStep, c: StepParamsContext): Refusal | { literal: Record<string, unknown> } {
  const literal: Record<string, unknown> = {};
  for (const [parameter, template] of c.templates.get(step.id) ?? []) {
    if (readsStep(template)) continue;
    const where = { step: step.id, parameter };
    const resolved = resolveTemplate(template, lookupIn(c.values, {}, where), where);
    if (!resolved.ok) return { failure: resolved.failure };
    if (resolved.value !== undefined) literal[parameter] = resolved.value;
  }
  return { literal };
}

function checkStepParams(step: ShapedStep, c: StepParamsContext, literals: Map<string, Record<string, unknown>>): Refusal | undefined {
  const descriptor = c.descriptors.get(step.id) as CapabilityDescriptor;
  const schema = descriptor.parameters;
  const literal = literals.get(step.id) ?? {};
  const accepted = kindsOf(descriptor.inputMediaTypes);

  for (const [parameter, template] of c.templates.get(step.id) ?? []) {
    const spec = schema.properties[parameter];
    const data = { step: step.id, parameter };
    const refs = templateReferences(template);
    const stepRefs = refs.filter((ref) => ref.kind !== "input");

    // A file input fed whole from a file-typed workflow input or a step's output: its media kind must fit.
    if (template.kind === "whole" && spec.file === "input") {
      const ref = template.ref;
      let kinds: ArtifactMediaType[] | undefined;
      if (ref.kind === "input" && isFileInputType(c.inputs[ref.name].type)) kinds = [c.inputs[ref.name].type as ArtifactMediaType];
      if (ref.kind === "output") {
        const source = c.byId.get(ref.step) as ShapedStep;
        const sourceDescriptor = c.descriptors.get(source.id);
        const sourceOutput = sourceDescriptor ? outputParameter(sourceDescriptor) : undefined;
        kinds = outputKinds(sourceDescriptor, sourceOutput ? literals.get(source.id)?.[sourceOutput] : undefined);
      }
      if (kinds && kinds.length > 0 && !kinds.some((kind) => accepted.includes(kind))) {
        return refuse(
          "WORKFLOW_ARTIFACT_TYPE_MISMATCH",
          `Parameter "${parameter}" of step "${step.id}" (${descriptor.operation}) takes ${accepted.join(" or ")}, but ${ref.text} is ${kinds.join(" or ")}.`,
          { ...data, reference: ref.text, expected: accepted, actual: kinds },
        );
      }
    }

    // Every output a step reads must exist: the referenced step has to write a file.
    for (const ref of stepRefs) {
      if (ref.kind !== "output") continue;
      const source = c.byId.get(ref.step) as ShapedStep;
      if (outputKinds(c.descriptors.get(source.id), undefined).length === 0) {
        return refuse(
          "WORKFLOW_ARTIFACT_TYPE_MISMATCH",
          `Parameter "${parameter}" of step "${step.id}" references ${ref.text}, but step "${source.id}" (${source.operation}) writes no file.`,
          { ...data, reference: ref.text, expected: accepted, actual: [] },
        );
      }
    }

    if (stepRefs.length > 0) {
      if (spec.file === "output") {
        return refuse(
          "WORKFLOW_INVALID_PARAMETER",
          `Parameter "${parameter}" of step "${step.id}" is an output path built from ${stepRefs[0].text}; an output path must be known before the run.`,
          { ...data, reference: stepRefs[0].text },
          "Write the output path in the file, or pass it as an input.",
        );
      }
      // A file read from another step is that step's output, whole: a path built from a result or with text around a reference cannot be bounded before the run.
      if (spec.file === "input" && !(template.kind === "whole" && template.ref.kind === "output")) {
        return refuse(
          "WORKFLOW_INVALID_PARAMETER",
          `Parameter "${parameter}" of step "${step.id}" is a file path built from ${stepRefs[0].text}; a file read from another step must be that step's output, whole (\${{ steps.<id>.output }}).`,
          { ...data, reference: stepRefs[0].text },
          "Pass the step's output as the whole value, or write the path in the file.",
        );
      }
      if (template.kind === "interpolated" && spec.type !== "string") {
        return refuse("WORKFLOW_INVALID_PARAMETER", `Parameter "${parameter}" of step "${step.id}" must be ${spec.type === "integer" ? "an integer" : `a ${spec.type}`}, not text with references in it.`, data);
      }
      if (template.kind === "whole" && template.ref.kind === "output" && spec.type !== "string") {
        return refuse("WORKFLOW_INVALID_PARAMETER", `Parameter "${parameter}" of step "${step.id}" must be ${spec.type === "integer" ? "an integer" : `a ${spec.type}`}, not the path ${template.ref.text}.`, {
          ...data,
          reference: template.ref.text,
        });
      }
      continue;
    }

    if (!Object.hasOwn(literal, parameter)) continue;
    const value = literal[parameter];
    const problem = checkParameters(descriptor.operation, { ...schema, required: [] }, { [parameter]: value });
    if (problem) return refuse("WORKFLOW_INVALID_PARAMETER", `Step "${step.id}": ${problem.error}`, data);
    // A file path takes no control character at all, newlines and tabs included, as the contract's resolveFileParam rules.
    if (spec.file && typeof value === "string" && [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
      return refuse("WORKFLOW_INVALID_PARAMETER", `Parameter "${parameter}" of step "${step.id}" is a file path with a control character in it.`, data);
    }
    if (spec.file && typeof value === "string" && !insideAllowedRoots(value, c.ctx)) {
      return outsideRoot(`Parameter "${parameter}" of step "${step.id}"`, value, c.ctx, data);
    }
  }

  const templates = c.templates.get(step.id);
  const given = (name: string) => Object.hasOwn(literal, name) || (templates?.has(name) === true && readsStep(templates.get(name) as Template));
  const missing = schema.required.find((name) => !given(name));
  if (missing) {
    return refuse("WORKFLOW_INVALID_PARAMETER", `Step "${step.id}" (${descriptor.operation}) requires the parameter "${missing}".`, { step: step.id, parameter: missing });
  }
  return undefined;
}

// ── entry points ───────────────────────────────────────────────────────────

/**
 * Validate a parsed workflow definition and its input values (see the
 * module comment). Reads only the file inputs' headers (after their paths
 * are confined); runs nothing, writes nothing, makes no request.
 */
export async function validateWorkflow(definition: unknown, inputs: Record<string, unknown>, ctx: WorkflowContext): Promise<WorkflowValidation> {
  const shape = checkShape(definition);
  if ("failure" in shape) return { ok: false, failure: shape.failure };
  const { shaped } = shape;

  const checked = checkSteps(shaped.steps);
  if ("failure" in checked) return { ok: false, failure: checked.failure };

  const references = checkReferences(shaped.steps, shaped.inputs);
  if ("failure" in references) return { ok: false, failure: references.failure };

  const cycle = findCycle(
    shaped.steps.map((step) => step.id),
    references.dependsOn,
  );
  if (cycle) {
    return {
      ok: false,
      failure: workflowError(
        "WORKFLOW_CYCLE",
        `Steps ${cycle.map((id) => `"${id}"`).join(" -> ")} depend on each other in a cycle, so none of them could start.`,
        "Remove one of the references or needs on the cycle.",
        { step: cycle[0], cycle },
      ),
    };
  }

  const values = await checkInputValues(shaped.inputs, inputs ?? {}, ctx);
  if ("failure" in values) return { ok: false, failure: values.failure };

  const c: StepParamsContext = {
    byId: new Map(shaped.steps.map((step) => [step.id, step])),
    descriptors: checked.descriptors,
    templates: references.templates,
    inputs: shaped.inputs,
    values: values.values,
    ctx,
  };
  const literals = new Map<string, Record<string, unknown>>();
  for (const step of shaped.steps) {
    if (step.operation === APPROVAL_OPERATION) continue;
    const literal = literalParams(step, c);
    if ("failure" in literal) return { ok: false, failure: literal.failure };
    literals.set(step.id, literal.literal);
  }
  for (const step of shaped.steps) {
    if (step.operation === APPROVAL_OPERATION) continue;
    const bad = checkStepParams(step, c, literals);
    if (bad) return { ok: false, failure: bad.failure };
  }

  const steps: NormalizedStep[] = shaped.steps.map((step) => ({
    id: step.id,
    operation: step.operation as StepOperation,
    ...(step.description !== undefined ? { description: step.description } : {}),
    params: step.params,
    needs: step.needs,
    dependsOn: references.dependsOn.get(step.id) ?? [],
    when: step.when,
    retry: step.retry,
    ...(checked.outcomes.has(step.id) ? { outcome: checked.outcomes.get(step.id) } : {}),
  }));
  const workflow: NormalizedWorkflow = {
    version: WORKFLOW_VERSION,
    name: shaped.name,
    ...(shaped.description !== undefined ? { description: shaped.description } : {}),
    inputs: shaped.inputs,
    budget: shaped.budget,
    parallelism: shaped.parallelism,
    steps,
  };
  return { ok: true, validated: { workflow, inputs: values.values } };
}

/**
 * The second pass: run the contract's checks, as a job submit runs them
 * (`prepareOperation`: the policy on the catalog estimate, paths, inputs,
 * an output that already exists, FFmpeg, the provider key), on every
 * operation step that depends on no other step, so its params are fully
 * known before the run. A step whose `when` is false is left out: it will
 * be skipped, so nothing it would need is demanded. The first refusal
 * comes back with the step named in its `data`. Writes nothing and makes
 * no provider request, but resolves keys: estimate and dry run do not call
 * it, and resume does not either, since the outputs of completed steps
 * exist by then.
 */
export async function validateSteps(validated: ValidatedWorkflow, ctx: WorkflowContext): Promise<{ ok: true } | { ok: false; failure: StructuredError }> {
  for (const step of validated.workflow.steps) {
    if (step.operation === APPROVAL_OPERATION || step.dependsOn.length > 0) continue;
    // A step with no dependency has a `when` that reads only inputs, so it is known now.
    if (step.when && !evaluateWhen(step.when, validated.inputs, {})) continue;
    const resolved = resolveParams(step, validated.inputs, {});
    if (!resolved.ok) return resolved;
    const request = { operation: step.operation, params: resolved.params, ...(step.outcome !== undefined ? { outcome: step.outcome } : {}) };
    const prepared = await prepareOperation(request, { cwd: ctx.cwd, via: ctx.via, stateDir: ctx.stateDir ?? resolveStateDir() });
    if (!prepared.ok) {
      const failure = prepared.failure;
      return { ok: false, failure: { ...failure, data: { ...(failure.data ?? {}), step: step.id } } };
    }
  }
  return { ok: true };
}

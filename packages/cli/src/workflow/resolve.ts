/**
 * References between a workflow's inputs and steps, and step conditions.
 *
 * One syntax, `${{ <reference> }}`, with exactly these references:
 *
 * - `inputs.<name>`: a workflow input's value.
 * - `steps.<id>.output`: the path of a step's first output artifact.
 * - `steps.<id>.result.<key>[.<key>...]`: a step's non-file result data.
 * - `steps.<id>.status`: a step's status (conditions only).
 *
 * A param that is exactly one reference takes the referenced value as is
 * (a number stays a number); a reference inside a longer string is
 * interpolated as text. There are no expressions, and nothing else is
 * substituted: `${HOME}`, `$step.output` and `${{ env.HOME }}` never read
 * the environment (the first two stay literal text, the last is refused as
 * an unknown reference).
 */

import { workflowError, type StructuredError } from "../commands/output.js";
import type { ConditionValue, StepState, WorkflowCondition } from "./types.js";

export type Reference =
  | { kind: "input"; name: string; text: string }
  | { kind: "output"; step: string; text: string }
  | { kind: "result"; step: string; path: string[]; text: string }
  | { kind: "status"; step: string; text: string };

/** A param value: plain data, exactly one reference, or text with references inside it. */
export type Template =
  | { kind: "literal"; value: unknown }
  | { kind: "whole"; ref: Reference }
  | { kind: "interpolated"; parts: Array<string | Reference> };

/** Why a reference or template did not parse: bad syntax, or something that is not one of the references above. */
export interface ParseFailure {
  ok: false;
  reason: "syntax" | "unknown";
  message: string;
  /** The reference text, for an unknown reference. */
  reference?: string;
}

const NAME = "[A-Za-z][A-Za-z0-9_-]{0,63}";
const KEY = "[A-Za-z_][A-Za-z0-9_-]*";
const INPUT_REF = new RegExp(`^inputs\\.(${NAME})$`);
const OUTPUT_REF = new RegExp(`^steps\\.(${NAME})\\.output$`);
const RESULT_REF = new RegExp(`^steps\\.(${NAME})\\.result((?:\\.${KEY})+)$`);
const STATUS_REF = new RegExp(`^steps\\.(${NAME})\\.status$`);

const OPEN = "${{";
const CLOSE = "}}";

/** Parse the text inside `${{ }}` (or a condition's `ref`). */
export function parseReference(raw: string): { ok: true; ref: Reference } | ParseFailure {
  const text = raw.trim();
  let match = INPUT_REF.exec(text);
  if (match) return { ok: true, ref: { kind: "input", name: match[1], text } };
  match = OUTPUT_REF.exec(text);
  if (match) return { ok: true, ref: { kind: "output", step: match[1], text } };
  match = RESULT_REF.exec(text);
  if (match) return { ok: true, ref: { kind: "result", step: match[1], path: match[2].slice(1).split("."), text } };
  match = STATUS_REF.exec(text);
  if (match) return { ok: true, ref: { kind: "status", step: match[1], text } };
  return {
    ok: false,
    reason: "unknown",
    reference: text,
    message: `"${text}" is not a reference a workflow can use: only inputs.<name>, steps.<id>.output, steps.<id>.result.<key> and steps.<id>.status exist.`,
  };
}

/** Parse a param value into a template. Only strings can hold references. */
export function parseTemplate(value: unknown): { ok: true; template: Template } | ParseFailure {
  if (typeof value !== "string" || !value.includes(OPEN)) return { ok: true, template: { kind: "literal", value } };
  const parts: Array<string | Reference> = [];
  let rest = value;
  while (rest.length > 0) {
    const start = rest.indexOf(OPEN);
    if (start === -1) {
      parts.push(rest);
      break;
    }
    if (start > 0) parts.push(rest.slice(0, start));
    const end = rest.indexOf(CLOSE, start + OPEN.length);
    if (end === -1) return { ok: false, reason: "syntax", message: `A "${OPEN}" has no closing "${CLOSE}".` };
    const parsed = parseReference(rest.slice(start + OPEN.length, end));
    if (!parsed.ok) return parsed;
    parts.push(parsed.ref);
    rest = rest.slice(end + CLOSE.length);
  }
  if (parts.length === 1 && typeof parts[0] !== "string") return { ok: true, template: { kind: "whole", ref: parts[0] } };
  return { ok: true, template: { kind: "interpolated", parts } };
}

/** The references a template holds, in order. */
export function templateReferences(template: Template): Reference[] {
  if (template.kind === "literal") return [];
  if (template.kind === "whole") return [template.ref];
  return template.parts.filter((part): part is Reference => typeof part !== "string");
}

/** The step a reference reads, or undefined for an input. */
export function referencedStep(ref: Reference): string | undefined {
  return ref.kind === "input" ? undefined : ref.step;
}

type Lookup = (ref: Reference) => { ok: true; value: unknown } | { ok: false; failure: StructuredError };

/**
 * The value of a template: a whole reference keeps the referenced value's
 * type (undefined, an optional input with no value, leaves the param out);
 * an interpolated one is text, with an unset input as empty text.
 */
export function resolveTemplate(template: Template, lookup: Lookup, where: { step: string; parameter: string }): { ok: true; value: unknown } | { ok: false; failure: StructuredError } {
  if (template.kind === "literal") return { ok: true, value: template.value };
  if (template.kind === "whole") return lookup(template.ref);
  let text = "";
  for (const part of template.parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const found = lookup(part);
    if (!found.ok) return found;
    const value = found.value;
    if (value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      text += String(value);
      continue;
    }
    return {
      ok: false,
      failure: workflowError(
        "WORKFLOW_INVALID_PARAMETER",
        `Parameter "${where.parameter}" of step "${where.step}" puts ${part.text} inside text, but its value is not a string, number or boolean.`,
        "Reference it as the whole parameter value instead.",
        { step: where.step, parameter: where.parameter, reference: part.text },
      ),
    };
  }
  return { ok: true, value: text };
}

/** Read a reference from the inputs and the states of finished steps. */
export function lookupIn(inputs: Record<string, unknown>, steps: Record<string, StepState>, where: { step: string; parameter: string }): Lookup {
  const missing = (ref: Reference, what: string) => ({
    ok: false as const,
    failure: workflowError("WORKFLOW_UNKNOWN_REFERENCE", `Step "${where.step}" references ${ref.text}, but ${what}.`, undefined, {
      step: where.step,
      parameter: where.parameter,
      reference: ref.text,
    }),
  });
  return (ref) => {
    if (ref.kind === "input") return { ok: true, value: inputs[ref.name] };
    const state = steps[ref.step];
    if (!state) return missing(ref, `step "${ref.step}" has not finished`);
    if (ref.kind === "status") return { ok: true, value: state.status };
    if (ref.kind === "output") {
      return state.output === undefined ? missing(ref, `step "${ref.step}" has no output`) : { ok: true, value: state.output };
    }
    const value = readPath(state.result, ref.path);
    return value === undefined ? missing(ref, `step "${ref.step}" has no result ${ref.path.join(".")}`) : { ok: true, value };
  };
}

function readPath(root: unknown, path: string[]): unknown {
  let current = root;
  for (const key of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * A step's params with every reference replaced by its value, from the
 * workflow's inputs and the states of the steps it depends on. A param
 * whose whole value is an unset optional input is left out.
 */
export function resolveParams(
  step: { id: string; params: Record<string, unknown> },
  inputs: Record<string, unknown>,
  steps: Record<string, StepState>,
): { ok: true; params: Record<string, unknown> } | { ok: false; failure: StructuredError } {
  const params: Record<string, unknown> = {};
  for (const [parameter, raw] of Object.entries(step.params)) {
    const where = { step: step.id, parameter };
    const parsed = parseTemplate(raw);
    if (!parsed.ok) {
      const code = parsed.reason === "unknown" ? "WORKFLOW_UNKNOWN_REFERENCE" : "WORKFLOW_INVALID_PARAMETER";
      return { ok: false, failure: workflowError(code, `Parameter "${parameter}" of step "${step.id}": ${parsed.message}`, undefined, { ...where, ...(parsed.reference ? { reference: parsed.reference } : {}) }) };
    }
    const resolved = resolveTemplate(parsed.template, lookupIn(inputs, steps, where), where);
    if (!resolved.ok) return resolved;
    if (resolved.value !== undefined) params[parameter] = resolved.value;
  }
  return { ok: true, params };
}

/** True when a condition holds, read from the inputs and the states of finished steps. An unset value compares as null. */
export function evaluateWhen(when: WorkflowCondition, inputs: Record<string, unknown>, steps: Record<string, StepState>): boolean {
  const parsed = parseReference(when.ref);
  if (!parsed.ok) return false;
  const found = lookupIn(inputs, steps, { step: "", parameter: "when" })(parsed.ref);
  const value = found.ok && found.value !== undefined ? found.value : null;
  if (Object.hasOwn(when, "equals")) return value === when.equals;
  if (Object.hasOwn(when, "notEquals")) return value !== when.notEquals;
  return (when.in ?? []).some((candidate: ConditionValue) => candidate === value);
}

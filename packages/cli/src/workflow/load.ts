/**
 * Reading a workflow file and telling it apart from a legacy pipeline.
 *
 * `vibe run` takes both formats from the same kind of YAML file. A file
 * whose steps all name an `operation` is a workflow; one whose steps name
 * no `operation` (they name a legacy `action`) is a legacy pipeline and goes
 * down the legacy path untouched, whatever its `version` says; a file that
 * mixes the two, or a step that names both, is refused. A file that is not
 * YAML, or has no steps array, is also left to the legacy loader, so its
 * errors stay what they were.
 *
 * YAML is parsed with the core schema: no custom tags, no merge keys, no
 * environment, and a bounded number of aliases.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { parseDocument } from "yaml";

import { notFoundError, workflowError, type StructuredError } from "../commands/output.js";
import { WORKFLOW_VERSION } from "./types.js";

export type WorkflowFormat = "workflow" | "legacy" | "mixed";

/** The most YAML aliases a file may expand, against alias bombs. */
const MAX_ALIASES = 100;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Which format a parsed YAML document is in (see the module comment). */
export function detectFormat(parsed: unknown): WorkflowFormat {
  if (!isObject(parsed) || !Array.isArray(parsed.steps) || parsed.steps.length === 0) return "legacy";
  let operations = 0;
  let actions = 0;
  for (const step of parsed.steps) {
    if (!isObject(step)) continue;
    const hasOperation = Object.hasOwn(step, "operation");
    const hasAction = Object.hasOwn(step, "action");
    if (hasOperation && hasAction) return "mixed";
    if (hasOperation) operations += 1;
    if (hasAction) actions += 1;
  }
  if (operations === 0) return "legacy";
  return actions === 0 ? "workflow" : "mixed";
}

/** The refusal for a version this VibeFrame does not read, or undefined for a supported one. */
export function checkVersion(version: unknown): StructuredError | undefined {
  if (version === 1 || version === WORKFLOW_VERSION) return undefined;
  if (version === undefined) {
    return workflowError("WORKFLOW_INVALID", `A workflow file needs "version: ${WORKFLOW_VERSION}".`, `Add "version: ${WORKFLOW_VERSION}" at the top of the file.`, {
      path: "version",
    });
  }
  return workflowError(
    "WORKFLOW_VERSION_UNSUPPORTED",
    `Unsupported workflow version ${JSON.stringify(version)}; this VibeFrame reads version ${WORKFLOW_VERSION}.`,
    `Write the file for version ${WORKFLOW_VERSION}, or update VibeFrame.`,
    { version },
  );
}

/** The refusal for a file that mixes workflow `operation` steps and legacy `action` steps. */
export function mixedFormat(): StructuredError {
  return workflowError(
    "WORKFLOW_MIXED_FORMAT",
    "The file mixes workflow steps (operation:) and legacy pipeline steps (action:); a file is one or the other.",
    "Give every step an operation (a workflow) or every step an action (a legacy pipeline).",
  );
}

export type LoadedWorkflow =
  | { ok: true; format: "workflow"; definition: Record<string, unknown>; path?: string }
  | { ok: true; format: "legacy"; reason: "not-yaml" | "no-steps" | "action-steps"; message?: string }
  | { ok: false; failure: StructuredError };

/**
 * Read a workflow from a file (`source` is its path, relative to
 * `options.cwd` or the process's working directory) or from text
 * (`{ text }`). A workflow comes back as its parsed definition, not yet
 * validated (see `validateWorkflow`); a legacy pipeline comes back as
 * `format: "legacy"` for the legacy loader to read; a mixed file, an
 * unsupported version, a missing file and YAML a workflow may not use
 * (custom tags) are refused.
 */
export async function loadWorkflow(source: string | { text: string; path?: string }, options: { cwd?: string } = {}): Promise<LoadedWorkflow> {
  let text: string;
  let path: string | undefined;
  if (typeof source === "string") {
    path = resolve(options.cwd ?? process.cwd(), source);
    if (!existsSync(path)) return { ok: false, failure: notFoundError(path) };
    text = await readFile(path, "utf-8");
  } else {
    text = source.text;
    path = source.path;
  }

  const doc = parseDocument(text, { schema: "core", merge: false, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) return { ok: true, format: "legacy", reason: "not-yaml", message: doc.errors[0].message };
  let parsed: unknown;
  try {
    parsed = doc.toJS({ maxAliasCount: MAX_ALIASES });
  } catch (error) {
    return { ok: true, format: "legacy", reason: "not-yaml", message: error instanceof Error ? error.message : String(error) };
  }

  const format = detectFormat(parsed);
  if (format === "mixed") return { ok: false, failure: mixedFormat() };
  if (format === "legacy") {
    const reason = isObject(parsed) && Array.isArray(parsed.steps) && parsed.steps.length > 0 ? "action-steps" : "no-steps";
    return { ok: true, format: "legacy", reason };
  }
  const definition = parsed as Record<string, unknown>;
  const version = checkVersion(definition.version);
  if (version) return { ok: false, failure: version };
  if (doc.warnings.length > 0) {
    return {
      ok: false,
      failure: workflowError("WORKFLOW_INVALID", `The workflow file uses YAML a workflow may not: ${doc.warnings[0].message}`, "Remove custom tags (!tag) from the file."),
    };
  }
  return { ok: true, format: "workflow", definition, ...(path ? { path } : {}) };
}

/**
 * The one execute path of the execution contract.
 *
 * A request is checked against its operation's capability descriptor
 * before anything runs: an unknown operation, an unknown or wrongly typed
 * parameter, a provider or model the descriptor does not list, a parameter
 * the chosen provider does not take, a missing input, or missing FFmpeg is
 * a structured error, and nothing is written. Past that point the request
 * runs, its outputs are hashed and validated, and a receipt is returned;
 * a provider failure or a failed check gives a receipt with status failed.
 *
 * File access is bounded before anything runs. An MCP caller (an agent)
 * may only read and write inside its workspace, absolute paths and
 * symlinks included; a CLI caller may name any absolute path, but a
 * relative output may not climb out of the working directory. An input
 * must be a media type the operation accepts by its magic bytes, not its
 * name, and an output that already exists is refused: operations never
 * replace a file.
 *
 * A paid image.generate goes through executeImageGenerate, which records
 * the take; the receipt links that take and copies its cost, so the cost is
 * recorded once. The mock provider and local operations record no take.
 *
 * The checks are prepareOperation; executeOperation runs what it returns.
 * An async operation (video.generate) passes the same checks but runs only
 * as a durable job, which builds its receipt with buildReceipt.
 */

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { findModel, modelLifecycle } from "@vibeframe/ai-providers";

import { executeImageGenerate } from "../commands/ai-image.js";
import { estimateImageCostUsd } from "../commands/_shared/image-cost.js";
import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { failureFromError, generalError, notFoundError, providerFailure, usageError, type StructuredError } from "../commands/output.js";
import { InputError, validateOutputPath } from "../commands/validate.js";
import { globalTakeStore, readTake, takeStoreFor } from "../takes/take.js";
import { hasControlChars } from "../utils/input-validation.js";
import { resolveProvider } from "../utils/provider-resolver.js";
import { artifactFor, detectFileMime, mimeForExtension, validateOutput, type ExpectedOutput } from "./artifacts.js";
import { IMAGE_OUTPUT_TYPES, MOCK_PROVIDER, getCapability, listCapabilities } from "./capabilities.js";
import {
  CONTRACT_VERSION,
  type Artifact,
  type CapabilityDescriptor,
  type ExecutionContext,
  type ExecutionRequest,
  type ExecutionResult,
  type OperationId,
  type ParametersSchema,
  type Receipt,
  type ReceiptCost,
  type ValidationCheck,
} from "./contract.js";
import { probeMedia, resizeMedia, thumbnailMedia } from "./local-media.js";
import { renderMockPng } from "./mock-image.js";
import { prepareVideoGenerate, type VideoGeneratePlan } from "./video-generate.js";

type Params = Record<string, unknown>;

/** What a run did: everything the receipt needs except the output records. */
export interface Outcome {
  provider: string | null;
  model: string | null;
  inputs: Artifact[];
  outputs: ExpectedOutput[];
  cost: ReceiptCost;
  takeId?: string;
  result?: Record<string, unknown>;
  /** Set when the run itself failed (provider error, FFmpeg error). */
  error?: Receipt["error"];
}

/** A checked request ready to run, a plan for an async operation's job, or the reason it was refused. */
type Prepared = { failure: StructuredError } | { run: () => Promise<Outcome> } | { plan: VideoGeneratePlan };

/**
 * A request checked against its capability descriptor, or the reason it
 * was refused (nothing ran, nothing was written). A sync operation comes
 * back ready to run; an async one comes back as the plan its durable job
 * submits.
 */
export type PreparedOperation =
  | { ok: false; failure: StructuredError }
  | { ok: true; mode: "sync"; descriptor: CapabilityDescriptor; params: Params; run: () => Promise<Outcome> }
  | { ok: true; mode: "async"; descriptor: CapabilityDescriptor; params: Params; plan: VideoGeneratePlan };

/** Nothing was billed: local work and the mock provider. The zero is exact, so it is verified. */
const NO_COST: ReceiptCost = { usd: 0, currency: "USD", basis: "none", verified: true };

export function newExecutionId(now: Date = new Date()): string {
  return `exec_${now.getTime().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function refuse(failure: StructuredError): Prepared {
  return { failure };
}

/** Check params against the descriptor's parameter schema. */
export function checkParameters(operation: string, schema: ParametersSchema, params: Params): StructuredError | undefined {
  const known = Object.keys(schema.properties);
  for (const [name, value] of Object.entries(params)) {
    const spec = schema.properties[name];
    if (!spec) {
      return usageError(`Unknown parameter "${name}" for ${operation}. Known parameters: ${known.join(", ")}.`);
    }
    if (value === undefined) continue;
    const typeOk =
      spec.type === "string" ? typeof value === "string" : spec.type === "integer" ? Number.isInteger(value) : typeof value === "number" && Number.isFinite(value);
    if (!typeOk) return usageError(`Parameter "${name}" of ${operation} must be ${spec.type === "integer" ? "an integer" : `a ${spec.type}`}.`);
    if (typeof value === "string") {
      if (hasControlChars(value)) return usageError(`Parameter "${name}" of ${operation} contains control characters.`);
      if (spec.minLength !== undefined && value.length < spec.minLength) return usageError(`Parameter "${name}" of ${operation} must not be empty.`);
      if (spec.enum && !spec.enum.includes(value)) return usageError(`Parameter "${name}" of ${operation} must be one of: ${spec.enum.join(", ")}; got "${value}".`);
      if (spec.pattern && !new RegExp(spec.pattern).test(value)) return usageError(`Parameter "${name}" of ${operation} must match ${spec.pattern}.`);
    }
    if (typeof value === "number") {
      if (spec.minimum !== undefined && value < spec.minimum) return usageError(`Parameter "${name}" of ${operation} must be at least ${spec.minimum}.`);
      if (spec.maximum !== undefined && value > spec.maximum) return usageError(`Parameter "${name}" of ${operation} must be at most ${spec.maximum}.`);
    }
  }
  const missing = schema.required.filter((name) => params[name] === undefined);
  if (missing.length > 0) return usageError(`${operation} requires parameter${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`);
  return undefined;
}

// ── file access ────────────────────────────────────────────────────────────

/** True when anything, a dangling symlink included, is at `path`. */
function occupied(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `path` with every symlink in its existing part resolved; the missing tail
 * is kept as written. Throws on a dangling symlink, whose target cannot be
 * checked.
 */
function realPathOf(path: string): string {
  const missing: string[] = [];
  let current = path;
  while (!occupied(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync(current), ...missing);
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolve a file parameter within the caller's bounds. MCP callers stay
 * inside ctx.cwd after symlinks are followed; CLI callers keep the CLI's
 * rule (validateOutputPath) for outputs and may read any input.
 */
export function resolveFileParam(name: string, value: string, ctx: ExecutionContext, role: "input" | "output"): { path: string } | { failure: StructuredError } {
  if ([...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    return { failure: usageError(`Parameter "${name}" contains control characters.`) };
  }
  const path = resolve(ctx.cwd, value);
  if (ctx.via === "mcp") {
    let inside: boolean;
    try {
      inside = isInside(realPathOf(path), realPathOf(ctx.cwd));
    } catch {
      inside = false;
    }
    if (!inside) {
      return { failure: usageError(`Parameter "${name}" points outside the workspace (${ctx.cwd}). Agents may only read and write files inside it.`) };
    }
    return { path };
  }
  if (role === "input") return { path };
  try {
    return { path: validateOutputPath(value, ctx.cwd) };
  } catch (error) {
    if (error instanceof InputError) return { failure: usageError(error.message) };
    throw error;
  }
}

/** Refuse an output that already exists: an operation never replaces a file. */
export function existingOutput(operation: string, raw: string, path: string): StructuredError | undefined {
  if (!occupied(path)) return undefined;
  return usageError(`${operation} will not overwrite ${raw}: the file already exists.`, "Choose a new output path, or remove the old file first.");
}

/** True when `mime` matches one of the descriptor's accepted types (`image/*` style wildcards allowed). */
function acceptsMime(accepted: readonly string[], mime: string): boolean {
  return accepted.some((type) => (type.endsWith("/*") ? mime.startsWith(type.slice(0, -1)) : type === mime));
}

// ── image.generate ─────────────────────────────────────────────────────────

function prepareImageGenerate(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Prepared {
  const provider = (params.provider as string | undefined) ?? resolveProvider("image")?.name ?? "gemini";
  const entry = descriptor.providers.find((p) => p.id === provider);
  if (!entry) {
    return refuse(usageError(`Provider "${provider}" is not listed for image.generate. Available: ${descriptor.providers.map((p) => p.id).join(", ")}.`));
  }
  for (const name of Object.keys(params)) {
    if (params[name] !== undefined && !entry.parameters.includes(name)) {
      return refuse(usageError(`Parameter "${name}" is not supported by provider "${provider}" for image.generate. Supported: ${entry.parameters.join(", ")}.`));
    }
  }
  const resolved = resolveFileParam("output", params.output as string, ctx, "output");
  if ("failure" in resolved) return refuse(resolved.failure);
  const output = resolved.path;
  const outputMime = mimeForExtension(output);
  if (!outputMime || !IMAGE_OUTPUT_TYPES.includes(outputMime)) {
    return refuse(usageError(`image.generate writes .png, .jpg, .jpeg, or .webp, not ${params.output as string}.`));
  }
  const exists = existingOutput("image.generate", params.output as string, output);
  if (exists) return refuse(exists);
  const prompt = params.prompt as string;

  if (entry.mock) {
    if (outputMime !== "image/png") return refuse(usageError(`The ${MOCK_PROVIDER} provider writes PNG; give an output ending in .png.`));
    const width = params.width as number | undefined;
    const height = params.height as number | undefined;
    if (width === undefined || height === undefined) return refuse(usageError(`The ${MOCK_PROVIDER} provider requires width and height.`));
    const seed = params.seed as number | undefined;
    return {
      run: async () => {
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, renderMockPng({ prompt, width, height, seed }), { flag: "wx" });
        return { provider: MOCK_PROVIDER, model: null, inputs: [], outputs: [{ path: output, mimeType: outputMime, width, height }], cost: NO_COST };
      },
    };
  }

  const asked = params.model as string | undefined;
  const spec = findModel(provider, "image", asked);
  if (!spec) {
    return refuse(usageError(`Model "${asked}" is not listed for provider "${provider}". Available: ${entry.models.map((m) => m.id).join(", ")}.`));
  }
  const lifecycle = modelLifecycle(spec);
  if (lifecycle.state === "retired") return refuse(usageError(lifecycle.message));

  const size = params.size as string | undefined;
  const sized = size?.match(/^(\d+)x(\d+)$/);
  return {
    run: async () => {
      const result = await executeImageGenerate({
        prompt,
        provider,
        output,
        model: asked,
        ratio: params.ratio as string | undefined,
        size,
        quality: params.quality as string | undefined,
        resolution: params.resolution as string | undefined,
        take: { via: ctx.via, command: ctx.via === "mcp" ? "operation_execute" : "operation execute", cwd: ctx.cwd },
      });
      const model = result.model ?? spec.id;
      const cost = await imageCost(result, provider, model, ctx.cwd, params);
      return {
        provider,
        model,
        inputs: [],
        outputs: result.success
          ? [{ path: result.outputPath ?? output, mimeType: outputMime, ...(sized ? { width: Number(sized[1]), height: Number(sized[2]) } : {}) }]
          : [],
        cost,
        ...(result.takeId ? { takeId: result.takeId } : {}),
        ...(result.success
          ? {}
          : {
              error: {
                code: providerFailure(result.error ?? "Image generation failed", result.errorKind).code,
                message: result.error ?? "Image generation failed",
                ...(result.errorKind ? { kind: result.errorKind } : {}),
              },
            }),
      };
    },
  };
}

/** The receipt cost of a real image run: the take's figure, else the catalog estimate when takes are off. */
async function imageCost(
  result: { success: boolean; takeId?: string },
  provider: string,
  model: string,
  cwd: string,
  params: Params,
): Promise<ReceiptCost> {
  if (result.takeId) {
    const found = await readTake(result.takeId, [takeStoreFor(cwd), globalTakeStore()]);
    if (found) {
      const basis = found.take.cost.basis;
      return { usd: found.take.cost.usd, currency: "USD", basis, verified: basis === "reported" || basis === "metered" };
    }
  }
  if (!result.success) return { usd: 0, currency: "USD", basis: "none", verified: false };
  const estimate = estimateImageCostUsd(provider, model, 1, params.resolution as string | undefined, params.size as string | undefined);
  return { usd: estimate.costUsd, currency: "USD", basis: estimate.basis, verified: false };
}

// ── local media ────────────────────────────────────────────────────────────

const FFMPEG_MISSING = () =>
  generalError("FFmpeg not found", "Install with: brew install ffmpeg (macOS) or apt install ffmpeg (Linux). Run `vibe doctor` for details.");

/**
 * The checks every local operation shares: the input is within bounds,
 * exists, is a type the operation accepts by its magic bytes, and FFmpeg
 * is installed.
 */
async function prepareInput(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<{ input: string; mime: string } | { failure: StructuredError }> {
  const resolved = resolveFileParam("input", params.input as string, ctx, "input");
  if ("failure" in resolved) return resolved;
  const input = resolved.path;
  if (!existsSync(input)) return { failure: notFoundError(params.input as string) };
  const mime = await detectFileMime(input);
  if (!acceptsMime(descriptor.inputMediaTypes, mime)) {
    return {
      failure: usageError(
        `${descriptor.operation} cannot read ${params.input as string}: its content is ${mime}, not one of ${descriptor.inputMediaTypes.join(", ")}.`,
        "The type comes from the file's leading bytes, not its name.",
      ),
    };
  }
  if (!ffmpegToolsAvailable()) return { failure: FFMPEG_MISSING() };
  return { input, mime };
}

function prepareOutput(operation: string, params: Params, ctx: ExecutionContext, input: string, allowed: readonly string[]): { output: string; mime: string } | { failure: StructuredError } {
  const resolved = resolveFileParam("output", params.output as string, ctx, "output");
  if ("failure" in resolved) return resolved;
  const output = resolved.path;
  const mime = mimeForExtension(output);
  if (!mime || !allowed.includes(mime)) return { failure: usageError(`${operation} cannot write ${params.output as string}: unsupported output type.`) };
  if (output === input) return { failure: usageError(`${operation} needs an output different from its input.`) };
  const exists = existingOutput(operation, params.output as string, output);
  if (exists) return { failure: exists };
  return { output, mime };
}

async function runLocal(label: string, step: () => Promise<void>): Promise<Receipt["error"] | undefined> {
  try {
    await step();
    return undefined;
  } catch (error) {
    return { code: "EXECUTION_FAILED", message: `${label} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Run a local step that writes one file of a known type and size from `input`. */
async function runToOutput(
  input: string,
  target: { output: string; mime: string; width: number; height: number },
  label: string,
  step: () => Promise<void>,
): Promise<Outcome> {
  const inputs = [await artifactFor(input, "input")];
  await mkdir(dirname(target.output), { recursive: true });
  const error = await runLocal(label, step);
  return {
    provider: null,
    model: null,
    inputs,
    outputs: error ? [] : [{ path: target.output, mimeType: target.mime, width: target.width, height: target.height }],
    cost: NO_COST,
    ...(error ? { error } : {}),
  };
}

async function prepareResize(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<Prepared> {
  const checked = await prepareInput(descriptor, params, ctx);
  if ("failure" in checked) return checked;
  const target = prepareOutput("media.resize", params, ctx, checked.input, descriptor.outputMediaTypes);
  if ("failure" in target) return target;
  const width = params.width as number;
  const height = params.height as number;
  return {
    run: () =>
      runToOutput(checked.input, { ...target, width, height }, "FFmpeg resize", () => resizeMedia(checked.input, target.output, width, height, target.mime)),
  };
}

async function prepareThumbnail(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<Prepared> {
  const checked = await prepareInput(descriptor, params, ctx);
  if ("failure" in checked) return checked;
  const target = prepareOutput("media.thumbnail", params, ctx, checked.input, descriptor.outputMediaTypes);
  if ("failure" in target) return target;
  const width = params.width as number;
  const height = params.height as number;
  const time = params.time as number | undefined;
  if (time !== undefined && checked.mime.startsWith("image/")) {
    return refuse(usageError('Parameter "time" of media.thumbnail applies to video inputs only.'));
  }
  return {
    run: () =>
      runToOutput(checked.input, { ...target, width, height }, "FFmpeg thumbnail", () => thumbnailMedia(checked.input, target.output, width, height, time)),
  };
}

async function prepareInspect(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<Prepared> {
  const checked = await prepareInput(descriptor, params, ctx);
  if ("failure" in checked) return checked;
  return {
    run: async () => {
      const inputs = [await artifactFor(checked.input, "input")];
      let result: Record<string, unknown> | undefined;
      const error = await runLocal("ffprobe", async () => {
        result = await probeMedia(checked.input);
      });
      return { provider: null, model: null, inputs, outputs: [], cost: NO_COST, ...(result ? { result } : {}), ...(error ? { error } : {}) };
    },
  };
}

const HANDLERS: Record<OperationId, (descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext) => Prepared | Promise<Prepared>> = {
  "image.generate": prepareImageGenerate,
  "media.resize": prepareResize,
  "media.thumbnail": prepareThumbnail,
  "media.inspect": prepareInspect,
  // Called through a closure: video-generate.ts imports this module's path
  // checks, so its export may not be bound yet while this module loads.
  "video.generate": (descriptor, params, ctx) => prepareVideoGenerate(descriptor, params, ctx),
};

// ── receipt ────────────────────────────────────────────────────────────────

/**
 * The receipt of a run: its outputs are hashed and technically validated
 * here, and any failed check fails the receipt. A durable job passes its
 * id, which the receipt records.
 */
export async function buildReceipt(
  descriptor: CapabilityDescriptor,
  params: Params,
  outcome: Outcome,
  startedAt: Date,
  executionId: string,
  options: { jobId?: string } = {},
): Promise<Receipt> {
  const outputs: Artifact[] = [];
  const checks: ValidationCheck[] = [];
  if (!outcome.error) {
    for (const expected of outcome.outputs) {
      const validated = await validateOutput(expected);
      checks.push(...validated.checks);
      if (validated.artifact) outputs.push(validated.artifact);
    }
  }
  const failedChecks = checks.filter((check) => check.status === "failed");
  const error: Receipt["error"] =
    outcome.error ??
    (failedChecks.length > 0
      ? {
          code: "VALIDATION_FAILED",
          message: `Output failed technical validation: ${failedChecks.map((c) => `${c.name} (expected ${c.expected ?? "-"}, got ${c.actual ?? "-"})`).join("; ")}.`,
        }
      : undefined);
  const finishedAt = new Date();
  return {
    schemaVersion: CONTRACT_VERSION,
    executionId,
    operation: descriptor.operation,
    status: error ? "failed" : "completed",
    request: params,
    provider: outcome.provider,
    model: outcome.model,
    inputs: outcome.inputs,
    outputs,
    timing: { startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), durationMs: finishedAt.getTime() - startedAt.getTime() },
    cost: outcome.cost,
    validation: {
      technical: { status: checks.length === 0 ? "skipped" : failedChecks.length > 0 ? "failed" : "passed", checks },
      semantic: { status: "not-performed" },
    },
    ...(outcome.result ? { result: outcome.result } : {}),
    ...(outcome.takeId ? { takeId: outcome.takeId } : {}),
    ...(options.jobId ? { jobId: options.jobId } : {}),
    ...(error ? { error } : {}),
  };
}

/** The structured error for an operation id no capability describes. */
export function unknownOperation(operation: string): StructuredError {
  return usageError(
    `Unknown operation "${operation}". Available: ${listCapabilities().map((c) => c.operation).join(", ")}.`,
    "Run `vibe capability list --json` for every operation and its parameters.",
  );
}

/**
 * The structured error for a run whose receipt failed: a provider failure
 * keeps its error kind, anything else is a general error. The receipt rides
 * along in `data.receipt`, so a caller still sees what ran and what it cost.
 */
export function receiptFailure(receipt: Receipt): StructuredError {
  const message = receipt.error?.message ?? `${receipt.operation} failed`;
  const base = receipt.error?.kind ? providerFailure(message, receipt.error.kind) : generalError(message);
  return { ...base, data: { receipt } };
}

/**
 * Check one request against the contract without running it: the contract
 * version, the operation, the params against the descriptor's schema, and
 * the operation's own checks (provider, model, paths, inputs, FFmpeg, key).
 * `{ ok: false }` is the refusal `executeOperation` would return for the
 * same request; nothing ran and nothing was written.
 */
export async function prepareOperation(request: ExecutionRequest, ctx: ExecutionContext): Promise<PreparedOperation> {
  if (request.schemaVersion !== undefined && request.schemaVersion !== CONTRACT_VERSION) {
    return { ok: false, failure: usageError(`Unsupported execution contract version "${String(request.schemaVersion)}"; this VibeFrame speaks "${CONTRACT_VERSION}".`) };
  }
  const descriptor = getCapability(request.operation);
  if (!descriptor) return { ok: false, failure: unknownOperation(request.operation) };
  const params = request.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, failure: usageError(`The params of ${descriptor.operation} must be a JSON object.`) };
  }
  const invalid = checkParameters(descriptor.operation, descriptor.parameters, params);
  if (invalid) return { ok: false, failure: invalid };

  const prepared = await HANDLERS[descriptor.operation](descriptor, params, ctx);
  if ("failure" in prepared) return { ok: false, failure: prepared.failure };
  if ("plan" in prepared) return { ok: true, mode: "async", descriptor, params, plan: prepared.plan };
  return { ok: true, mode: "sync", descriptor, params, run: prepared.run };
}

/** The refusal for running an async operation outside a durable job. */
export function asyncOnly(operation: string): StructuredError {
  return usageError(
    `${operation} is asynchronous: the provider finishes it minutes later, so it runs only as a durable job, not through operation execute.`,
    `Submit it as a job: vibe job submit ${operation} --params '<json>'.`,
  );
}

/**
 * Run one request through the contract. `{ ok: false }` means it was
 * refused and nothing ran; `{ ok: true }` carries the receipt of a run,
 * whose status says whether it succeeded. An async operation is refused
 * before its params are checked: it runs only as a durable job, so the
 * first thing its caller needs to hear is where to send it.
 */
export async function executeOperation(request: ExecutionRequest, ctx: ExecutionContext): Promise<ExecutionResult> {
  if (getCapability(request.operation)?.executionMode === "async") return { ok: false, failure: asyncOnly(request.operation) };
  const prepared = await prepareOperation(request, ctx);
  if (!prepared.ok) return { ok: false, failure: prepared.failure };
  if (prepared.mode === "async") return { ok: false, failure: asyncOnly(prepared.descriptor.operation) };
  const { descriptor, params } = prepared;

  const startedAt = new Date();
  const executionId = newExecutionId(startedAt);
  let outcome: Outcome;
  try {
    outcome = await prepared.run();
  } catch (error) {
    // A missing key (ApiKeyError) and other refusals before the provider was reached.
    return { ok: false, failure: failureFromError(error, `${descriptor.operation} failed`) };
  }
  return { ok: true, receipt: await buildReceipt(descriptor, params, outcome, startedAt, executionId) };
}

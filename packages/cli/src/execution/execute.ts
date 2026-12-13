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
 * symlinks included; an HTTP caller only inside its job workspace, the
 * artifact store (inputs only) and the runtime's allowed roots, else
 * PATH_NOT_ALLOWED; a CLI caller may name any absolute path, but a
 * relative output may not climb out of the working directory. An input
 * must be a media type the operation accepts by its magic bytes, not its
 * name, and an output that already exists is refused: operations never
 * replace a file.
 *
 * A paid image.generate goes through executeImageGenerate, which records
 * the take; the receipt links that take and copies its cost, so the cost is
 * recorded once. The mock provider and local operations record no take.
 *
 * The execution policy (`<stateDir>/policy.json`) is enforced here and
 * only here: once the provider and model are resolved, and before any key
 * is resolved or any path is checked, the request's catalog estimate goes
 * to evaluatePolicy, so every surface (CLI, MCP, a direct call, a job) gets
 * the same refusal before any provider request.
 *
 * The checks are prepareOperation; executeOperation runs what it returns.
 * An async operation (video.generate) passes the same checks but runs only
 * as a durable job, which builds its receipt with buildReceipt. Its mock
 * provider runs locally and synchronously (executionModeOf says so), so
 * a job runs it like any sync operation, and so may executeOperation.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { findModel, modelLifecycle } from "@vibeframe/ai-providers";

import { executeImageGenerate } from "../commands/ai-image.js";
import { estimateImageCostUsd } from "../commands/_shared/image-cost.js";
import { IMAGE_PROVIDER_ENV, IMAGE_PROVIDER_LABELS } from "../commands/_shared/image-jobs.js";
import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { failureFromError, generalError, httpApiError, notFoundError, policyError, providerFailure, usageError, type StructuredError } from "../commands/output.js";
import { InputError, validateOutputPath } from "../commands/validate.js";
import { artifactsDir, resolveStateDir } from "../jobs/paths.js";
import type { CostEstimate, PolicyDecision, Reservation } from "../policy/accounting.js";
import { formatUsd, fromEstimatorUsd } from "../policy/money.js";
import { evaluatePolicy, isLocalRequest, loadPolicy, type ExecutionPolicy } from "../policy/policy.js";
import { globalTakeStore, readTake, takeStoreFor } from "../takes/take.js";
import { resolveWorkspaceApiKey } from "../utils/api-key.js";
import { hasControlChars } from "../utils/input-validation.js";
import { occupied, staysInside } from "../utils/path-confine.js";
import { resolveProvider } from "../utils/provider-resolver.js";
import { artifactFor, detectFileMime, mimeForExtension, validateOutput, type ExpectedOutput } from "./artifacts.js";
import { IMAGE_OUTPUT_TYPES, MOCK_PROVIDER, executionModeOf, getCapability, listCapabilities } from "./capabilities.js";
import {
  CONTRACT_VERSION,
  type Artifact,
  type CallerContext,
  type CapabilityDescriptor,
  type ExecutionContext,
  type ExecutionMode,
  type ExecutionRequest,
  type ExecutionResult,
  type Location,
  type OperationId,
  type ParametersSchema,
  type ProviderDescriptor,
  type Receipt,
  type ReceiptAccounting,
  type ReceiptCost,
  type ValidationCheck,
} from "./contract.js";
import { evenSize, probeMedia, resizeMedia, thumbnailMedia, transcodeMedia } from "./local-media.js";
import { renderMockPng } from "./mock-image.js";
import { MOCK_VIDEO_DEFAULT_DURATION_SEC, renderMockVideo } from "./mock-video.js";
import { estimateFor } from "./estimate.js";
import { checkVideoImage, planVideoGenerate, resolveVideoTarget, type VideoGeneratePlan, type VideoTarget } from "./video-generate.js";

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

/** An image.generate target: the mock provider has no model, a real one a catalog model. */
type ImageTarget =
  | { kind: "image"; provider: string; model: null; location: Location; mock: true }
  | { kind: "image"; provider: string; model: string; location: Location; mock: false };

/** A video.generate request on the mock provider: no model, runs here. */
type MockVideoTarget = { kind: "mock-video"; provider: string; model: null; location: Location; mock: true };

/**
 * What a request runs on, resolved from its descriptor before any key is
 * resolved or any file is touched: the policy decides on this.
 */
type OperationTarget =
  | {
      kind: "local";
      provider: null;
      model: null;
      location: Location;
      mock: false;
      prepare: (descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext) => Promise<Prepared>;
    }
  | ImageTarget
  | MockVideoTarget
  | { kind: "video"; provider: string; model: string; location: Location; mock: false; video: VideoTarget };

/** The policy side of a prepared request: what it is expected to cost, and what the policy decided. */
interface Assessment {
  provider: string | null;
  model: string | null;
  location: Location;
  estimate: CostEstimate;
  decision: PolicyDecision;
  /** The policy in force; null when none is configured (or it could not be read and the request is local). */
  policy: ExecutionPolicy | null;
}

/**
 * A request checked against its capability descriptor and the policy, or
 * the reason it was refused (nothing ran, nothing was written). A sync
 * operation comes back ready to run; an async one comes back as the plan
 * its durable job submits.
 */
export type PreparedOperation =
  | { ok: false; failure: StructuredError }
  | ({ ok: true; mode: "sync"; descriptor: CapabilityDescriptor; params: Params; run: () => Promise<Outcome> } & Assessment)
  | ({ ok: true; mode: "async"; descriptor: CapabilityDescriptor; params: Params; plan: VideoGeneratePlan } & Assessment);

/** Nothing was billed: local work and the mock provider. The zero is exact, so it is verified. */
const NO_COST: ReceiptCost = { usd: 0, currency: "USD", basis: "none", verified: true };

export function newExecutionId(now: Date = new Date()): string {
  return `exec_${now.getTime().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function refuse(failure: StructuredError): { failure: StructuredError } {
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

/**
 * The directory an `http` caller's file at `path` stays inside, symlinks
 * followed: the job workspace (ctx.cwd), for an input the artifact store,
 * or one of ctx.allowedRoots. Undefined when it stays inside none of them.
 */
export function httpRootOf(path: string, ctx: ExecutionContext, role: "input" | "output"): string | undefined {
  const roots = [ctx.cwd, ...(role === "input" ? [artifactsDir(ctx.stateDir ?? resolveStateDir())] : []), ...(ctx.allowedRoots ?? [])];
  return roots.find((root) => staysInside(path, root));
}

/**
 * The directory a write to `path` must stay inside right up to the write:
 * the workspace for an MCP caller, the matching root for an HTTP caller,
 * none for the CLI. An HTTP output outside every root (it moved since it
 * was checked) gets the workspace, so the confined write refuses it.
 */
export function writeRootOf(path: string, ctx: ExecutionContext): string | undefined {
  if (ctx.via === "mcp") return ctx.cwd;
  if (ctx.via === "http") return httpRootOf(path, ctx, "output") ?? ctx.cwd;
  return undefined;
}

/** The command a take records for a request from `via`. */
export function takeCommandFor(via: ExecutionContext["via"], cli: string, mcp: string): string {
  return via === "http" ? "POST /v1/jobs" : via === "mcp" ? mcp : cli;
}

/**
 * Resolve a file parameter within the caller's bounds. MCP callers stay
 * inside ctx.cwd after symlinks are followed; HTTP callers stay inside a
 * root of httpRootOf, checked before anything is read; CLI callers keep
 * the CLI's rule (validateOutputPath) for outputs and may read any input.
 */
export function resolveFileParam(name: string, value: string, ctx: ExecutionContext, role: "input" | "output"): { path: string } | { failure: StructuredError } {
  if ([...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    return { failure: usageError(`Parameter "${name}" contains control characters.`) };
  }
  const path = resolve(ctx.cwd, value);
  if (ctx.via === "http") {
    if (httpRootOf(path, ctx, role) === undefined) {
      return {
        failure: httpApiError(
          "PATH_NOT_ALLOWED",
          `Parameter "${name}" points outside the job workspace${role === "input" ? ", the artifact store" : ""} and the runtime's allowed roots; nothing was read or written.`,
          "Upload the file as an artifact and pass its path, or start the runtime with --api-allow-root for the directory.",
          { parameter: name, path },
        ),
      };
    }
    return { path };
  }
  if (ctx.via === "mcp") {
    if (!staysInside(path, ctx.cwd)) {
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

/**
 * The provider and model of an image.generate request, checked against the
 * descriptor and the catalog: a listed provider, parameters it takes, and
 * (for a real provider) a catalog model that is not retired. No key, no file.
 */
function resolveImageTarget(descriptor: CapabilityDescriptor, params: Params): { failure: StructuredError } | { target: OperationTarget } {
  const provider = (params.provider as string | undefined) ?? resolveProvider("image")?.name ?? "gemini";
  const entry = descriptor.providers.find((p) => p.id === provider);
  if (!entry) {
    return refuse(usageError(`Provider "${provider}" is not listed for image.generate. Available: ${descriptor.providers.map((p) => p.id).join(", ")}.`));
  }
  const unsupported = unsupportedParameter(descriptor, entry, params);
  if (unsupported) return refuse(unsupported);
  if (entry.mock) return { target: { kind: "image", provider, model: null, location: entry.location, mock: true } };

  const asked = params.model as string | undefined;
  const spec = findModel(provider, "image", asked);
  if (!spec) {
    return refuse(usageError(`Model "${asked}" is not listed for provider "${provider}". Available: ${entry.models.map((m) => m.id).join(", ")}.`));
  }
  const lifecycle = modelLifecycle(spec);
  if (lifecycle.state === "retired") return refuse(usageError(lifecycle.message));
  return { target: { kind: "image", provider, model: spec.id, location: entry.location, mock: false } };
}

/** The refusal for a parameter the provider `entry` does not take, if the request sets one. */
function unsupportedParameter(descriptor: CapabilityDescriptor, entry: ProviderDescriptor, params: Params): StructuredError | undefined {
  for (const name of Object.keys(params)) {
    if (params[name] !== undefined && !entry.parameters.includes(name)) {
      return usageError(`Parameter "${name}" is not supported by provider "${entry.id}" for ${descriptor.operation}. Supported: ${entry.parameters.join(", ")}.`);
    }
  }
  return undefined;
}

function prepareImageGenerate(target: ImageTarget, params: Params, ctx: ExecutionContext): Prepared {
  const provider = target.provider;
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

  if (target.mock) {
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
  const catalogModel = target.model;
  const size = params.size as string | undefined;
  const sized = size?.match(/^(\d+)x(\d+)$/);
  const writeRoot = writeRootOf(output, ctx);
  return {
    run: async () => {
      // The workspace's own key, and a write that re-checks the bounds and never replaces a file.
      const apiKey = await resolveWorkspaceApiKey(IMAGE_PROVIDER_ENV[provider], IMAGE_PROVIDER_LABELS[provider] ?? provider, ctx.cwd);
      const result = await executeImageGenerate({
        prompt,
        apiKey,
        write: { exclusive: true, ...(writeRoot !== undefined ? { confineTo: writeRoot } : {}) },
        provider,
        output,
        model: asked,
        ratio: params.ratio as string | undefined,
        size,
        quality: params.quality as string | undefined,
        resolution: params.resolution as string | undefined,
        take: { via: ctx.via, command: takeCommandFor(ctx.via, "operation execute", "operation_execute"), cwd: ctx.cwd },
      });
      const model = result.model ?? catalogModel;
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

type Size = { width: number; height: number };

/**
 * Run a local step that writes one file of a known type from `input`. Its
 * size is the target's, else what `sizeOf` derives from the input's
 * record, else not promised (the output is still probed for its record).
 */
async function runToOutput(
  input: string,
  target: { output: string; mime: string; width?: number; height?: number },
  label: string,
  step: (size: Size | undefined) => Promise<void>,
  sizeOf?: (input: Artifact) => Size | undefined,
): Promise<Outcome> {
  const inputs = [await artifactFor(input, "input")];
  const size = target.width !== undefined && target.height !== undefined ? { width: target.width, height: target.height } : sizeOf?.(inputs[0]);
  await mkdir(dirname(target.output), { recursive: true });
  const error = await runLocal(label, () => step(size));
  return {
    provider: null,
    model: null,
    inputs,
    outputs: error ? [] : [{ path: target.output, mimeType: target.mime, ...(size ?? {}) }],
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

async function prepareTranscode(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<Prepared> {
  const checked = await prepareInput(descriptor, params, ctx);
  if ("failure" in checked) return checked;
  const target = prepareOutput("media.transcode", params, ctx, checked.input, descriptor.outputMediaTypes);
  if ("failure" in target) return target;
  // No size is promised: FFmpeg applies a rotated source's display matrix, so the output may be the input's size turned.
  return { run: () => runToOutput(checked.input, target, "FFmpeg transcode", () => transcodeMedia(checked.input, target.output)) };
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

// ── video.generate with the mock provider ─────────────────────────────────

/** A video.generate request named the mock provider: only the parameters it takes. */
function resolveMockVideoTarget(descriptor: CapabilityDescriptor, params: Params): { failure: StructuredError } | { target: OperationTarget } {
  const entry = descriptor.providers.find((p) => p.id === MOCK_PROVIDER && p.mock);
  if (!entry) return refuse(usageError(`Provider "${MOCK_PROVIDER}" is not listed for ${descriptor.operation}.`));
  const unsupported = unsupportedParameter(descriptor, entry, params);
  if (unsupported) return refuse(unsupported);
  return { target: { kind: "mock-video", provider: MOCK_PROVIDER, model: null, location: entry.location, mock: true } };
}

/**
 * The mock video provider: the image (in bounds, present, an image by its
 * content) held still for `duration` seconds, written as H.264 to the
 * output (in bounds, .mp4 or .mov, not taken). Free, keyless, and local.
 */
async function prepareMockVideo(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext): Promise<Prepared> {
  if (params.image === undefined || params.output === undefined) {
    return refuse(usageError(`The ${MOCK_PROVIDER} provider of video.generate requires image and output.`, "Give an image to animate and an output ending in .mp4 or .mov."));
  }
  const image = await checkVideoImage(params.image as string, ctx);
  if ("failure" in image) return image;
  if (!ffmpegToolsAvailable()) return refuse(FFMPEG_MISSING());
  const target = prepareOutput("video.generate", params, ctx, image.path, descriptor.outputMediaTypes);
  if ("failure" in target) return target;
  const duration = (params.duration as number | undefined) ?? MOCK_VIDEO_DEFAULT_DURATION_SEC;
  return {
    run: async () => {
      const outcome = await runToOutput(
        image.path,
        target,
        "FFmpeg mock video",
        (size) => renderMockVideo({ image: image.path, output: target.output, duration, ...(size ? { size } : {}) }),
        (input) => (input.width !== undefined && input.height !== undefined ? evenSize(input.width, input.height) : undefined),
      );
      return { ...outcome, provider: MOCK_PROVIDER };
    },
  };
}

/** Resolve what a request runs on (provider, model, location) without a key or a file. */
function resolveTarget(descriptor: CapabilityDescriptor, params: Params): { failure: StructuredError } | { target: OperationTarget } {
  switch (descriptor.operation) {
    case "image.generate":
      return resolveImageTarget(descriptor, params);
    case "video.generate": {
      if (params.provider === MOCK_PROVIDER) return resolveMockVideoTarget(descriptor, params);
      const resolved = resolveVideoTarget(descriptor, params);
      if ("failure" in resolved) return resolved;
      const location = descriptor.providers.find((p) => p.id === resolved.target.provider)?.location ?? descriptor.location;
      return {
        target: { kind: "video", provider: resolved.target.provider, model: resolved.target.model, location, mock: false, video: resolved.target },
      };
    }
    case "media.resize":
      return { target: { kind: "local", provider: null, model: null, location: descriptor.location, mock: false, prepare: prepareResize } };
    case "media.thumbnail":
      return { target: { kind: "local", provider: null, model: null, location: descriptor.location, mock: false, prepare: prepareThumbnail } };
    case "media.inspect":
      return { target: { kind: "local", provider: null, model: null, location: descriptor.location, mock: false, prepare: prepareInspect } };
    case "media.transcode":
      return { target: { kind: "local", provider: null, model: null, location: descriptor.location, mock: false, prepare: prepareTranscode } };
  }
}

/** The operation's own checks (paths, inputs, FFmpeg, key) on a resolved target, then what runs. */
function prepareTarget(descriptor: CapabilityDescriptor, params: Params, ctx: ExecutionContext, target: OperationTarget): Prepared | Promise<Prepared> {
  switch (target.kind) {
    case "image":
      return prepareImageGenerate(target, params, ctx);
    case "video":
      return planVideoGenerate(target.video, params, ctx);
    case "mock-video":
      return prepareMockVideo(descriptor, params, ctx);
    case "local":
      return target.prepare(descriptor, params, ctx);
  }
}

// ── receipt ────────────────────────────────────────────────────────────────

/**
 * The receipt of a run: its outputs are hashed and technically validated
 * here, and any failed check fails the receipt. A durable job passes its
 * id, its caller context and the runtime's id, and a run under the policy
 * its accounting; the receipt records them.
 */
export async function buildReceipt(
  descriptor: CapabilityDescriptor,
  params: Params,
  outcome: Outcome,
  startedAt: Date,
  executionId: string,
  options: { jobId?: string; caller?: CallerContext; runtimeId?: string; accounting?: ReceiptAccounting } = {},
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
    ...(options.caller ? { caller: { ...options.caller } } : {}),
    ...(options.runtimeId ? { runtime: { id: options.runtimeId } } : {}),
    ...(options.accounting ? { accounting: options.accounting } : {}),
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

// ── policy ─────────────────────────────────────────────────────────────────

/** The checks every entry point shares before the policy: the contract version, the operation, and the params against its schema. */
function checkRequest(request: ExecutionRequest): { failure: StructuredError } | { descriptor: CapabilityDescriptor; params: Params } {
  if (request.schemaVersion !== undefined && request.schemaVersion !== CONTRACT_VERSION) {
    return refuse(usageError(`Unsupported execution contract version "${String(request.schemaVersion)}"; this VibeFrame speaks "${CONTRACT_VERSION}".`));
  }
  const descriptor = getCapability(request.operation);
  if (!descriptor) return refuse(unknownOperation(request.operation));
  const params = request.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return refuse(usageError(`The params of ${descriptor.operation} must be a JSON object.`));
  }
  const invalid = checkParameters(descriptor.operation, descriptor.parameters, params);
  if (invalid) return refuse(invalid);
  return { descriptor, params };
}

/** A checked request, its target and estimate, and the policy's verdict on it (a decision, or the refusal). */
interface Assessed {
  descriptor: CapabilityDescriptor;
  params: Params;
  target: OperationTarget;
  estimate: CostEstimate;
  policy: ExecutionPolicy | null;
  verdict: { ok: true; decision: PolicyDecision } | { ok: false; failure: StructuredError };
}

/** The decision for a request no policy restricts. */
const NO_POLICY: PolicyDecision = { outcome: "allowed", rules: [] };

/**
 * Check a request up to the policy and decide on it: the contract checks,
 * the provider and model, the catalog estimate, and the policy of the
 * context's state directory. Resolves no key and touches no file but the
 * policy. A policy that cannot be read refuses only paid remote work; local
 * work and the mock provider go on as if there were no policy.
 */
/** The rules that depend on the price, which an estimator's refusal leaves undecided. */
const COST_RULES = new Set(["unknown_cost", "approval_threshold"]);

function policyRequest(operation: string, target: OperationTarget, estimate: CostEstimate, ctx: ExecutionContext) {
  return {
    operation,
    provider: target.provider,
    model: target.model,
    location: target.location,
    mock: target.mock,
    estimate,
    ...(ctx.attempts !== undefined ? { attempts: ctx.attempts } : {}),
  };
}

async function assess(request: ExecutionRequest, ctx: ExecutionContext): Promise<{ failure: StructuredError } | Assessed> {
  const checked = checkRequest(request);
  if ("failure" in checked) return checked;
  const { descriptor, params } = checked;
  const resolved = resolveTarget(descriptor, params);
  if ("failure" in resolved) return resolved;
  const target = resolved.target;

  const loaded = loadPolicy(ctx.stateDir ?? resolveStateDir());
  let estimate: CostEstimate;
  try {
    estimate = await estimateFor(descriptor, target.provider, target.model, params);
  } catch (error) {
    // A provider that meters its submissions refuses a request it cannot take,
    // unless the policy refuses it first on what does not depend on a price.
    if (loaded.ok) {
      const unpriced = evaluatePolicy(loaded.policy, policyRequest(descriptor.operation, target, { status: "unknown", basis: "none", source: "estimator" }, ctx));
      if (!unpriced.ok && !COST_RULES.has(String(unpriced.failure.data?.rule))) return refuse(unpriced.failure);
    }
    return refuse(failureFromError(error, `${descriptor.operation} refused`));
  }


  if (!loaded.ok) {
    const verdict = isLocalRequest(target) ? ({ ok: true, decision: NO_POLICY } as const) : ({ ok: false, failure: loaded.failure } as const);
    return { descriptor, params, target, estimate, policy: null, verdict };
  }
  const verdict = evaluatePolicy(loaded.policy, policyRequest(descriptor.operation, target, estimate, ctx));
  return {
    descriptor,
    params,
    target,
    estimate,
    policy: loaded.policy,
    verdict: verdict.ok ? { ok: true, decision: verdict.decision } : { ok: false, failure: verdict.failure },
  };
}

/**
 * Check one request against the contract and the policy without running
 * it: the contract version, the operation, the params against the
 * descriptor's schema, the provider and model, the policy (on the catalog
 * estimate, before any key is resolved or any path is checked), and then
 * the operation's own checks (paths, inputs, FFmpeg, key). `{ ok: false }`
 * is the refusal `executeOperation` would return for the same request;
 * nothing ran and nothing was written.
 */
export async function prepareOperation(request: ExecutionRequest, ctx: ExecutionContext): Promise<PreparedOperation> {
  const assessed = await assess(request, ctx);
  if ("failure" in assessed) return { ok: false, failure: assessed.failure };
  if (!assessed.verdict.ok) return { ok: false, failure: assessed.verdict.failure };
  const { descriptor, params, target, estimate, policy } = assessed;
  const assessment: Assessment = {
    provider: target.provider,
    model: target.model,
    location: target.location,
    estimate,
    decision: assessed.verdict.decision,
    policy,
  };

  const prepared = await prepareTarget(descriptor, params, ctx, target);
  if ("failure" in prepared) return { ok: false, failure: prepared.failure };
  if ("plan" in prepared) return { ok: true, mode: "async", descriptor, params, plan: prepared.plan, ...assessment };
  return { ok: true, mode: "sync", descriptor, params, run: prepared.run, ...assessment };
}

/** The refusal for running an async operation outside a durable job. */
export function asyncOnly(operation: string): StructuredError {
  return usageError(
    `${operation} is asynchronous: the provider finishes it minutes later, so it runs only as a durable job, not through operation execute.`,
    `Submit it as a job: vibe job submit ${operation} --params '<json>'.`,
  );
}

const SUBMIT_AS_JOB = (operation: string) => `Submit it as a job, which can wait for approval and reserve budget: vibe job submit ${operation} --params '<json>'.`;

/**
 * What only a durable job may do, refused for a sync run outside one: a
 * request the policy holds for approval (`APPROVAL_REQUIRED`), and paid
 * remote work under a shared spend limit (`POLICY_DENIED`, rule
 * `budget_requires_job`), because only the runtime writes the budget ledger.
 */
function syncGate(prepared: Extract<PreparedOperation, { ok: true }>): StructuredError | undefined {
  const operation = prepared.descriptor.operation;
  if (prepared.decision.outcome === "approval_required") {
    return policyError("APPROVAL_REQUIRED", `The policy requires approval for ${operation} with ${prepared.provider ?? "its provider"}; a direct run cannot wait for it.`, SUBMIT_AS_JOB(operation), {
      operation,
      provider: prepared.provider,
      model: prepared.model,
      rules: prepared.decision.rules,
      estimate: prepared.estimate,
    });
  }
  // The mock provider runs locally, so its location is local too.
  if (prepared.policy?.maxSpendUsd !== undefined && prepared.location !== "local") {
    return policyError(
      "POLICY_DENIED",
      `The policy sets a shared spend limit; paid ${operation} with ${prepared.provider ?? "its provider"} runs only as a durable job, which reserves its cost against the limit.`,
      SUBMIT_AS_JOB(operation),
      { rule: "budget_requires_job", operation, provider: prepared.provider, model: prepared.model, maxSpendUsd: prepared.policy.maxSpendUsd },
    );
  }
  return undefined;
}

/** What `validateOperation` reports for a request that would run. */
export interface ValidatedOperation {
  operation: OperationId;
  provider: string | null;
  model: string | null;
  location: Location;
  executionMode: ExecutionMode;
  decision: PolicyDecision;
  estimate: CostEstimate;
}

/**
 * Validate one request without running it: the same checks, in the same
 * order, as `executeOperation` (a sync request) or a job submit (an async
 * one), policy refusals included, so `{ ok: false }` is the refusal the run
 * would get. Runs nothing, writes nothing, creates no job and reserves
 * nothing.
 */
export async function validateOperation(
  request: ExecutionRequest,
  ctx: ExecutionContext,
): Promise<{ ok: true; validated: ValidatedOperation } | { ok: false; failure: StructuredError }> {
  const prepared = await prepareOperation(request, ctx);
  if (!prepared.ok) return prepared;
  if (prepared.mode === "sync") {
    const gated = syncGate(prepared);
    if (gated) return { ok: false, failure: gated };
  }
  return {
    ok: true,
    validated: {
      operation: prepared.descriptor.operation,
      provider: prepared.provider,
      model: prepared.model,
      location: prepared.location,
      executionMode: prepared.mode,
      decision: prepared.decision,
      estimate: prepared.estimate,
    },
  };
}

/** What `estimateOperation` reports: the estimate, and what the policy would decide on it. */
export interface OperationEstimate {
  operation: OperationId;
  provider: string | null;
  model: string | null;
  location: Location;
  executionMode: ExecutionMode;
  estimate: CostEstimate;
  /** The policy's decision; null when the policy would refuse the request. */
  decision: PolicyDecision | null;
  /** The refusal the policy would give; null when it would not refuse. */
  refusal: StructuredError | null;
}

/**
 * Estimate one request: the contract checks, the provider and model, then
 * the catalog estimate (exactly zero for local work and the mock provider,
 * `unknown` with no amount when the catalog has no price). The policy's
 * verdict is reported, not enforced. Checks no path and no key, runs
 * nothing, writes nothing, reserves nothing.
 */
export async function estimateOperation(
  request: ExecutionRequest,
  ctx: ExecutionContext,
): Promise<{ ok: true; estimate: OperationEstimate } | { ok: false; failure: StructuredError }> {
  const assessed = await assess(request, ctx);
  if ("failure" in assessed) return { ok: false, failure: assessed.failure };
  const { descriptor, target, verdict } = assessed;
  return {
    ok: true,
    estimate: {
      operation: descriptor.operation,
      provider: target.provider,
      model: target.model,
      location: target.location,
      executionMode: executionModeOf(descriptor.operation, assessed.params) ?? descriptor.executionMode,
      estimate: assessed.estimate,
      decision: verdict.ok ? verdict.decision : null,
      refusal: verdict.ok ? null : verdict.failure,
    },
  };
}

/**
 * The accounting of a receipt: the policy decision, the reservation (null
 * for a run outside a job), and where the cost ended up, read from the
 * receipt's cost basis. Nothing billed (`none`) and a reported or metered
 * charge are `confirmed`; a catalog estimate is `committed`; a tier upper
 * bound is not a price, so it is `unknown` with no amount.
 */
export function receiptAccounting(decision: PolicyDecision, reservation: Reservation | null, cost: ReceiptCost): ReceiptAccounting {
  const usd = () => formatUsd(fromEstimatorUsd(cost.usd));
  switch (cost.basis) {
    case "none":
    case "reported":
    case "metered":
      return { policy: decision, reservation, cost: { status: "confirmed", usd: usd(), basis: cost.basis } };
    case "estimate":
      return { policy: decision, reservation, cost: { status: "committed", usd: usd(), basis: cost.basis } };
    case "upper-bound":
      return { policy: decision, reservation, cost: { status: "unknown", basis: cost.basis } };
  }
}

/**
 * Run one request through the contract. `{ ok: false }` means it was
 * refused and nothing ran; `{ ok: true }` carries the receipt of a run,
 * whose status says whether it succeeded. An async operation is refused
 * before its params are checked: it runs only as a durable job, so the
 * first thing its caller needs to hear is where to send it. A provider
 * that runs locally and synchronously (the mock video provider) is not. A request the
 * policy holds for approval, and paid remote work under a shared spend
 * limit, are refused too: only a job can wait or reserve.
 */
export async function executeOperation(request: ExecutionRequest, ctx: ExecutionContext): Promise<ExecutionResult> {
  const asked = request.params && typeof request.params === "object" && !Array.isArray(request.params) ? request.params : {};
  if (executionModeOf(request.operation, asked) === "async") return { ok: false, failure: asyncOnly(request.operation) };
  const prepared = await prepareOperation(request, ctx);
  if (!prepared.ok) return { ok: false, failure: prepared.failure };
  if (prepared.mode === "async") return { ok: false, failure: asyncOnly(prepared.descriptor.operation) };
  const gated = syncGate(prepared);
  if (gated) return { ok: false, failure: gated };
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
  const accounting = receiptAccounting(prepared.decision, null, outcome.cost);
  return { ok: true, receipt: await buildReceipt(descriptor, params, outcome, startedAt, executionId, { accounting }) };
}

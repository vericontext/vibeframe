/**
 * The execution API's route table: the one place a `/v1` route is
 * declared. The server dispatches from it and the OpenAPI document is
 * built from it, so the two cannot drift.
 *
 * Handlers parse and check the request's shape, then call what the CLI and
 * MCP already call: the capability listing, the execution contract's
 * validate and estimate, the job engine (submit, cancel, retry, approve),
 * the job store's reads, the workflow validator, estimator and
 * orchestrator, and the artifact store. They decide no policy, reserve no
 * budget and move no job state themselves: a refusal is the engine's or
 * the contract's, passed through as it is.
 *
 * An HTTP job runs in a runtime-owned workspace, `<stateDir>/workspaces/<id>`
 * (the id is a sha256 prefix of the idempotency key, so a replay names the
 * same request, else random). A caller may name another `cwd` only inside
 * one of the runtime's allowed roots.
 *
 * A job may carry the submitting application's caller context
 * (`caller`: application, correlation id, external project reference).
 * It is checked for shape and length only, stored as given, returned on
 * the job, its events and its receipt, and compared by equality when a
 * list filters on the correlation id; nothing here reads it otherwise.
 *
 * `POST /v1/artifacts/import` puts a file into the artifact store from a
 * local path inside an allowed root (checked with symlinks followed, and
 * again right before the file is opened) or from a remote URL fetched
 * through the SSRF guard (`ssrf.ts`).
 */

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream, existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

import pkg from "../../package.json" with { type: "json" };
import { httpApiError, jobError, usageError, workflowError, type StructuredError } from "../commands/output.js";
import { detectFileMime } from "../execution/artifacts.js";
import { listCapabilities } from "../execution/capabilities.js";
import { CALLER_FIELDS, CONTRACT_VERSION, MAX_CALLER_FIELD_LENGTH, callerContextProblem, type CallerContext, type CapabilityDescriptor } from "../execution/contract.js";
import { estimateOperation, validateOperation } from "../execution/execute.js";
import { STOP_REASONS, outcomeOfRequest, type OutcomeContract } from "../execution/outcome.js";
import { parseRouting, type RoutingRequest } from "../execution/routing.js";
import { ArtifactIntegrityError, artifactPath, putArtifact } from "../jobs/artifact-store.js";
import { workspacesDir } from "../jobs/paths.js";
import type { Job, JobEvent, JobStore } from "../jobs/store.js";
import type { JobEngine } from "../runtime/engine.js";
import type { LocalResources } from "../runtime/local-resources.js";
import { isInside, realPathOf, staysInside } from "../utils/path-confine.js";
import { estimateWorkflow } from "../workflow/estimate.js";
import type { WorkflowOrchestrator } from "../workflow/orchestrator.js";
import { planWorkflow } from "../workflow/plan.js";
import { validateSteps, validateWorkflow } from "../workflow/validate.js";
import type { ApiConfig } from "./config.js";
import { pageOfJobs, parseJobsQuery } from "./pagination.js";
import { resumeSeqOf, streamJobEvents, type EventStream } from "./sse.js";
import { RemoteFetchError, fetchRemote } from "./ssrf.js";

export type HttpMethod = "GET" | "POST";

/** What a handler is given. */
export interface RouteContext {
  engine: JobEngine;
  store: JobStore;
  orchestrator: WorkflowOrchestrator;
  stateDir: string;
  /** The runtime's stable id. */
  runtimeId: string;
  /** What the runtime's machine can run locally (`runtime/local-resources.ts`). */
  capabilities(): Promise<LocalResources>;
  config: ApiConfig;
  /** Path parameters, decoded. */
  params: Record<string, string>;
  query: URLSearchParams;
  /** The parsed JSON body (`{}` when there was none); empty for stream and bodiless routes. */
  body: Record<string, unknown>;
  req: IncomingMessage;
  /** The headers every response carries. */
  headers: Record<string, string>;
  /** The runtime's redactor, for text a handler writes itself (never artifact bytes). */
  redact(text: string): string;
  /** `headers` with every value redacted. */
  redactHeaders(headers: Record<string, string>): Record<string, string>;
  /** Register an open event stream, so the server ends it when it closes. */
  track(stream: EventStream): void;
}

/** What a handler returns: a JSON body, a structured refusal, or a response it writes itself. */
export type RouteResult =
  | { status: number; body: Record<string, unknown> }
  | { error: StructuredError }
  | { send(res: ServerResponse): Promise<void> | void };

/** A JSON Schema (or `$ref`) as the OpenAPI document carries it. */
export type JsonSchema = Record<string, unknown>;

export interface ParameterSpec {
  name: string;
  in: "query" | "header";
  description: string;
  schema: JsonSchema;
}

export interface ResponseSpec {
  description: string;
  /** Default `application/json`. */
  contentType?: string;
  schema?: JsonSchema;
}

export interface Route {
  method: HttpMethod;
  /** A template such as `/v1/jobs/{id}`. */
  path: string;
  operationId: string;
  summary: string;
  /**
   * The credential the route takes, when the runtime has auth on: `bearer`
   * is the API token; `approval` is the approval token, and only it (see
   * `api/config.ts`). With auth off an `approval` route refuses everyone.
   */
  auth: "bearer" | "approval";
  /** `json`: a JSON object body (optional when `request.required` is false); `stream`: the raw body is the handler's; `none`: no body. */
  body: "json" | "stream" | "none";
  request?: { description: string; required: boolean; contentType?: string; schema: JsonSchema };
  parameters?: ParameterSpec[];
  responses: Record<number, ResponseSpec>;
  handler(ctx: RouteContext): Promise<RouteResult> | RouteResult;
}

// ── shared schemas (OpenAPI) ───────────────────────────────────────────────

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });
const CAPABILITY_SCHEMA = { $ref: "../execution/capability.schema.json" };
const RECEIPT_SCHEMA = { $ref: "../execution/receipt.schema.json" };
const WORKFLOW_SCHEMA = { $ref: "../workflow/workflow.schema.json" };
const WORKFLOW_RECEIPT_SCHEMA = { $ref: "../workflow/receipt.schema.json" };
const ROUTING_REQUEST_SCHEMA = { $ref: "../execution/request.schema.json#/$defs/routing" };
const ROUTING_DECISION_SCHEMA = { $ref: "../execution/receipt.schema.json#/$defs/routingDecision" };
const OUTCOME_REQUEST_SCHEMA = { $ref: "../execution/request.schema.json#/$defs/outcome" };
const ATTEMPT_EVIDENCE_SCHEMA = { $ref: "../execution/receipt.schema.json#/$defs/attemptEvidence" };
const RECEIPT_STATUSES = ["completed", "partial", "failed"] as const;

/** The request's routing member, described where it appears. */
const ROUTING_MEMBER: JsonSchema = {
  description:
    "How to choose the provider when params names none: a selection policy (cheapest, or preference with prefer), where the request may run (execution) and the most one run may cost (maxCostUsd). A provider named in params is honoured or refused, never replaced. A malformed member is a 400 (`USAGE_ERROR`).",
  ...ROUTING_REQUEST_SCHEMA,
};

/** The request's outcome contract, described where it appears. */
const OUTCOME_MEMBER: JsonSchema = {
  description:
    "What the output must be (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), how many attempts a job may make to meet it, the most they may cost together, and an optional semantic evaluator. The receipt records four verdicts and every attempt's evidence in its outcome section; a run whose whole output misses a requirement is partial. A malformed member is a 400 (`USAGE_ERROR`).",
  ...OUTCOME_REQUEST_SCHEMA,
};

/** Where a job under an outcome contract stands in its bounded improvement loop. */
const JOB_OUTCOME_SCHEMA: JsonSchema = {
  type: "object",
  description:
    "The improvement loop of a job submitted with an outcome contract: the evidence of every attempt that ended, why the loop stopped once it has, and the next attempt while it is queued or waits for approval. Absent on a job without a contract, and before its first attempt ended. A job whose output still misses the contract ends failed with error code OUTCOME_UNMET and a partial receipt.",
  required: ["attempts"],
  properties: {
    attempts: { type: "array", items: ATTEMPT_EVIDENCE_SCHEMA },
    stopReason: { type: "string", enum: [...STOP_REASONS] },
    stopDetail: { type: "object", description: "The failure kind, or the estimate and what remained of maxSpendUsd, as decimal strings." },
    pending: { type: "object", description: "The next attempt: its number, the estimate it was priced at, and whether it waits for approval." },
    receipt: { description: "The receipt of the last attempt that ended, kept while the next one is pending.", ...RECEIPT_SCHEMA },
  },
};

/** The routing decision, described where it appears. */
const routingDecision = (description: string): JsonSchema => ({ description, ...ROUTING_DECISION_SCHEMA });

/** What validate and estimate both report about the target of a request. */
const TARGET_PROPERTIES: Record<string, JsonSchema> = {
  operation: { type: "string" },
  provider: { type: ["string", "null"] },
  model: { type: ["string", "null"] },
  location: { type: "string", enum: ["local", "remote"] },
  executionMode: { type: "string", enum: ["sync", "async"] },
  estimate: { type: "object", description: "The catalog estimate: status, decimal-string usd (absent when unknown), basis and source." },
};

/** The caller context, inline wherever it appears so each schema names its fields. */
const CALLER_SCHEMA: JsonSchema = {
  type: "object",
  description:
    "The submitting application's own context, opaque to the runtime: stored and returned as given, compared only by equality (the correlation id, when listing), never used to decide anything.",
  additionalProperties: false,
  properties: Object.fromEntries(CALLER_FIELDS.map((field) => [field, { type: "string", minLength: 1, maxLength: MAX_CALLER_FIELD_LENGTH }])),
};

const envelope = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({
  type: "object",
  required: ["schemaVersion", ...required],
  properties: { schemaVersion: { type: "string", const: CONTRACT_VERSION }, ...properties },
});

/** Component schemas the routes reference; the OpenAPI builder adds `Error` beside them. */
export const COMPONENT_SCHEMAS: Record<string, JsonSchema> = {
  Job: {
    type: "object",
    description: "A durable job as the job store holds it.",
    required: ["id", "operation", "request", "state", "history", "attempts", "artifacts", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" },
      operation: { type: "string" },
      request: {
        type: "object",
        required: ["operation", "params", "cwd", "via"],
        properties: {
          operation: { type: "string" },
          params: { type: "object" },
          cwd: { type: "string" },
          via: { type: "string", enum: ["cli", "mcp", "http"] },
          routing: { ...ROUTING_MEMBER, description: "The routing member the job was submitted with; absent when it had none." },
          outcome: { ...OUTCOME_MEMBER, description: "The outcome contract the job was submitted with; absent when it had none." },
        },
      },
      requestHash: { type: "string" },
      provider: { type: ["string", "null"] },
      model: { type: ["string", "null"] },
      state: { type: "string" },
      history: { type: "array", items: { type: "object" } },
      attempts: { type: "integer" },
      artifacts: {
        type: "array",
        items: {
          type: "object",
          required: ["hash", "bytes", "mimeType", "path"],
          properties: {
            hash: { type: "object", properties: { algorithm: { const: "sha256" }, value: { type: "string" } } },
            bytes: { type: "integer" },
            mimeType: { type: "string" },
            path: { type: "string" },
          },
        },
      },
      error: { type: ["object", "null"] },
      idempotencyKey: { type: ["string", "null"] },
      correlationId: { type: "string", description: "The top-level correlation id the job was submitted with, else its caller context's." },
      caller: CALLER_SCHEMA,
      routing: routingDecision(
        "How the job's provider was chosen: every candidate with its eligibility, reason and estimate, the winner and the rule, and any fallback steps after a retryable failure. Equal to what POST /v1/operations/validate returns for the same request until a fallback; copied to the receipt. Absent on jobs written before routing.",
      ),
      outcome: JOB_OUTCOME_SCHEMA,
      receipt: {
        description: `The receipt once the job ran: status one of ${RECEIPT_STATUSES.join(", ")} (partial only under an outcome contract), with the outcome section when the job had one.`,
        oneOf: [RECEIPT_SCHEMA, { type: "null" }],
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  JobEvent: {
    type: "object",
    description: "One committed job event. `seq` is store-wide and strictly increasing.",
    required: ["seq", "jobId", "at", "type"],
    properties: {
      seq: { type: "integer" },
      jobId: { type: "string" },
      at: { type: "string", format: "date-time" },
      type: { type: "string" },
      state: { type: "string" },
      data: { type: "object" },
      caller: { ...CALLER_SCHEMA, description: "The job's caller context, attached as each event is served; absent when the job has none." },
    },
  },
  WorkflowRun: {
    type: "object",
    description: "A workflow run record; `receipt` is set once the run ends.",
    required: ["id", "status"],
    properties: {
      id: { type: "string" },
      status: { type: "string" },
      receipt: { oneOf: [WORKFLOW_RECEIPT_SCHEMA, { type: "null" }] },
    },
  },
  OperationRequest: {
    type: "object",
    description: "An execution request (the envelope of ../execution/request.schema.json), optionally with a cwd inside an allowed root.",
    required: ["operation"],
    properties: {
      schemaVersion: { type: "string", const: CONTRACT_VERSION },
      operation: { type: "string" },
      params: { type: "object" },
      routing: ROUTING_MEMBER,
      outcome: OUTCOME_MEMBER,
      cwd: { type: "string", description: "An absolute directory inside one of the runtime's allowed roots. Default: a runtime-owned workspace." },
    },
  },
  ValidatedOperation: {
    type: "object",
    description: "What a request would run on, as every check a submission runs found it.",
    required: ["operation", "provider", "model", "location", "executionMode", "decision", "estimate", "routing"],
    properties: {
      ...TARGET_PROPERTIES,
      decision: { type: "object", description: "The policy's decision: outcome and the rules that decided it." },
      routing: routingDecision("How the provider was chosen; the same request gets the same decision from the CLI, MCP, a job and its receipt."),
    },
  },
  OperationEstimate: {
    type: "object",
    description: "What a request would cost, from the model catalog, and what the policy would decide on it.",
    required: ["operation", "provider", "model", "location", "executionMode", "estimate", "decision", "refusal", "routing"],
    properties: {
      ...TARGET_PROPERTIES,
      decision: { type: ["object", "null"], description: "The policy's decision; null when the policy would refuse the request." },
      refusal: { type: ["object", "null"], description: "The structured error the policy would give; null when it would not refuse." },
      routing: routingDecision("How the provider was chosen; equal to what validate returns for the same request."),
    },
  },
  WorkflowRequest: {
    type: "object",
    description: "A workflow definition, its inputs, and optionally a cwd inside an allowed root.",
    required: ["definition"],
    properties: {
      schemaVersion: { type: "string", const: CONTRACT_VERSION },
      definition: WORKFLOW_SCHEMA,
      inputs: { type: "object" },
      cwd: { type: "string", description: "An absolute directory inside one of the runtime's allowed roots. Default: a runtime-owned workspace." },
    },
  },
  Artifact: {
    type: "object",
    required: ["id", "sha256", "bytes", "mimeType"],
    properties: {
      id: { type: "string", description: "The sha256 hex digest of the bytes." },
      sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      bytes: { type: "integer" },
      mimeType: { type: "string" },
      path: { type: "string", description: "Where the artifact store keeps the bytes; a job's input parameter may name it." },
    },
  },
};

const JOB_RESPONSE = envelope({ job: ref("Job") }, ["job"]);

const LOCAL_TOOL_SCHEMA: JsonSchema = {
  type: "object",
  required: ["available", "version"],
  properties: { available: { type: "boolean" }, version: { type: ["string", "null"], description: "The version the tool reports; null when unavailable or unstated." } },
};

/** What the runtime's machine can run locally; no credential, path or query of a configured endpoint appears in it. */
const RUNTIME_CAPABILITIES_SCHEMA: JsonSchema = {
  type: "object",
  description: "What the runtime's machine can run locally. A probe that fails is reported as unavailable, null or unreachable.",
  required: ["ffmpeg", "ffprobe", "cpuCount", "memory", "disk", "localEndpoints", "localConcurrency"],
  properties: {
    ffmpeg: LOCAL_TOOL_SCHEMA,
    ffprobe: LOCAL_TOOL_SCHEMA,
    cpuCount: { type: "integer", minimum: 1 },
    memory: {
      type: "object",
      required: ["totalBytes", "freeBytes"],
      properties: { totalBytes: { type: "integer" }, freeBytes: { type: ["integer", "null"] } },
    },
    disk: {
      type: "object",
      description: "Free space on the file system that holds the runtime's state directory.",
      required: ["freeBytes"],
      properties: { freeBytes: { type: ["integer", "null"] } },
    },
    localEndpoints: {
      type: "array",
      description: "The configured local generation endpoints (loopback http(s) URLs only), each by its origin only.",
      items: {
        type: "object",
        required: ["kind", "source", "origin", "valid", "reachable"],
        properties: {
          kind: { type: "string", enum: ["image"] },
          source: { type: "string", enum: ["env", "config"] },
          origin: { type: ["string", "null"], description: "scheme://host:port; null when the configured value is not an http(s) URL." },
          valid: { type: "boolean", description: "False for a value that is not an http(s) URL on a loopback host; such an endpoint is never used or contacted." },
          reachable: { type: "boolean", description: "Whether one bounded request got any HTTP answer." },
          problem: { type: "string", description: "Why an invalid endpoint is not used." },
        },
      },
    },
    localConcurrency: {
      type: "object",
      description: "How many local jobs run at once; more wait queued while remote jobs still start.",
      required: ["limit", "source"],
      properties: { limit: { type: "integer", minimum: 1 }, source: { type: "string", enum: ["derived", "option"] } },
    },
  },
};

// ── handler helpers ────────────────────────────────────────────────────────

const ok = (status: number, body: Record<string, unknown>): RouteResult => ({ status, body });
const fail = (error: StructuredError): RouteResult => ({ error });
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_KEY_LENGTH = 256;

/**
 * The caller context of a submission: absent, or an object whose members
 * are the known fields, each a non-empty string of bounded length. Its
 * members are copied in the order given and never read otherwise.
 */
function callerContext(body: Record<string, unknown>): { value?: CallerContext } | { failure: StructuredError } {
  const given = body.caller;
  if (given === undefined) return {};
  const problem = callerContextProblem(given);
  if (problem) return { failure: usageError(problem.message, problem.suggestion) };
  return { value: { ...(given as CallerContext) } };
}

function optionalString(body: Record<string, unknown>, name: string): { value?: string } | { failure: StructuredError } {
  const value = body[name];
  if (value === undefined || value === null) return {};
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LENGTH) {
    return { failure: usageError(`${name} must be a non-empty string of at most ${MAX_KEY_LENGTH} characters.`) };
  }
  return { value };
}

/**
 * The directory an HTTP request runs in: `cwd` from the body when it stays
 * inside an allowed root, else the runtime-owned workspace named by `seed`
 * (random when absent). The workspace is not created here.
 */
function workingDirectory(ctx: RouteContext, seed?: string): { cwd: string } | { failure: StructuredError } {
  const given = ctx.body.cwd;
  if (given === undefined || given === null) {
    const id = seed !== undefined ? createHash("sha256").update(seed, "utf-8").digest("hex").slice(0, 32) : randomBytes(16).toString("hex");
    return { cwd: join(workspacesDir(ctx.stateDir), id) };
  }
  if (typeof given !== "string" || !isAbsolute(given)) return { failure: usageError("cwd must be an absolute path.") };
  const cwd = resolve(given);
  if (!ctx.config.allowedRoots.some((root) => staysInside(cwd, root))) {
    return {
      failure: httpApiError(
        "PATH_NOT_ALLOWED",
        "cwd is outside the runtime's allowed roots; nothing was read or written.",
        "Leave cwd out to run in a runtime workspace, or start the runtime with --api-allow-root for the directory.",
        { parameter: "cwd", path: cwd },
      ),
    };
  }
  return { cwd };
}

/** The execution request of a body: its operation, params, and routing and outcome members when given. */
interface BodyRequest {
  operation: string;
  params: Record<string, unknown>;
  routing?: RoutingRequest;
  outcome?: OutcomeContract;
}

/**
 * The operation, params, routing member and outcome contract of a request
 * body. The routing and outcome members are checked by the contract's own
 * parsers, so a malformed one is the usage error the CLI and the MCP tools
 * give.
 */
function operationRequest(body: Record<string, unknown>): BodyRequest | { failure: StructuredError } {
  const { operation, params } = body;
  if (typeof operation !== "string" || operation.length === 0) return { failure: usageError("operation must be a non-empty string.", "List operations with GET /v1/capabilities.") };
  if (params !== undefined && !isObject(params)) return { failure: usageError("params must be a JSON object.") };
  const parsed = body.routing === undefined ? undefined : parseRouting(body.routing);
  if (parsed && "failure" in parsed) return { failure: parsed.failure };
  const outcome = outcomeOfRequest(body.outcome, operation);
  if ("failure" in outcome) return { failure: outcome.failure };
  return {
    operation,
    params: (params as Record<string, unknown> | undefined) ?? {},
    ...(parsed ? { routing: parsed.routing } : {}),
    ...(outcome.outcome !== undefined ? { outcome: outcome.outcome } : {}),
  };
}

function workflowBody(body: Record<string, unknown>): { definition: Record<string, unknown>; inputs: Record<string, unknown> } | { failure: StructuredError } {
  const { definition, inputs } = body;
  if (!isObject(definition)) return { failure: usageError("definition must be the workflow definition as a JSON object.") };
  if (inputs !== undefined && !isObject(inputs)) return { failure: usageError("inputs must be a JSON object.") };
  return { definition, inputs: (inputs as Record<string, unknown> | undefined) ?? {} };
}

function jobNotFound(id: string): StructuredError {
  return jobError("JOB_NOT_FOUND", `No job ${id}.`, "List jobs with GET /v1/jobs.", { jobId: id });
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Providers and their models, derived from the capability descriptors. */
function providersOf(capabilities: CapabilityDescriptor[]) {
  const byId = new Map<string, { id: string; mock: boolean; location: string; cost: string; operations: string[]; models: string[] }>();
  for (const capability of capabilities) {
    for (const provider of capability.providers) {
      const entry = byId.get(provider.id) ?? { id: provider.id, mock: provider.mock, location: provider.location, cost: provider.cost, operations: [], models: [] };
      entry.operations.push(capability.operation);
      for (const model of provider.models) if (!entry.models.includes(model.id)) entry.models.push(model.id);
      byId.set(provider.id, entry);
    }
  }
  return [...byId.values()];
}

function modelsOf(capabilities: CapabilityDescriptor[]) {
  const byKey = new Map<string, { id: string; provider: string; label: string; aliases: string[]; status: string; default: boolean; operations: string[] }>();
  for (const capability of capabilities) {
    for (const provider of capability.providers) {
      for (const model of provider.models) {
        const key = `${provider.id}\u0000${model.id}`;
        const entry = byKey.get(key) ?? { id: model.id, provider: provider.id, label: model.label, aliases: model.aliases, status: model.status, default: false, operations: [] };
        entry.operations.push(capability.operation);
        if (provider.defaultModel === model.id) entry.default = true;
        byKey.set(key, entry);
      }
    }
  }
  return [...byKey.values()];
}

/**
 * The store entry for `sha256`. A job's output that ran in-process (not
 * downloaded from a provider) is not in the artifact store yet: when a
 * job's artifact names this hash and its delivered file still holds those
 * bytes, they are put in the store (which checks the hash) first.
 */
async function storedArtifact(ctx: RouteContext, sha256: string): Promise<string | undefined> {
  const path = artifactPath(ctx.stateDir, sha256);
  if (existsSync(path)) return path;
  for (const job of ctx.store.listJobs()) {
    for (const artifact of job.artifacts) {
      if (artifact.hash.value !== sha256 || !existsSync(artifact.path)) continue;
      try {
        await putArtifact(ctx.stateDir, createReadStream(artifact.path), { declaredSha256: sha256, declaredBytes: artifact.bytes, mimeType: artifact.mimeType });
        return path;
      } catch {
        // The delivered file changed since the job wrote it: try the next one.
      }
    }
  }
  return undefined;
}

function wantsJson(req: IncomingMessage): boolean {
  const accept = headerValue(req, "accept") ?? "";
  return accept.includes("application/json") && !accept.includes("text/event-stream");
}

function receiptOf(job: Job): RouteResult {
  if (!job.receipt) {
    return fail(httpApiError("RECEIPT_NOT_FOUND", `Job ${job.id} has no receipt yet (it is ${job.state}).`, "A job has a receipt once it completed or failed after running.", { jobId: job.id, state: job.state }));
  }
  return ok(200, { jobId: job.id, receipt: job.receipt });
}

// ── handlers ───────────────────────────────────────────────────────────────

async function submitJob(ctx: RouteContext): Promise<RouteResult> {
  const request = operationRequest(ctx.body);
  if ("failure" in request) return fail(request.failure);
  const fromBody = optionalString(ctx.body, "idempotencyKey");
  if ("failure" in fromBody) return fail(fromBody.failure);
  const fromHeader = headerValue(ctx.req, "idempotency-key");
  if (fromHeader !== undefined && (fromHeader.length === 0 || fromHeader.length > MAX_KEY_LENGTH)) {
    return fail(usageError(`The Idempotency-Key header must be a non-empty string of at most ${MAX_KEY_LENGTH} characters.`));
  }
  if (fromHeader !== undefined && fromBody.value !== undefined && fromHeader !== fromBody.value) {
    return fail(usageError("The Idempotency-Key header and the body's idempotencyKey differ; send one of them."));
  }
  const key = fromHeader ?? fromBody.value;
  const correlation = optionalString(ctx.body, "correlationId");
  if ("failure" in correlation) return fail(correlation.failure);
  const caller = callerContext(ctx.body);
  if ("failure" in caller) return fail(caller.failure);
  // The top-level correlationId is an alias of caller.correlationId: both may be sent only when they agree.
  if (correlation.value !== undefined && caller.value?.correlationId !== undefined && correlation.value !== caller.value.correlationId) {
    return fail(usageError("correlationId and caller.correlationId differ; send one of them, or the same value in both."));
  }
  const where = workingDirectory(ctx, key);
  if ("failure" in where) return fail(where.failure);
  const result = await ctx.engine.submit({
    operation: request.operation,
    params: request.params,
    cwd: where.cwd,
    via: "http",
    ...(key !== undefined ? { idempotencyKey: key } : {}),
    ...(correlation.value !== undefined ? { correlationId: correlation.value } : {}),
    ...(caller.value !== undefined ? { caller: caller.value } : {}),
    ...(request.routing !== undefined ? { routing: request.routing } : {}),
    ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
  });
  if (!result.ok) return fail(result.failure);
  return ok(result.replay ? 200 : 201, { job: result.job, replay: result.replay });
}

async function validateOrEstimate(ctx: RouteContext, which: "validate" | "estimate"): Promise<RouteResult> {
  const request = operationRequest(ctx.body);
  if ("failure" in request) return fail(request.failure);
  const where = workingDirectory(ctx);
  if ("failure" in where) return fail(where.failure);
  const execution = {
    operation: request.operation,
    params: request.params,
    ...(request.routing !== undefined ? { routing: request.routing } : {}),
    ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
  };
  const context = { cwd: where.cwd, via: "http" as const, stateDir: ctx.stateDir, allowedRoots: ctx.config.allowedRoots };
  if (which === "validate") {
    const validated = await validateOperation(execution, context);
    return validated.ok ? ok(200, { validated: validated.validated }) : fail(validated.failure);
  }
  const estimated = await estimateOperation(execution, context);
  return estimated.ok ? ok(200, { estimate: estimated.estimate }) : fail(estimated.failure);
}

async function workflowRoute(ctx: RouteContext, which: "validate" | "estimate"): Promise<RouteResult> {
  const body = workflowBody(ctx.body);
  if ("failure" in body) return fail(body.failure);
  const where = workingDirectory(ctx);
  if ("failure" in where) return fail(where.failure);
  const context = { cwd: where.cwd, via: "http" as const, stateDir: ctx.stateDir };
  const checked = await validateWorkflow(body.definition, body.inputs, context);
  if (!checked.ok) return fail(checked.failure);
  const plan = planWorkflow(checked.validated.workflow);
  if (which === "validate") {
    const contract = await validateSteps(checked.validated, context);
    if (!contract.ok) return fail(contract.failure);
    const { workflow, inputs } = checked.validated;
    return ok(200, { name: workflow.name, version: workflow.version, workflow, inputs, plan });
  }
  const estimated = await estimateWorkflow(checked.validated, context);
  return estimated.ok ? ok(200, { plan, estimate: estimated.estimate }) : fail(estimated.failure);
}

async function executeWorkflow(ctx: RouteContext): Promise<RouteResult> {
  const body = workflowBody(ctx.body);
  if ("failure" in body) return fail(body.failure);
  const where = workingDirectory(ctx);
  if ("failure" in where) return fail(where.failure);
  const started = await ctx.orchestrator.start({ definition: body.definition, inputs: body.inputs, cwd: where.cwd, via: "http" });
  return started.ok ? ok(201, { run: started.run }) : fail(started.failure);
}

function jobEvents(ctx: RouteContext): RouteResult {
  const id = ctx.params.id;
  const job = ctx.store.getJob(id);
  if (!job) return fail(jobNotFound(id));
  const after = resumeSeqOf(ctx.req, ctx.query);
  if (after === null) return fail(usageError("Last-Event-ID (or lastEventId) must be the non-negative integer seq of an event."));
  const caller = job.caller;
  if (wantsJson(ctx.req)) {
    const events = ctx.store.events(id, after !== undefined ? { after } : {});
    return ok(200, { jobId: id, state: job.state, events: caller ? events.map((event): JobEvent & { caller: CallerContext } => ({ ...event, caller })) : events });
  }
  return {
    send(res) {
      ctx.track(
        streamJobEvents(res, {
          store: ctx.store,
          jobId: id,
          ...(after !== undefined ? { after } : {}),
          ...(caller ? { caller } : {}),
          headers: ctx.headers,
          redact: ctx.redact,
        }),
      );
    },
  };
}

const artifactBody = (ref: { sha256: string; bytes: number; mimeType: string; path: string }) => ({
  artifact: { id: ref.sha256, sha256: ref.sha256, bytes: ref.bytes, mimeType: ref.mimeType, path: ref.path },
});

function tooLargeFor(max: number, what: string): StructuredError {
  return httpApiError("PAYLOAD_TOO_LARGE", `${what} is larger than this runtime accepts (${max} bytes); nothing was stored.`, undefined, { maxBytes: max });
}

function pathNotAllowed(path: string, why: string): StructuredError {
  return httpApiError(
    "PATH_NOT_ALLOWED",
    `${why}; nothing was read.`,
    "Name a file inside one of the runtime's allowed roots (start it with --api-allow-root <dir>), or upload the bytes with POST /v1/artifacts.",
    { parameter: "path", path },
  );
}

/**
 * The real path of the file `given` names, when it stays inside an
 * allowed root once symlinks are followed: an absolute path as it is, a
 * relative one against each root in turn (the first that stays inside a
 * root and exists wins). With no root configured every path is refused.
 */
function importPath(roots: readonly string[], given: string): { real: string } | { failure: StructuredError } {
  if (roots.length === 0) return { failure: pathNotAllowed(given, "This runtime has no allowed roots, so it imports no local path") };
  const candidates = isAbsolute(given) ? [resolve(given)] : roots.map((root) => resolve(root, given));
  let missing = false;
  for (const candidate of candidates) {
    let real: string;
    try {
      real = realPathOf(candidate);
    } catch {
      continue;
    }
    if (!roots.some((root) => isInside(real, root))) continue;
    if (existsSync(real)) return { real };
    missing = true;
  }
  if (missing) return { failure: usageError(`No file at ${given}.`) };
  return { failure: pathNotAllowed(given, `${given} is outside the runtime's allowed roots`) };
}

async function importLocal(ctx: RouteContext, given: string): Promise<RouteResult> {
  const roots = ctx.config.allowedRoots;
  const found = importPath(roots, given);
  if ("failure" in found) return fail(found.failure);
  const max = ctx.config.maxUploadBytes;
  // Check again right before opening, so a symlink planted since the first check cannot move the read.
  let again: string | undefined;
  try {
    again = realPathOf(found.real);
  } catch {
    again = undefined;
  }
  if (again === undefined || again !== found.real || !roots.some((root) => isInside(again, root))) {
    return fail(pathNotAllowed(given, `${given} now resolves outside the runtime's allowed roots`));
  }
  let handle;
  try {
    // O_NOFOLLOW: the last component cannot have become a symlink in between either.
    handle = await open(found.real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return fail(usageError(`Could not open ${given}: ${error instanceof Error ? error.message : String(error)}.`));
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return fail(usageError(`${given} is not a regular file.`));
    if (info.size === 0) return fail(usageError(`${given} is empty.`));
    if (info.size > max) return fail(tooLargeFor(max, given));
    const ref = await putArtifact(ctx.stateDir, handle.createReadStream({ autoClose: false }), { declaredBytes: info.size, maxBytes: max });
    return ok(201, artifactBody(ref));
  } catch (error) {
    if (error instanceof ArtifactIntegrityError) {
      if (error.reason === "too-large") return fail(tooLargeFor(max, given));
      return fail(usageError(`${given} changed while it was read (${error.message}); nothing was stored.`));
    }
    throw error;
  } finally {
    await handle.close();
  }
}

async function importRemote(ctx: RouteContext, url: string): Promise<RouteResult> {
  const max = ctx.config.maxUploadBytes;
  let fetched;
  try {
    fetched = await fetchRemote(url, {
      ...(ctx.config.resolveHost ? { resolve: ctx.config.resolveHost } : {}),
      ...(ctx.config.remoteRequest ? { request: ctx.config.remoteRequest } : {}),
    });
  } catch (error) {
    if (error instanceof RemoteFetchError) return fail(error.failure);
    throw error;
  }
  const { response } = fetched;
  const header = (name: string) => {
    const value = response.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  // The body is stored as it arrives (nothing decodes it), so Content-Length describes exactly those bytes.
  const rawLength = header("content-length")?.trim();
  const declared = rawLength !== undefined && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
  if (declared !== undefined && declared > max) {
    response.discard();
    return fail(tooLargeFor(max, "The remote file"));
  }
  const contentType = header("content-type")?.split(";")[0]?.trim();
  try {
    const ref = await putArtifact(ctx.stateDir, response.body, {
      ...(declared !== undefined ? { declaredBytes: declared } : {}),
      ...(contentType ? { mimeType: contentType } : {}),
      maxBytes: max,
    });
    return ok(201, artifactBody(ref));
  } catch (error) {
    if (error instanceof ArtifactIntegrityError && error.reason === "too-large") return fail(tooLargeFor(max, "The remote file"));
    const why = error instanceof Error ? error.message : String(error);
    return fail(httpApiError("REMOTE_FETCH_FAILED", `Reading the remote file failed (${why}); nothing was stored.`, "Check that the URL serves the file, then try again.", { url }));
  } finally {
    response.discard();
  }
}

async function importArtifact(ctx: RouteContext): Promise<RouteResult> {
  const { path, url } = ctx.body;
  const hasPath = path !== undefined && path !== null;
  const hasUrl = url !== undefined && url !== null;
  if (hasPath === hasUrl) return fail(usageError("Send exactly one of path and url."));
  if (hasPath) {
    if (typeof path !== "string" || path.length === 0) return fail(usageError("path must be a non-empty string."));
    return importLocal(ctx, path);
  }
  if (typeof url !== "string" || url.length === 0) return fail(usageError("url must be a non-empty string."));
  return importRemote(ctx, url);
}

async function uploadArtifact(ctx: RouteContext): Promise<RouteResult> {
  const max = ctx.config.maxUploadBytes;
  const rawLength = headerValue(ctx.req, "content-length");
  const declared = rawLength !== undefined && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
  const tooLarge = () => httpApiError("PAYLOAD_TOO_LARGE", `The upload is larger than this runtime accepts (${max} bytes); nothing was stored.`, undefined, { maxBytes: max });
  if (declared !== undefined && declared > max) return fail(tooLarge());
  if (declared === 0) return fail(usageError("The upload is empty."));
  const contentType = headerValue(ctx.req, "content-type")?.split(";")[0]?.trim();
  try {
    // Not destroyed when the store stops reading early (too large): the refusal still has to reach the client.
    const ref = await putArtifact(ctx.stateDir, ctx.req.iterator({ destroyOnReturn: false }), {
      ...(declared !== undefined ? { declaredBytes: declared } : {}),
      ...(contentType ? { mimeType: contentType } : {}),
      maxBytes: max,
    });
    return ok(201, { artifact: { id: ref.sha256, sha256: ref.sha256, bytes: ref.bytes, mimeType: ref.mimeType, path: ref.path } });
  } catch (error) {
    if (error instanceof ArtifactIntegrityError) {
      if (error.reason === "too-large") return fail(tooLarge());
      return fail(usageError(`The upload did not match its Content-Length: ${error.message}; nothing was stored.`));
    }
    throw error;
  }
}

async function downloadArtifact(ctx: RouteContext): Promise<RouteResult> {
  const sha256 = ctx.params.sha256;
  if (!SHA256_HEX.test(sha256)) return fail(usageError("An artifact id is the lowercase sha256 hex digest of its bytes."));
  const path = await storedArtifact(ctx, sha256);
  const info = path ? await stat(path).catch(() => undefined) : undefined;
  if (!path || !info) return fail(httpApiError("ARTIFACT_NOT_FOUND", `No artifact ${sha256} in the artifact store.`, "Upload it with POST /v1/artifacts, or use the hash of a job's output.", { id: sha256 }));
  const mimeType = await detectFileMime(path);
  return {
    async send(res) {
      res.writeHead(
        200,
        ctx.redactHeaders({
          ...ctx.headers,
          "Content-Type": mimeType,
          "Content-Length": String(info.size),
          ETag: `"${sha256}"`,
          "Cache-Control": "private, max-age=31536000, immutable",
        }),
      );
      try {
        await pipeline(createReadStream(path), res);
      } catch {
        // The client went away mid-download: nothing to clean up.
      }
    },
  };
}

// ── the table ──────────────────────────────────────────────────────────────

const JOB_ERRORS: Record<number, ResponseSpec> = { 404: { description: "No such job (`JOB_NOT_FOUND`)." }, 409: { description: "The job is not in a state that allows this." } };

export const routes: readonly Route[] = [
  {
    method: "GET",
    path: "/v1/health",
    operationId: "getHealth",
    summary: "The runtime's health: its version, its stable runtime id (an identifier, not a credential), pid, state directory and job counts by state.",
    auth: "bearer",
    body: "none",
    responses: {
      200: {
        description: "The runtime is serving.",
        schema: envelope(
          {
            status: { const: "ok" },
            version: { type: "string" },
            runtimeId: { type: "string", pattern: "^rt_[0-9a-f]{32}$", description: "The state directory's stable runtime id; receipts carry it as runtime.id." },
            pid: { type: "integer" },
            stateDir: { type: "string" },
            counts: { type: "object", additionalProperties: { type: "integer" } },
          },
          ["status", "version", "runtimeId", "pid", "stateDir", "counts"],
        ),
      },
    },
    handler: (ctx) => ok(200, { status: "ok", version: pkg.version, runtimeId: ctx.runtimeId, pid: process.pid, stateDir: ctx.stateDir, counts: ctx.store.countsByState() }),
  },
  {
    method: "GET",
    path: "/v1/runtime/capabilities",
    operationId: "getRuntimeCapabilities",
    summary:
      "What the runtime's machine can run locally: FFmpeg and ffprobe, CPU count, memory, free disk under the state directory, the configured local endpoints (by origin) with their reachability, and the local concurrency limit.",
    auth: "bearer",
    body: "none",
    responses: { 200: { description: "The runtime's local resources.", schema: envelope({ capabilities: RUNTIME_CAPABILITIES_SCHEMA }, ["capabilities"]) } },
    handler: async (ctx) => ok(200, { capabilities: await ctx.capabilities() }),
  },
  {
    method: "GET",
    path: "/v1/capabilities",
    operationId: "listCapabilities",
    summary: "Every operation's capability descriptor: parameters, media types, providers and models, execution mode, cost and location.",
    auth: "bearer",
    body: "none",
    responses: { 200: { description: "The capability descriptors.", schema: envelope({ capabilities: { type: "array", items: CAPABILITY_SCHEMA } }, ["capabilities"]) } },
    handler: () => ok(200, { capabilities: listCapabilities() }),
  },
  {
    method: "GET",
    path: "/v1/providers",
    operationId: "listProviders",
    summary: "The providers the capabilities name, with the operations each serves and its models.",
    auth: "bearer",
    body: "none",
    responses: {
      200: {
        description: "The providers.",
        schema: envelope(
          {
            providers: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "mock", "location", "cost", "operations", "models"],
                properties: {
                  id: { type: "string" },
                  mock: { type: "boolean" },
                  location: { type: "string", enum: ["local", "remote"] },
                  cost: { type: "string", enum: ["free", "paid"] },
                  operations: { type: "array", items: { type: "string" } },
                  models: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
          ["providers"],
        ),
      },
    },
    handler: () => ok(200, { providers: providersOf(listCapabilities()) }),
  },
  {
    method: "GET",
    path: "/v1/models",
    operationId: "listModels",
    summary: "The catalog models the capabilities name, by provider, with the operations each serves.",
    auth: "bearer",
    body: "none",
    responses: {
      200: {
        description: "The models.",
        schema: envelope(
          {
            models: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "provider", "label", "aliases", "status", "default", "operations"],
                properties: {
                  id: { type: "string" },
                  provider: { type: "string" },
                  label: { type: "string" },
                  aliases: { type: "array", items: { type: "string" } },
                  status: { type: "string" },
                  default: { type: "boolean" },
                  operations: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
          ["models"],
        ),
      },
    },
    handler: () => ok(200, { models: modelsOf(listCapabilities()) }),
  },
  {
    method: "POST",
    path: "/v1/operations/validate",
    operationId: "validateOperation",
    summary: "Run every check a submission would run (parameters, paths, policy) without running anything, creating a job or reserving budget.",
    auth: "bearer",
    body: "json",
    request: { description: "An execution request.", required: true, schema: ref("OperationRequest") },
    responses: {
      200: { description: "The request would be accepted, with its routing decision.", schema: envelope({ validated: ref("ValidatedOperation") }, ["validated"]) },
      400: { description: "The request is malformed, or its parameters, routing member or outcome contract are invalid." },
      403: { description: "The policy (`POLICY_DENIED`) or the path rules (`PATH_NOT_ALLOWED`) refuse it." },
      422: { description: "Routing finds no eligible provider (`NO_ELIGIBLE_PROVIDER`), or the request's own routing excludes the provider it names (`PROVIDER_NOT_ELIGIBLE`); data.routing has every candidate's reason." },
    },
    handler: (ctx) => validateOrEstimate(ctx, "validate"),
  },
  {
    method: "POST",
    path: "/v1/operations/estimate",
    operationId: "estimateOperation",
    summary: "Estimate what a request would cost and what the policy would decide; nothing runs.",
    auth: "bearer",
    body: "json",
    request: { description: "An execution request.", required: true, schema: ref("OperationRequest") },
    responses: {
      200: { description: "The estimate, the policy's verdict and the routing decision.", schema: envelope({ estimate: ref("OperationEstimate") }, ["estimate"]) },
      400: { description: "The request is malformed, or its routing member or outcome contract is." },
      422: { description: "Routing finds no eligible provider (`NO_ELIGIBLE_PROVIDER`), or the request's own routing excludes the provider it names (`PROVIDER_NOT_ELIGIBLE`); data.routing has every candidate's reason." },
    },
    handler: (ctx) => validateOrEstimate(ctx, "estimate"),
  },
  {
    method: "POST",
    path: "/v1/jobs",
    operationId: "submitJob",
    summary:
      "Submit a durable job, optionally with the caller's context. The same idempotency key with the same request returns the same job (200, `replay: true`), with the caller context it was first submitted with.",
    auth: "bearer",
    body: "json",
    request: {
      description:
        "The operation, its params, and optionally a routing member, an outcome contract, an idempotency key, a correlation id, a caller context and a cwd inside an allowed root. The top-level correlationId is an alias of caller.correlationId; sending both with different values is a 400.",
      required: true,
      schema: {
        type: "object",
        required: ["operation"],
        properties: {
          schemaVersion: { type: "string", const: CONTRACT_VERSION },
          operation: { type: "string" },
          params: { type: "object" },
          idempotencyKey: { type: "string", maxLength: MAX_KEY_LENGTH },
          correlationId: { type: "string", maxLength: MAX_KEY_LENGTH },
          caller: CALLER_SCHEMA,
          routing: ROUTING_MEMBER,
          outcome: OUTCOME_MEMBER,
          cwd: { type: "string", description: "An absolute directory inside one of the runtime's allowed roots. Default: a runtime-owned workspace." },
        },
      },
    },
    parameters: [{ name: "Idempotency-Key", in: "header", description: "The idempotency key (or give `idempotencyKey` in the body).", schema: { type: "string" } }],
    responses: {
      201: { description: "The job was created.", schema: envelope({ job: ref("Job"), replay: { const: false } }, ["job", "replay"]) },
      200: { description: "The key already named this request's job; nothing new was submitted.", schema: envelope({ job: ref("Job"), replay: { const: true } }, ["job", "replay"]) },
      400: { description: "The request is malformed, its parameters, routing member or outcome contract are invalid, or its caller context is (`USAGE_ERROR`); no job was created." },
      402: { description: "The shared budget cannot hold the job's estimate (`BUDGET_EXCEEDED`)." },
      403: { description: "The policy (`POLICY_DENIED`) or the path rules (`PATH_NOT_ALLOWED`) refuse it." },
      409: { description: "The idempotency key names a different request (`IDEMPOTENCY_CONFLICT`)." },
      422: { description: "Routing finds no eligible provider (`NO_ELIGIBLE_PROVIDER`), or the request's own routing excludes the provider it names (`PROVIDER_NOT_ELIGIBLE`); no job was created." },
    },
    handler: submitJob,
  },
  {
    method: "GET",
    path: "/v1/jobs",
    operationId: "listJobs",
    summary: "List jobs oldest first, a page at a time.",
    auth: "bearer",
    body: "none",
    parameters: [
      { name: "limit", in: "query", description: "Jobs per page (default 50, at most 200).", schema: { type: "integer", minimum: 1, maximum: 200 } },
      { name: "cursor", in: "query", description: "The `nextCursor` of the previous page.", schema: { type: "string" } },
      { name: "state", in: "query", description: "Only jobs in this state (several separated by commas).", schema: { type: "string" } },
      {
        name: "correlationId",
        in: "query",
        description: "Only jobs whose correlation id (the top-level one, else the caller context's) equals this value exactly.",
        schema: { type: "string" },
      },
    ],
    responses: {
      200: { description: "One page of jobs.", schema: envelope({ jobs: { type: "array", items: ref("Job") }, nextCursor: { type: ["string", "null"] } }, ["jobs", "nextCursor"]) },
      400: { description: "An invalid limit, cursor or state." },
    },
    handler: (ctx) => {
      const parsed = parseJobsQuery(ctx.query);
      if (!parsed.ok) return fail(parsed.failure);
      const { states, correlationId } = parsed.query;
      const jobs = ctx.store.listJobs({ ...(states ? { state: states } : {}), ...(correlationId !== null ? { correlationId } : {}) });
      const page = pageOfJobs(jobs, parsed.query);
      return ok(200, { jobs: page.jobs, nextCursor: page.nextCursor });
    },
  },
  {
    method: "GET",
    path: "/v1/jobs/{id}",
    operationId: "getJob",
    summary: "One job.",
    auth: "bearer",
    body: "none",
    responses: { 200: { description: "The job.", schema: JOB_RESPONSE }, 404: JOB_ERRORS[404] },
    handler: (ctx) => {
      const job = ctx.store.getJob(ctx.params.id);
      return job ? ok(200, { job }) : fail(jobNotFound(ctx.params.id));
    },
  },
  {
    method: "POST",
    path: "/v1/jobs/{id}/cancel",
    operationId: "cancelJob",
    summary: "Cancel a job; one at a provider is cancelled there when the provider can.",
    auth: "bearer",
    body: "json",
    request: { description: "No fields are needed.", required: false, schema: { type: "object" } },
    responses: { 200: { description: "The job after the cancel.", schema: JOB_RESPONSE }, ...JOB_ERRORS },
    handler: async (ctx) => {
      const result = await ctx.engine.cancel(ctx.params.id);
      return result.ok ? ok(200, { job: result.job }) : fail(result.failure);
    },
  },
  {
    method: "POST",
    path: "/v1/jobs/{id}/retry",
    operationId: "retryJob",
    summary: "Retry a failed job; one whose external state is unknown needs `acknowledgeUnknown`.",
    auth: "bearer",
    body: "json",
    request: {
      description: "Optionally acknowledge that a job of unknown external state may run twice.",
      required: false,
      schema: { type: "object", properties: { acknowledgeUnknown: { type: "boolean" } } },
    },
    responses: { 200: { description: "The job after the retry.", schema: JOB_RESPONSE }, ...JOB_ERRORS },
    handler: async (ctx) => {
      const result = await ctx.engine.retry(ctx.params.id, { acknowledgeUnknown: ctx.body.acknowledgeUnknown === true });
      return result.ok ? ok(200, { job: result.job }) : fail(result.failure);
    },
  },
  {
    method: "POST",
    path: "/v1/jobs/{id}/approve",
    operationId: "approveJob",
    summary:
      "Approve a job that waits for approval; it is recorded as approved over HTTP. Takes the approval token, not the API token, and is refused when the runtime runs without authentication.",
    auth: "approval",
    body: "json",
    request: { description: "No fields are needed.", required: false, schema: { type: "object" } },
    responses: {
      200: { description: "The job after the approval.", schema: JOB_RESPONSE },
      403: { description: "Not the approval token, or the runtime runs without authentication (`APPROVAL_NOT_ALLOWED`); the job keeps waiting." },
      ...JOB_ERRORS,
    },
    handler: async (ctx) => {
      const result = await ctx.engine.approve(ctx.params.id, "http");
      return result.ok ? ok(200, { job: result.job }) : fail(result.failure);
    },
  },
  {
    method: "GET",
    path: "/v1/jobs/{id}/events",
    operationId: "getJobEvents",
    summary:
      "The job's events as Server-Sent Events (`id` is the event seq); the stream ends once the job is terminal. Resume with `Last-Event-ID` or `lastEventId`. With `Accept: application/json` the events are returned once.",
    auth: "bearer",
    body: "none",
    parameters: [
      { name: "Last-Event-ID", in: "header", description: "Send only the events after this seq.", schema: { type: "string", pattern: "^\\d+$" } },
      { name: "lastEventId", in: "query", description: "The same as the Last-Event-ID header.", schema: { type: "string", pattern: "^\\d+$" } },
    ],
    responses: {
      200: {
        description: "A `text/event-stream` of job events, or with `Accept: application/json` the events at once.",
        contentType: "text/event-stream",
        schema: { type: "string", description: "Frames `id: <seq>`, `event: <type>`, `data: <JobEvent JSON>`." },
      },
      400: { description: "A malformed Last-Event-ID." },
      404: JOB_ERRORS[404],
    },
    handler: jobEvents,
  },
  {
    method: "GET",
    path: "/v1/jobs/{id}/receipt",
    operationId: "getJobReceipt",
    summary: "The receipt of a job that ran.",
    auth: "bearer",
    body: "none",
    responses: {
      200: { description: "The receipt.", schema: envelope({ jobId: { type: "string" }, receipt: RECEIPT_SCHEMA }, ["jobId", "receipt"]) },
      404: { description: "No such job (`JOB_NOT_FOUND`), or it has no receipt yet (`RECEIPT_NOT_FOUND`)." },
    },
    handler: (ctx) => {
      const job = ctx.store.getJob(ctx.params.id);
      return job ? receiptOf(job) : fail(jobNotFound(ctx.params.id));
    },
  },
  {
    method: "GET",
    path: "/v1/receipts/{executionId}",
    operationId: "getReceipt",
    summary: "A receipt by its execution id.",
    auth: "bearer",
    body: "none",
    responses: {
      200: { description: "The receipt and the job that ran it.", schema: envelope({ jobId: { type: "string" }, receipt: RECEIPT_SCHEMA }, ["jobId", "receipt"]) },
      404: { description: "No receipt has this execution id (`RECEIPT_NOT_FOUND`)." },
    },
    handler: (ctx) => {
      const id = ctx.params.executionId;
      const job = ctx.store.listJobs().find((candidate) => candidate.receipt?.executionId === id);
      if (!job) return fail(httpApiError("RECEIPT_NOT_FOUND", `No receipt ${id}.`, "Get a job's receipt with GET /v1/jobs/{id}/receipt.", { executionId: id }));
      return receiptOf(job);
    },
  },
  {
    method: "POST",
    path: "/v1/workflows/validate",
    operationId: "validateWorkflow",
    summary: "Validate a workflow definition and its inputs, and run the contract's checks on the steps that depend on no other step.",
    auth: "bearer",
    body: "json",
    request: { description: "A workflow definition and its inputs.", required: true, schema: ref("WorkflowRequest") },
    responses: {
      200: {
        description: "The checked workflow and its plan.",
        schema: envelope({ name: { type: "string" }, version: { type: "string" }, workflow: { type: "object" }, inputs: { type: "object" }, plan: { type: "object" } }, ["name", "version", "workflow", "inputs", "plan"]),
      },
      400: { description: "The definition or the inputs are invalid." },
      403: { description: "The policy or the path rules refuse a step." },
    },
    handler: (ctx) => workflowRoute(ctx, "validate"),
  },
  {
    method: "POST",
    path: "/v1/workflows/estimate",
    operationId: "estimateWorkflow",
    summary: "Estimate what each step and the whole workflow would cost; nothing runs.",
    auth: "bearer",
    body: "json",
    request: { description: "A workflow definition and its inputs.", required: true, schema: ref("WorkflowRequest") },
    responses: {
      200: { description: "The plan and the estimate.", schema: envelope({ plan: { type: "object" }, estimate: { type: "object" } }, ["plan", "estimate"]) },
      400: { description: "The definition or the inputs are invalid." },
    },
    handler: (ctx) => workflowRoute(ctx, "estimate"),
  },
  {
    method: "POST",
    path: "/v1/workflows/execute",
    operationId: "executeWorkflow",
    summary: "Start a workflow run in the runtime's workflow orchestrator.",
    auth: "bearer",
    body: "json",
    request: { description: "A workflow definition and its inputs.", required: true, schema: ref("WorkflowRequest") },
    responses: {
      201: { description: "The run was started.", schema: envelope({ run: ref("WorkflowRun") }, ["run"]) },
      400: { description: "The definition or the inputs are invalid." },
      402: { description: "The workflow's or the shared budget refuses it." },
      403: { description: "The policy or the path rules refuse a step." },
    },
    handler: executeWorkflow,
  },
  {
    method: "GET",
    path: "/v1/workflows/runs/{runId}",
    operationId: "getWorkflowRun",
    summary: "One workflow run, with its receipt once it ended.",
    auth: "bearer",
    body: "none",
    responses: {
      200: { description: "The run.", schema: envelope({ run: ref("WorkflowRun") }, ["run"]) },
      404: { description: "No such run (`WORKFLOW_RUN_NOT_FOUND`)." },
    },
    handler: (ctx) => {
      const run = ctx.store.getWorkflowRun(ctx.params.runId);
      if (!run) return fail(workflowError("WORKFLOW_RUN_NOT_FOUND", `No workflow run ${ctx.params.runId}.`, undefined, { runId: ctx.params.runId }));
      return ok(200, { run });
    },
  },
  {
    method: "POST",
    path: "/v1/artifacts",
    operationId: "uploadArtifact",
    summary: "Upload bytes into the content-addressed artifact store; the body is streamed to disk, never held whole.",
    auth: "bearer",
    body: "stream",
    request: { description: "The raw bytes; Content-Type is used when the bytes do not identify their type.", required: true, contentType: "application/octet-stream", schema: { type: "string", format: "binary" } },
    responses: {
      201: { description: "The stored artifact.", schema: envelope({ artifact: ref("Artifact") }, ["artifact"]) },
      400: { description: "An empty upload, or one that did not match its Content-Length." },
      413: { description: "Larger than the runtime's upload limit (`PAYLOAD_TOO_LARGE`)." },
    },
    handler: uploadArtifact,
  },
  {
    method: "POST",
    path: "/v1/artifacts/import",
    operationId: "importArtifact",
    summary:
      "Put a file into the artifact store from a local path inside an allowed root, or from a public http or https URL (SSRF-guarded: private, loopback and link-local addresses are refused, redirects are checked hop by hop).",
    auth: "bearer",
    body: "json",
    request: {
      description: "Exactly one of `path` (absolute, or relative to an allowed root) and `url`.",
      required: true,
      schema: {
        type: "object",
        properties: {
          schemaVersion: { type: "string", const: CONTRACT_VERSION },
          path: { type: "string", description: "A file inside one of the runtime's allowed roots, symlinks followed." },
          url: { type: "string", format: "uri", description: "An http or https URL on a public address." },
        },
        oneOf: [{ required: ["path"] }, { required: ["url"] }],
      },
    },
    responses: {
      201: { description: "The stored artifact, as an upload returns it.", schema: envelope({ artifact: ref("Artifact") }, ["artifact"]) },
      400: { description: "Neither or both of path and url, or no file at the path." },
      403: { description: "The path is outside the allowed roots (`PATH_NOT_ALLOWED`), or the URL is refused by the SSRF rules (`URL_NOT_ALLOWED`)." },
      413: { description: "Larger than the runtime's upload limit (`PAYLOAD_TOO_LARGE`)." },
      502: { description: "The remote host could not be reached or did not answer 2xx (`REMOTE_FETCH_FAILED`)." },
    },
    handler: importArtifact,
  },
  {
    method: "GET",
    path: "/v1/artifacts/{sha256}",
    operationId: "downloadArtifact",
    summary: "Download an artifact by its sha256; a job's output can be downloaded by its hash.",
    auth: "bearer",
    body: "none",
    responses: {
      200: { description: "The bytes, with an ETag of their hash.", contentType: "application/octet-stream", schema: { type: "string", format: "binary" } },
      400: { description: "The id is not a sha256 hex digest." },
      404: { description: "No such artifact (`ARTIFACT_NOT_FOUND`)." },
    },
    handler: downloadArtifact,
  },
];

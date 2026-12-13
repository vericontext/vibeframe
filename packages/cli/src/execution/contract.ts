/**
 * The execution contract: what a caller can ask VibeFrame to run, how it
 * asks, and the receipt it gets back.
 *
 * A caller lists capability descriptors (one per operation), sends one
 * execution request, and receives one receipt recording what ran, what it
 * read and wrote (by content hash), what it cost and on what basis, and
 * whether the outputs passed technical validation. The JSON Schemas for
 * these shapes live in `packages/cli/schemas/execution/` and carry the same
 * `schemaVersion`; bump CONTRACT_VERSION and the schemas together.
 */

import type { StructuredError } from "../commands/output.js";
import type { CostStatus, PolicyDecision, Reservation } from "../policy/accounting.js";
import type { OutcomeContract, ReceiptOutcome } from "./outcome.js";
import type { RoutingDecision, RoutingRequest } from "./routing.js";

export const CONTRACT_VERSION = "1";

export const OPERATION_IDS = ["image.generate", "media.resize", "media.thumbnail", "media.inspect", "media.transcode", "video.generate"] as const;
export type OperationId = (typeof OPERATION_IDS)[number];

export function isOperationId(value: string): value is OperationId {
  return (OPERATION_IDS as readonly string[]).includes(value);
}

/** The subset of JSON Schema a parameter is described with. */
export interface ParameterSchema {
  type: "string" | "integer" | "number";
  description: string;
  enum?: string[];
  pattern?: string;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  /**
   * Set on a parameter that names a file: `input` is read (and must exist),
   * `output` is written (and must not exist). Its media types are the
   * operation's inputMediaTypes or outputMediaTypes.
   */
  file?: "input" | "output";
}

export interface ParametersSchema {
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, ParameterSchema>;
}

export type CostKind = "free" | "paid";
/**
 * `sync` operations run to their receipt in one call (`vibe operation
 * execute`); `async` ones start work at a provider that finishes later and
 * run only as durable jobs (`vibe job submit`).
 */
export type ExecutionMode = "sync" | "async";
export type Location = "local" | "remote";

export interface ProviderModel {
  id: string;
  label: string;
  aliases: string[];
  status: string;
}

export interface ProviderDescriptor {
  id: string;
  /** True for the built-in deterministic provider that calls nothing. */
  mock: boolean;
  location: Location;
  cost: CostKind;
  /** Catalog models this provider serves for the operation; empty for the mock. */
  models: ProviderModel[];
  defaultModel: string | null;
  /** The request parameters this provider accepts. */
  parameters: string[];
  /** Set when this provider runs in another mode than the operation's, e.g. the mock video provider runs sync. */
  executionMode?: ExecutionMode;
}

export interface CapabilityDescriptor {
  schemaVersion: typeof CONTRACT_VERSION;
  operation: OperationId;
  capabilityVersion: string;
  description: string;
  inputMediaTypes: string[];
  outputMediaTypes: string[];
  parameters: ParametersSchema;
  /** Empty for operations that run locally without a provider. */
  providers: ProviderDescriptor[];
  executionMode: ExecutionMode;
  cost: { kind: CostKind; basis: string; unit: string };
  /** Where the default provider runs; each provider states its own. */
  location: Location;
}

export interface ExecutionRequest {
  schemaVersion?: typeof CONTRACT_VERSION;
  operation: string;
  params: Record<string, unknown>;
  /**
   * How to choose the provider when the params name none: a selection
   * policy, an execution placement and a maximum cost (see routing.ts). A
   * provider named in the params is honoured or refused, never replaced.
   */
  routing?: RoutingRequest;
  /**
   * What the artifact must be (requirements measured with ffprobe), how
   * many attempts a durable job may make to meet it, and the most they may
   * cost together (see outcome.ts). Without it a request runs and is
   * receipted as before.
   */
  outcome?: OutcomeContract;
}

export interface ExecutionContext {
  /** Relative paths in the request resolve against this directory. */
  cwd: string;
  via: "cli" | "mcp" | "http";
  /** The runtime state directory whose `policy.json` governs the request. Default: `resolveStateDir()`. */
  stateDir?: string;
  /**
   * For an `http` caller: the directories, besides `cwd` (the job
   * workspace) and, for inputs, the artifact store, that its file
   * parameters may name. Ignored for other callers.
   */
  allowedRoots?: string[];
  /** The number of the attempt about to start (the first is 1), for the policy's maximum attempts. Omitted outside a job. */
  attempts?: number;
  /**
   * Set by the job engine: the request runs as a durable job, whose artifact
   * store keeps its outputs. A provider that writes its result on this
   * machine (the mock video provider) may then be given no output, as a
   * remote provider may, and the result is kept only in the store.
   */
  inJob?: boolean;
  /**
   * Providers this job already failed on: routing treats each as not
   * eligible (`failed_attempt`). Set by the job engine when it falls back
   * to the next candidate.
   */
  excludeProviders?: string[];
  /**
   * A later attempt of a durable job under an outcome contract: the output
   * an earlier attempt delivered (absolute path) and the sha256 of what it
   * delivered there. The output check lets this attempt replace that file
   * while it still holds exactly those bytes; any other existing file is
   * refused as always. Set only by the job engine.
   */
  replaceOutput?: { path: string; sha256: string };
}

export type ArtifactMediaType = "image" | "video" | "audio" | "other";

export interface Artifact {
  role: "input" | "output";
  /** Absolute path. */
  path: string;
  hash: { algorithm: "sha256"; value: string };
  bytes: number;
  mediaType: ArtifactMediaType;
  /** Detected from the file's magic bytes, not its extension. */
  mimeType: string;
  width?: number;
  height?: number;
}

export type CostBasis = "none" | "reported" | "metered" | "estimate" | "upper-bound";

export interface ReceiptCost {
  usd: number;
  currency: "USD";
  basis: CostBasis;
  /** True when the figure is what the provider reported or what was metered. */
  verified: boolean;
}

export type CheckName = "exists" | "mime" | "dimensions";

export interface ValidationCheck {
  name: CheckName;
  status: "passed" | "failed";
  expected?: string;
  actual?: string;
}

/** The fields a caller context may carry. */
export const CALLER_FIELDS = ["application", "correlationId", "externalProjectRef"] as const;
export type CallerField = (typeof CALLER_FIELDS)[number];
/** The longest value a caller context field may hold, in characters. */
export const MAX_CALLER_FIELD_LENGTH = 256;

/**
 * The submitting application's own context for a job: which application
 * sent it, its correlation id, and its reference to the project the job
 * belongs to. Opaque to VibeFrame: stored and returned as given, compared
 * only for equality (the correlation id, when listing), and never used to
 * decide anything or to build a path, a URL or a provider parameter.
 */
export type CallerContext = Partial<Record<CallerField, string>>;

/**
 * Why a value is not a caller context (an object of the known fields, each
 * a non-empty string of bounded length), or undefined when it is one. The
 * one check behind the API, the loopback transport and `vibe job submit`.
 */
export function callerContextProblem(value: unknown): { message: string; suggestion?: string } | undefined {
  const fields = `Its fields are ${CALLER_FIELDS.join(", ")}.`;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { message: "caller must be a JSON object.", suggestion: fields };
  for (const [name, member] of Object.entries(value)) {
    if (!(CALLER_FIELDS as readonly string[]).includes(name)) return { message: `caller has an unknown field "${name}".`, suggestion: fields };
    if (typeof member !== "string" || member.length === 0 || member.length > MAX_CALLER_FIELD_LENGTH) {
      return { message: `caller.${name} must be a non-empty string of at most ${MAX_CALLER_FIELD_LENGTH} characters.` };
    }
  }
  return undefined;
}

/** The runtime that ran a job, by its stable id (see `jobs/paths.ts`); an identifier, never a credential. */
export interface RuntimeIdentity {
  id: string;
}

export interface Receipt {
  schemaVersion: typeof CONTRACT_VERSION;
  executionId: string;
  operation: OperationId;
  /**
   * `partial` only under an outcome contract: the run delivered whole
   * artifacts, but they do not meet a requirement (or there are fewer than
   * asked for).
   */
  status: "completed" | "partial" | "failed";
  /** The parameters as asked. */
  request: Record<string, unknown>;
  provider: string | null;
  model: string | null;
  inputs: Artifact[];
  outputs: Artifact[];
  timing: { startedAt: string; finishedAt: string; durationMs: number };
  cost: ReceiptCost;
  validation: {
    technical: { status: "passed" | "failed" | "skipped"; checks: ValidationCheck[] };
    /** `performed` only when an outcome contract's semantic evaluator ran; its result is in `outcome.semantic`. */
    semantic: { status: "not-performed" | "performed" };
  };
  /** Operation data that is not a file, e.g. the probe of media.inspect. */
  result?: Record<string, unknown>;
  /** The take a paid generation recorded; its cost is the take's. */
  takeId?: string;
  /** The durable job that ran this execution, when it ran as one. */
  jobId?: string;
  /** The caller context the job was submitted with, as given. Absent when it had none. */
  caller?: CallerContext;
  /** The runtime that ran the job. Absent on an execution outside a runtime. */
  runtime?: RuntimeIdentity;
  /** What the policy decided, what the budget held, and where the cost ended up. */
  accounting?: ReceiptAccounting;
  /** How the provider was chosen: every candidate with its reason, the winner and the rule. Absent on receipts from before routing. */
  routing?: RoutingDecision;
  /** The outcome contract, the four verdicts, the semantic record and every attempt's evidence. Absent on a request without a contract. */
  outcome?: ReceiptOutcome;
  error?: { code: string; message: string; kind?: string };
}

/**
 * The policy and budget side of a receipt. Amounts are decimal-string USD;
 * `cost.usd` is absent when the cost is `unknown`. The receipt's own
 * `cost` (a float with its basis) is unchanged beside it.
 */
export interface ReceiptAccounting {
  policy: PolicyDecision;
  /** The amount the shared budget held for this run and how it ended; null when nothing was reserved. */
  reservation: Reservation | null;
  cost: { status: CostStatus; usd?: string; basis: CostBasis };
}

/** A run returns a receipt (which may be failed); a rejected request returns a structured error. */
export type ExecutionResult = { ok: true; receipt: Receipt } | { ok: false; failure: StructuredError };

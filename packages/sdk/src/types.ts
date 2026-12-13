/**
 * Request and response types of the VibeFrame execution API (`/v1`), written
 * by hand to match what the runtime serves. The OpenAPI document at
 * `packages/cli/schemas/api/openapi.json` is the reference for the wire
 * shapes; these types name the parts a client reads.
 */

/** The schema version this client speaks; sent on every request. */
export const SCHEMA_VERSION = "1";
export const SCHEMA_VERSION_HEADER = "VibeFrame-Schema-Version";

// ── capabilities, providers, models ────────────────────────────────────────

export type OperationId = "image.generate" | "media.resize" | "media.thumbnail" | "media.inspect" | "media.transcode" | "video.generate";
export type ExecutionMode = "sync" | "async";
export type Location = "local" | "remote";
export type CostKind = "free" | "paid";

export interface ParameterSchema {
  type: "string" | "integer" | "number";
  description: string;
  enum?: string[];
  pattern?: string;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  /** Set on a parameter that names a file: `input` is read, `output` is written. */
  file?: "input" | "output";
}

export interface ParametersSchema {
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, ParameterSchema>;
}

export interface ProviderModel {
  id: string;
  label: string;
  aliases: string[];
  status: string;
}

export interface ProviderDescriptor {
  id: string;
  mock: boolean;
  location: Location;
  cost: CostKind;
  models: ProviderModel[];
  defaultModel: string | null;
  parameters: string[];
  executionMode?: ExecutionMode;
}

export interface CapabilityDescriptor {
  schemaVersion: string;
  operation: OperationId;
  capabilityVersion: string;
  description: string;
  inputMediaTypes: string[];
  outputMediaTypes: string[];
  parameters: ParametersSchema;
  providers: ProviderDescriptor[];
  executionMode: ExecutionMode;
  cost: { kind: CostKind; basis: string; unit: string };
  location: Location;
}

/** A provider as `GET /v1/providers` lists it. */
export interface ProviderSummary {
  id: string;
  mock: boolean;
  location: Location;
  cost: CostKind;
  operations: string[];
  models: string[];
}

/** A catalog model as `GET /v1/models` lists it. */
export interface ModelSummary {
  id: string;
  provider: string;
  label: string;
  aliases: string[];
  status: string;
  default: boolean;
  operations: string[];
}

// ── policy and cost ────────────────────────────────────────────────────────

export interface CostEstimate {
  status: "estimated" | "unknown";
  /** Decimal-string USD; absent when the status is `unknown`. */
  usd?: string;
  basis: string;
  source: string;
}

export interface PolicyDecision {
  outcome: "allowed" | "approval_required";
  rules: string[];
  approvedBy?: { via: JobVia; at: string };
}

export interface Reservation {
  /** Decimal-string USD. */
  usd: string;
  state: "reserved" | "committed" | "confirmed" | "released";
}

/** A refusal as the runtime's executors express it (the CLI's error envelope). */
export interface RuntimeRefusal {
  error: string;
  message?: string;
  code: string;
  exitCode: number;
  suggestion?: string;
  retryable: boolean;
  errorKind?: string;
  data?: Record<string, unknown>;
}

// ── operations ─────────────────────────────────────────────────────────────

/** An execution request. */
export interface OperationRequest {
  /** An `OperationId`; a string, so the runtime (not the client) refuses one it does not serve. */
  operation: string;
  params?: Record<string, unknown>;
  /** An absolute directory inside one of the runtime's allowed roots; default a runtime-owned workspace. */
  cwd?: string;
}

export interface ValidatedOperation {
  operation: OperationId;
  provider: string | null;
  model: string | null;
  location: Location;
  executionMode: ExecutionMode;
  decision: PolicyDecision;
  estimate: CostEstimate;
}

export interface OperationEstimate {
  operation: OperationId;
  provider: string | null;
  model: string | null;
  location: Location;
  executionMode: ExecutionMode;
  estimate: CostEstimate;
  /** Null when the policy would refuse the request. */
  decision: PolicyDecision | null;
  /** The refusal the policy would give; null when it would not refuse. */
  refusal: RuntimeRefusal | null;
}

// ── receipts ───────────────────────────────────────────────────────────────

export interface ContentHash {
  algorithm: "sha256";
  value: string;
}

/** A file a receipt records as read or written. */
export interface ReceiptArtifact {
  role: "input" | "output";
  path: string;
  hash: ContentHash;
  bytes: number;
  mediaType: "image" | "video" | "audio" | "other";
  mimeType: string;
  width?: number;
  height?: number;
}

export type CostBasis = "none" | "reported" | "metered" | "estimate" | "upper-bound";

export interface ValidationCheck {
  name: "exists" | "mime" | "dimensions";
  status: "passed" | "failed";
  expected?: string;
  actual?: string;
}

/**
 * The submitting application's own context for a job: which application
 * sent it, its correlation id, and its reference to the project the job
 * belongs to. Each member is a non-empty string of at most 256 characters.
 * The runtime stores it as given and returns it on the job, its events and
 * its receipt; it compares only the correlation id, by equality, when a
 * list filters on it, and never reads it otherwise.
 */
export interface CallerContext {
  application?: string;
  correlationId?: string;
  externalProjectRef?: string;
}

/** The runtime that ran a job, by its stable id: an identifier, not a credential. */
export interface RuntimeIdentity {
  id: string;
}

export interface Receipt {
  schemaVersion: string;
  executionId: string;
  operation: OperationId;
  status: "completed" | "failed";
  request: Record<string, unknown>;
  provider: string | null;
  model: string | null;
  inputs: ReceiptArtifact[];
  outputs: ReceiptArtifact[];
  timing: { startedAt: string; finishedAt: string; durationMs: number };
  cost: { usd: number; currency: "USD"; basis: CostBasis; verified: boolean };
  validation: {
    technical: { status: "passed" | "failed" | "skipped"; checks: ValidationCheck[] };
    semantic: { status: "not-performed" };
  };
  result?: Record<string, unknown>;
  takeId?: string;
  jobId?: string;
  /** The caller context the job was submitted with, as given; absent when it had none. */
  caller?: CallerContext;
  /** The runtime that ran the job; absent on an execution outside a runtime. */
  runtime?: RuntimeIdentity;
  accounting?: {
    policy: PolicyDecision;
    reservation: Reservation | null;
    cost: { status: "estimated" | "reserved" | "committed" | "confirmed" | "unknown"; usd?: string; basis: CostBasis };
  };
  error?: { code: string; message: string; kind?: string };
}

// ── jobs ───────────────────────────────────────────────────────────────────

export type JobState =
  | "waiting_approval"
  | "queued"
  | "running"
  | "submitting"
  | "waiting_external"
  | "cancel_requested"
  | "collecting"
  | "unknown_external_state"
  | "completed"
  | "failed"
  | "cancelled";

export const TERMINAL_JOB_STATES: readonly JobState[] = ["completed", "failed", "cancelled"];

export function isTerminalJobState(state: JobState | undefined): boolean {
  return state !== undefined && TERMINAL_JOB_STATES.includes(state);
}

/** Where a job was submitted from. */
export type JobVia = "cli" | "mcp" | "http";

export interface JobRequest {
  operation: string;
  params: Record<string, unknown>;
  cwd: string;
  via: JobVia;
}

export interface JobHistoryEntry {
  from: JobState | null;
  to: JobState;
  at: string;
  reason?: string;
  attempt: number;
}

/** An output a job delivered; `hash.value` is its artifact id. */
export interface JobArtifact {
  hash: ContentHash;
  bytes: number;
  mimeType: string;
  path: string;
  storePath?: string;
}

export interface JobError {
  code: string;
  message: string;
  kind?: string;
}

export interface Job {
  id: string;
  operation: string;
  request: JobRequest;
  requestHash: string;
  provider: string | null;
  model: string | null;
  state: JobState;
  history: JobHistoryEntry[];
  attempts: number;
  artifacts: JobArtifact[];
  error: JobError | null;
  cancelError?: JobError | null;
  idempotencyKey: string | null;
  /** The top-level correlation id the job was submitted with, else its caller context's. */
  correlationId?: string;
  /** The caller context the job was submitted with, as given; absent when it had none. */
  caller?: CallerContext;
  receipt: Receipt | null;
  estimate?: CostEstimate;
  reservation?: Reservation | null;
  policy?: PolicyDecision | null;
  workflow?: { runId: string; stepId: string };
  createdAt: string;
  updatedAt: string;
}

/** One committed job event; `seq` is store-wide and strictly increasing. */
export interface JobEvent {
  seq: number;
  jobId: string;
  at: string;
  type: string;
  /** The job's state after the event. */
  state?: JobState;
  data?: Record<string, unknown>;
  /** The job's caller context, on every event of a job that has one. */
  caller?: CallerContext;
}

export interface SubmitJobRequest {
  /** An `OperationId`; a string, so the runtime (not the client) refuses one it does not serve. */
  operation: string;
  params: Record<string, unknown>;
  /** The same key with the same request returns the same job (`replay: true`). */
  idempotencyKey?: string;
  /**
   * Your own reference for the job, returned on it. An alias of
   * `caller.correlationId`: send one of them, or the same value in both.
   */
  correlationId?: string;
  /** Your application's context for the job, stored and returned as given (on the job, its events and its receipt). */
  caller?: CallerContext;
  /** An absolute directory inside one of the runtime's allowed roots; default a runtime-owned workspace. */
  cwd?: string;
}

export interface SubmitJobResult {
  job: Job;
  /** True when the idempotency key already named this request's job and nothing new was submitted. */
  replay: boolean;
}

export interface ListJobsOptions {
  /** Jobs per page (the runtime's default is 50, at most 200). */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
  /** Only jobs in this state, or in any of these states. */
  state?: JobState | JobState[];
  /** Only jobs whose correlation id (the top-level one, else the caller context's) equals this value exactly. */
  correlationId?: string;
}

export interface JobPage {
  jobs: Job[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface WaitOptions {
  /** Reject with a `TIMEOUT` error after this long. Default: no timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SubscribeOptions {
  /** Yield only the events after this seq. */
  lastEventId?: number;
  signal?: AbortSignal;
  /** How often to reconnect when the stream drops before a terminal event (default 5). */
  maxReconnects?: number;
  /** The wait before the first reconnect, doubled each time (default 100 ms). */
  reconnectDelayMs?: number;
}

// ── artifacts ──────────────────────────────────────────────────────────────

/** An artifact in the runtime's content-addressed store. */
export interface ArtifactRef {
  /** The sha256 hex digest of the bytes. */
  id: string;
  sha256: string;
  bytes: number;
  mimeType: string;
  /** Where the runtime keeps the bytes; a job's input parameter may name it. */
  path?: string;
}

export interface UploadOptions {
  /** Sent as Content-Type; the runtime prefers what the bytes identify as. */
  mimeType?: string;
}

export type UploadBody = ReadableStream<Uint8Array> | Blob | Uint8Array;

export interface ArtifactDownload {
  /** The bytes as a stream; read it once. */
  body: ReadableStream<Uint8Array>;
  /** The byte length the runtime declared, when it did. */
  bytes: number | undefined;
  mimeType: string;
  /** The response itself, for headers such as ETag. */
  response: Response;
}

// ── errors ─────────────────────────────────────────────────────────────────

/** The `error` object of an error response body. */
export interface ApiErrorObject {
  code: string;
  message: string;
  suggestion?: string;
  retryable: boolean;
  errorKind?: string;
  exitCode: number;
  data?: Record<string, unknown>;
}

export interface ApiErrorBody {
  schemaVersion: string;
  error: ApiErrorObject;
}

// ── health ─────────────────────────────────────────────────────────────────

export interface Health {
  status: "ok";
  version: string;
  /** The state directory's stable runtime id, which receipts carry as `runtime.id`; an identifier, not a credential. */
  runtimeId: string;
  pid: number;
  stateDir: string;
  counts: Partial<Record<JobState, number>>;
}

// ── client ─────────────────────────────────────────────────────────────────

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** The runtime's API URL, e.g. `http://127.0.0.1:8787` (the `apiUrl` of `vibe runtime start --json`). */
  baseUrl: string;
  /** The runtime's API token; omit only for a runtime started with `--api-no-auth`. */
  token?: string;
  /**
   * The runtime's approval token (its `api-approval-token` file), sent only by
   * `jobs.approve`, which takes no other credential. Give it only to a client
   * a person drives: whoever holds it can clear a job's spend.
   */
  approvalToken?: string;
  /** A `fetch` to use instead of the platform's. */
  fetch?: FetchLike;
}

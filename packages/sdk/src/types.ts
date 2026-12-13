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

// ── routing ────────────────────────────────────────────────────────────────

/** How to choose a provider: the lowest catalog estimate, or the first eligible one in `prefer`. */
export type RoutingPolicy = "cheapest" | "preference";

/** Where a request may run. */
export type Placement = "local_only" | "cloud_only" | "prefer_local" | "prefer_cloud" | "any";

/**
 * A request's `routing` member: how to choose the provider when `params`
 * names none. Every member is optional; `prefer` without `policy` means
 * `preference`. A provider named in `params` is honoured or refused, never
 * replaced.
 */
export interface RoutingRequest {
  policy?: RoutingPolicy;
  /** Provider ids, most preferred first; each must be listed for the operation. */
  prefer?: string[];
  execution?: Placement;
  /** The most one run may cost, decimal-string USD such as `"0.05"`; a provider priced above it, or not priced, is not eligible. */
  maxCostUsd?: string;
}

/** How the winner was chosen: the provider the request named, the resolver's default, or the stated policy. */
export type RoutingDecisionPolicy = "explicit" | "default" | RoutingPolicy;

/** Why a candidate is or is not eligible. */
export type RoutingReasonCode =
  | "eligible"
  | "named_only"
  | "not_requested"
  | "failed_attempt"
  | "not_listed"
  | "unsupported_parameter"
  | "unknown_model"
  | "retired_model"
  | "unsupported_request"
  | "missing_key"
  | "backend_unavailable"
  | "placement"
  | "policy"
  | "unknown_cost"
  | "over_max_cost";

export interface RoutingReason {
  code: RoutingReasonCode;
  message: string;
  /** The policy rule that refused the candidate, for `policy`. */
  rule?: string;
}

/** One candidate in a routing decision. */
export interface RoutingCandidate {
  /** Null for a local operation that runs without a provider. */
  provider: string | null;
  model: string | null;
  location: Location;
  /** Null when the candidate was not priced. */
  estimate: CostEstimate | null;
  eligible: boolean;
  reason: RoutingReason;
}

/** One retryable failure of a routed job's attempt, and whether the job moved to the next candidate. */
export interface RoutingFallbackStep {
  attempt: number;
  from: string;
  to: string | null;
  /** The provider error kind of the failure. */
  kind: string;
  outcome: "taken" | "refused";
  reason?: "budget" | "no_candidate" | "outcome_unknown";
  /** Decimal-string USD. */
  estimateUsd?: string;
  /** Decimal-string USD. */
  remainingUsd?: string;
}

/**
 * How a request's provider was chosen: every candidate with its
 * eligibility, reason and estimate, the winner and the rule. The same
 * request, policy and keys give a deep-equal decision on every surface;
 * it carries no timestamp or id.
 */
export interface RoutingDecision {
  version: "1";
  operation: OperationId;
  requested: { provider: string | null; model: string | null };
  policy: RoutingDecisionPolicy;
  prefer?: string[];
  /** `effective` is `none` when the request asks for cloud only and the policy allows only local work. */
  placement: { requested: Placement | null; policyLocalOnly: boolean; effective: Placement | "none" };
  maxCostUsd?: string;
  /** In the capability descriptor's order. */
  candidates: RoutingCandidate[];
  /** Null when no candidate is eligible. */
  winner: { provider: string | null; model: string | null; location: Location } | null;
  rule: string;
  /** Under prefer_local / prefer_cloud: true when the other side's candidate was used. */
  placementFallback?: boolean;
  /** On a durable job: each retryable failure and whether the job moved on. */
  fallback?: RoutingFallbackStep[];
}

// ── outcome contracts ──────────────────────────────────────────────────────

/** What the output must be. Every member is optional; each one given is measured on the output with ffprobe. */
export interface OutcomeRequirements {
  /** The MIME type of the output's bytes, one of the operation's output media types, e.g. `video/mp4`. */
  format?: string;
  /** The exact pixel size of the output. */
  resolution?: { width: number; height: number };
  /** `W:H`, e.g. `16:9`, met within 1%. */
  aspectRatio?: string;
  /** An inclusive range of seconds with at least one bound, met within 0.1 s on each side. */
  durationSeconds?: { min?: number; max?: number };
  /** `required`: the output has an audio stream. `absent`: it has none. */
  audio?: "required" | "absent";
  /** How many output artifacts the run must deliver. */
  artifactCount?: number;
}

/**
 * A request's `outcome` member: what the output must be, how many attempts
 * a durable job may make to meet it, the most they may cost together, and
 * an optional semantic evaluator. The runtime checks it; a malformed one
 * is a `USAGE_ERROR` before anything runs.
 */
export interface OutcomeContract {
  requirements?: OutcomeRequirements;
  /** How many attempts a durable job may make; default 1. A synchronous execute makes one attempt and refuses a maximum above 1. */
  attempts?: { max: number };
  /** The most every attempt together may cost, decimal-string USD. */
  maxSpendUsd?: string;
  /** The semantic evaluator to run once every deterministic verdict passed; none by default. */
  semantic?: { evaluator: string };
}

/** One measured check of a verdict: what was required and what was found. */
export interface OutcomeCheck {
  name: string;
  status: "passed" | "failed";
  expected: string;
  actual: string;
}

export interface OutcomeVerdict {
  status: "passed" | "failed" | "skipped";
  /** Why the verdict was skipped, or what failed. */
  reason?: string;
  checks: OutcomeCheck[];
}

/** The four deterministic verdicts of one attempt, each a separate member. */
export interface OutcomeVerdicts {
  /** Did the run (the provider call, the FFmpeg step) succeed. */
  execution: OutcomeVerdict;
  /** Is every output a whole, decodable media file. */
  integrity: OutcomeVerdict;
  /** The bytes are the promised type and the requested size. */
  technical: OutcomeVerdict;
  /** Does every output meet each requirement of the contract. */
  compliance: OutcomeVerdict;
}

/** The semantic evaluation: `not_performed` with its reason, or a probabilistic result naming its evaluator. */
export interface SemanticRecord {
  status: "not_performed" | "passed" | "failed";
  reason?: string;
  evaluator?: { id: string; version: string };
  probabilistic?: true;
  score?: number;
  issues?: Array<{ severity: "error" | "warning" | "info"; code: string; message: string; suggestedFix?: string }>;
  limitations?: string[];
  evidence?: string[];
}

/** Why an execution under an outcome contract stopped making attempts. */
export type StopReason = "outcome_met" | "attempts_exhausted" | "budget_exhausted" | "not_retryable" | "stalled" | "approval_rejected";

/** The detail of a stop reason: the failure kind, or the estimate and what remained of the spend limit, as decimal strings. */
export interface StopDetail {
  message?: string;
  kind?: string;
  estimateUsd?: string;
  remainingUsd?: string;
}

/** The evidence of one attempt: what ran, what it wrote, what it cost, and how it was judged. */
export interface AttemptEvidence {
  /** 1 for the first attempt. */
  attempt: number;
  provider: string | null;
  model: string | null;
  outputs: ReceiptArtifact[];
  cost: { status: "confirmed" | "committed" | "unknown"; usd?: string; basis: CostBasis };
  verdicts: OutcomeVerdicts;
  semantic: SemanticRecord;
  error?: { code: string; message: string; kind?: string };
}

/** A receipt's outcome section: the contract, the last attempt's verdicts, and every attempt's evidence. */
export interface ReceiptOutcome {
  contract: OutcomeContract;
  verdicts: OutcomeVerdicts;
  semantic: SemanticRecord;
  attempts: AttemptEvidence[];
  /** How many times the provider (or the local step) was asked to run. */
  submissions: number;
  stopReason: StopReason;
  stopDetail?: StopDetail;
}

/**
 * Where a job under an outcome contract stands in its bounded improvement
 * loop: the evidence of every attempt that ended, why it stopped once it
 * has, and the next attempt while it is queued or waits for approval.
 */
export interface JobOutcome {
  attempts: AttemptEvidence[];
  stopReason?: StopReason;
  stopDetail?: StopDetail;
  pending?: { attempt: number; estimateUsd?: string; waiting?: "approval" };
  /** The receipt of the last attempt that ended, kept while the next one is pending. */
  receipt?: Receipt;
}

/** True when a receipt is `completed`: `partial` (whole output that misses its outcome contract) and `failed` are not. */
export function receiptSucceeded(receipt: Pick<Receipt, "status">): boolean {
  return receipt.status === "completed";
}

// ── operations ─────────────────────────────────────────────────────────────

/** An execution request. */
export interface OperationRequest {
  /** An `OperationId`; a string, so the runtime (not the client) refuses one it does not serve. */
  operation: string;
  params?: Record<string, unknown>;
  /** How to choose the provider when `params` names none. */
  routing?: RoutingRequest;
  /** What the output must be; the receipt records the verdicts in its outcome section. */
  outcome?: OutcomeContract;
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
  /** How the provider was chosen; a job submitted with the same request records the same decision. */
  routing: RoutingDecision;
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
  /** How the provider was chosen; equal to what `validate` returns for the same request. */
  routing: RoutingDecision;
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
  /** `partial` only under an outcome contract: whole output that misses a requirement (or fewer artifacts than asked). Use `receiptSucceeded`. */
  status: "completed" | "partial" | "failed";
  request: Record<string, unknown>;
  provider: string | null;
  model: string | null;
  inputs: ReceiptArtifact[];
  outputs: ReceiptArtifact[];
  timing: { startedAt: string; finishedAt: string; durationMs: number };
  cost: { usd: number; currency: "USD"; basis: CostBasis; verified: boolean };
  validation: {
    technical: { status: "passed" | "failed" | "skipped"; checks: ValidationCheck[] };
    /** `performed` only when an outcome contract's semantic evaluator ran; its result is `outcome.semantic`. */
    semantic: { status: "not-performed" | "performed" };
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
  /** How the provider was chosen; absent on receipts from before routing. */
  routing?: RoutingDecision;
  /** The outcome contract, the four verdicts, the semantic record and every attempt's evidence; absent on a request without a contract. */
  outcome?: ReceiptOutcome;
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
  /** The routing member the job was submitted with; absent when it had none. */
  routing?: RoutingRequest;
  /** The outcome contract the job was submitted with; absent when it had none. */
  outcome?: OutcomeContract;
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
  /** Structured detail, when the error has any (a budget refusal of a routing fallback names the candidate and the amounts). */
  data?: Record<string, unknown>;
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
  /** How the job's provider was chosen, with any fallback steps; copied to its receipt. Absent on jobs written before routing. */
  routing?: RoutingDecision;
  /**
   * The improvement loop of a job with an outcome contract; absent on any
   * other job and before its first attempt ended. A job whose output still
   * misses the contract ends `failed` with error code `OUTCOME_UNMET` and a
   * `partial` receipt.
   */
  outcome?: JobOutcome;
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
  /**
   * How to choose the provider when `params` names none. The job records
   * the decision as `routing`, and after a retryable provider failure may
   * move to the next eligible candidate when the remaining budget covers
   * its estimate and the approval policy allows it.
   */
  routing?: RoutingRequest;
  /**
   * What the output must be, how many attempts may try to meet it and what
   * they may cost together. The runtime may submit the same request again
   * (never a rewritten one) within those bounds, the shared budget and the
   * approval policy; the job's `outcome` lists each attempt's evidence.
   */
  outcome?: OutcomeContract;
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

// ── runtime capabilities ───────────────────────────────────────────────────

/** A local tool the runtime found, with the version it reports (null when unavailable or unstated). */
export interface LocalTool {
  available: boolean;
  version: string | null;
}

/** A configured local generation endpoint, by its origin only (no credentials, path or query). */
export interface LocalEndpointStatus {
  kind: "image";
  source: "env" | "config";
  /** `scheme://host:port`; null when the configured value is not an http(s) URL. */
  origin: string | null;
  /** False for a value that is not an http(s) URL on a loopback host; such an endpoint is never used or contacted. */
  valid: boolean;
  /** Whether one bounded request got any HTTP answer. */
  reachable: boolean;
  /** Why an invalid endpoint is not used. */
  problem?: string;
}

/** What the runtime's machine can run locally (`GET /v1/runtime/capabilities`). */
export interface RuntimeCapabilities {
  ffmpeg: LocalTool;
  ffprobe: LocalTool;
  cpuCount: number;
  memory: { totalBytes: number; freeBytes: number | null };
  /** Free space on the file system that holds the runtime's state directory. */
  disk: { freeBytes: number | null };
  localEndpoints: LocalEndpointStatus[];
  /** How many local jobs run at once; more wait queued while remote jobs still start. */
  localConcurrency: { limit: number; source: "derived" | "option" };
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

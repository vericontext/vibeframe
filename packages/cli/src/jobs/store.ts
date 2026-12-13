/**
 * The durable job store: an append-only transactional journal.
 *
 * `<dir>/jobs.journal` starts with a header line `{type:"header",
 * schemaVersion}`. Every later line is one transaction `{seq, at, ops, crc}`
 * whose crc covers the serialized ops. A commit is one append and one fsync,
 * and the in-memory state changes only after the write succeeded, so a crash
 * mid-write leaves at most a torn last line. On open, a last line that is
 * incomplete or fails its crc is dropped (and truncated away when the store
 * is writable); a bad line anywhere else is `STORE_CORRUPT`.
 *
 * The state is the fold of the journal, held in memory by the single
 * writer (the runtime). Readers open the journal read-only: they never
 * write, and they ignore a line a concurrent writer has not finished.
 *
 * The store holds metadata only. Artifacts are referenced by hash, size,
 * MIME type, and path; media bytes and binary values are refused.
 *
 * The store also keeps the shared budget ledger. A reservation, a settlement
 * or a release is a `budget` op committed in the same transaction as the job
 * put and the event it belongs to, so the journal never holds a reservation
 * without its job, nor settled spend without the reservation it settles. The
 * check that a new reservation fits (`settled + open + usd <= limit`) runs
 * synchronously in the writer before anything is written, so two submits
 * cannot both take the last of the budget. Amounts are decimal strings on
 * disk and bigint micro-dollars in memory (see `policy/money.ts`).
 *
 * A job a workflow step submitted carries `workflow: { runId, stepId }`, and
 * a reservation may name a group (the run) with its own ceiling: the check
 * then also requires `group settled + group open + usd <= group limit`,
 * where the group is every job tagged with that run. The run itself is a
 * `workflow` op, a whole-record put of its `WorkflowRunRecord`.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";

import type { VideoJob, VideoUsage } from "@vibeframe/ai-providers";

import type { CallerContext, Receipt, ReceiptCost } from "../execution/contract.js";
import type { AttemptEvidence, OutcomeContract, StopDetail, StopReason } from "../execution/outcome.js";
import type { RoutingDecision, RoutingRequest } from "../execution/routing.js";
import { crc32 } from "../execution/mock-image.js";
import type {
  BudgetScope,
  BudgetSnapshot,
  CostEstimate,
  PolicyDecision,
  Reservation,
} from "../policy/accounting.js";
import {
  ZERO,
  add,
  compare,
  formatUsd,
  isUsdString,
  parseUsd,
  sub,
  type Usd,
} from "../policy/money.js";
import {
  InvalidTransitionError,
  JOB_STATES,
  canTransition,
  isRetryTransition,
  type JobState,
} from "./states.js";
import { checkStateDir, journalPath } from "./paths.js";
import type { WorkflowRunRecord } from "./workflow-runs.js";

export { JOURNAL_FILE } from "./paths.js";

export const STORE_SCHEMA_VERSION = 6;

/** One ordered step that rewrites the ops of a journal written at `from` into the shape of `from + 1`. */
export interface StoreMigration {
  from: number;
  describe: string;
  up: (ops: JournalOp[]) => JournalOp[];
}

/**
 * Applied in order on open, from the journal's header version up to
 * `STORE_SCHEMA_VERSION`. A schema change bumps the version and appends one
 * entry here.
 */
export const MIGRATIONS: readonly StoreMigration[] = [
  {
    from: 0,
    describe:
      "Baseline. No build wrote version 0; the step is the identity so the rewrite path runs from the first release.",
    up: (ops) => ops,
  },
  {
    from: 1,
    describe:
      "Adds the budget ledger (`budget` ops) and the optional job fields estimate, reservation and policy. A version 1 job carries none of them and reads as a job with no reservation, so its ops stay as they are.",
    up: (ops) => ops,
  },
  {
    from: 2,
    describe:
      "Adds workflow runs (`workflow` ops) and the optional job field workflow, which tags a job with the run and step that submitted it. A version 2 job carries no tag and belongs to no run, so its ops stay as they are.",
    up: (ops) => ops,
  },
  {
    from: 3,
    describe:
      "Adds the `http` origin (a job submitted over the execution API) and the optional job field correlationId, the caller's own reference for the job. A version 3 job came from the CLI or MCP and carries no correlation id, so its ops stay as they are.",
    up: (ops) => ops,
  },
  {
    from: 4,
    describe:
      "Adds the optional job field caller, the submitting application's opaque context (application, correlation id, external project reference). A version 4 job was submitted without one, so its ops stay as they are.",
    up: (ops) => ops,
  },
  {
    from: 5,
    describe:
      "Adds routing: the optional request member routing (the selection policy, placement and maximum cost the job was submitted with), the optional job field routing (the decision, with any fallback steps), the optional job error field data, and the budget step that releases one attempt's hold and reserves the next candidate's in one commit. A version 5 job was submitted without routing, so its ops stay as they are.",
    up: (ops) => ops,
  },
];

export type JobVia = "cli" | "mcp" | "http";

/** The execution request as the job runs it. */
export interface JobRequest {
  operation: string;
  params: Record<string, unknown>;
  /** Relative paths in the request resolve against this directory. */
  cwd: string;
  via: JobVia;
  /** How to choose the provider when the params name none (see execution/routing.ts). Absent on a request without routing. */
  routing?: RoutingRequest;
  /** What the artifact must be and how many attempts may try to meet it (see execution/outcome.ts). Absent on a request without one. */
  outcome?: OutcomeContract;
}

/**
 * Where a job under an outcome contract stands in its bounded improvement
 * loop: the evidence of every attempt that ended, why the loop stopped
 * once it has, and the next attempt it queued while that one has not
 * started or waits for approval.
 */
export interface JobOutcomeState {
  /** The evidence of every attempt that ended, oldest first. */
  attempts: AttemptEvidence[];
  /** Why no further attempt is made; absent while the loop may still make one. */
  stopReason?: StopReason;
  stopDetail?: StopDetail;
  /** The next attempt, queued or waiting for approval: its number and the estimate it was priced at. */
  pending?: { attempt: number; estimateUsd?: string; waiting?: "approval" };
  /**
   * The receipt of the last attempt that ended, kept while the next one is
   * pending, so a rejection can end the job with it. Absent once the job ended.
   */
  receipt?: Receipt;
}

export interface JobHistoryEntry {
  /** Null for the entry that created the job. */
  from: JobState | null;
  to: JobState;
  at: string;
  reason?: string;
  attempt: number;
}

export interface JobExternal {
  provider: string;
  id: string;
  /** The provider's job handle as plain JSON, enough to poll, cancel, or download from another process. */
  handle: VideoJob | null;
}

export interface JobArtifact {
  hash: { algorithm: "sha256"; value: string };
  bytes: number;
  mimeType: string;
  /** Where the output was delivered. */
  path: string;
  /** Where the artifact store keeps the verified bytes. */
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
  /** 1 on submit; each retry adds one. */
  attempts: number;
  external: JobExternal | null;
  takeId: string | null;
  artifacts: JobArtifact[];
  error: JobError | null;
  /** A cancel the provider refused or could not perform; the state stays truthful. */
  cancelError: JobError | null;
  idempotencyKey: string | null;
  cost: ReceiptCost | null;
  /**
   * What the provider reported the finished external job charged, stored the
   * first time a poll sees it, so the charge is metered once.
   */
  usage?: VideoUsage | null;
  receipt: Receipt | null;
  /** What the operation was expected to cost when the job was accepted. Absent on jobs written before budgets. */
  estimate?: CostEstimate;
  /**
   * The current attempt's hold on the shared budget and how it ended. It
   * moves only through `createJob` and `transition` with a budget step.
   * Absent or null: the job holds nothing.
   */
  reservation?: Reservation | null;
  /** The policy's verdict on the request. Absent on jobs written before policies. */
  policy?: PolicyDecision | null;
  /** The workflow run and step that submitted the job. Absent on a job no workflow submitted. */
  workflow?: JobWorkflowTag;
  /**
   * The caller's own reference for the job, returned as given: the top-level
   * correlation id it was submitted with, else its caller context's. Not
   * part of the request, so not of its hash. Listing filters on it.
   */
  correlationId?: string;
  /** The caller context the job was submitted with, stored verbatim and never interpreted. Not part of the request's hash. */
  caller?: CallerContext;
  /**
   * How the current attempt's provider was chosen, with every fallback step
   * the job took or refused. Absent on jobs written before routing.
   */
  routing?: RoutingDecision;
  /** The improvement loop of a request with an outcome contract. Absent on a job without one, and before its first attempt ended. */
  outcome?: JobOutcomeState;
  createdAt: string;
  updatedAt: string;
}

/** The workflow run and step a job belongs to. */
export interface JobWorkflowTag {
  runId: string;
  stepId: string;
}

export interface JobEvent {
  /** Store-wide, strictly increasing. */
  seq: number;
  jobId: string;
  at: string;
  type: string;
  /** The job's state after the event. */
  state?: JobState;
  data?: Record<string, unknown>;
}

/** The fields a transition or a patch may change; state and history move only through `transition`. */
export type JobPatch = Partial<
  Pick<
    Job,
    | "provider"
    | "model"
    | "external"
    | "takeId"
    | "artifacts"
    | "error"
    | "cancelError"
    | "cost"
    | "usage"
    | "receipt"
    | "estimate"
    | "policy"
    | "routing"
    | "outcome"
  >
>;

/** A request to hold `usd` against the shared budget, refused when it does not fit under `limit`. */
export interface ReserveRequest {
  /** Decimal-string USD. */
  usd: string;
  /** Decimal-string USD, or null to record the hold without a ceiling. */
  limit: string | null;
  /**
   * A second ceiling for one group of jobs: the workflow run `id` (the jobs
   * whose `workflow.runId` is `id`) may hold and spend at most `limit`
   * (decimal-string USD). The job reserving must belong to that run.
   */
  group?: { id: string; limit: string };
}

/** The states a job may start in. */
export type InitialJobState = "queued" | "waiting_approval";

export interface NewJob {
  id?: string;
  request: JobRequest;
  provider?: string | null;
  model?: string | null;
  idempotencyKey?: string | null;
  cost?: ReceiptCost | null;
  /** `waiting_approval` for a request over the approval threshold. Default `queued`. */
  state?: InitialJobState;
  estimate?: CostEstimate;
  policy?: PolicyDecision | null;
  /** Hold this amount against the budget in the same commit that creates the job. */
  reserve?: ReserveRequest;
  /** The workflow run and step submitting the job. */
  workflow?: JobWorkflowTag;
  /** The caller's own reference for the job. */
  correlationId?: string;
  /** The caller context, stored as given. */
  caller?: CallerContext;
  /** How the provider was chosen at submit. */
  routing?: RoutingDecision;
}

/**
 * The budget step a transition carries, written in the same commit:
 *
 * - `reserve`: hold a new amount (a retry). A reservation still open from
 *   the previous attempt (held because the provider may have billed it) is
 *   settled as committed first, in the same commit, so a job never holds
 *   two reservations.
 * - `settle`: close the open reservation as spend of `usd`: `confirmed` when
 *   the provider reported or metered the charge, `committed` otherwise.
 * - `release`: close the open reservation with no spend.
 * - `releaseAndReserve`: a routing fallback. Close the open reservation
 *   with no spend (the failed attempt cannot have been billed) and hold the
 *   next candidate's amount, checked against the limits as if the released
 *   hold were already gone. When it does not fit, nothing is written and
 *   the open hold stays as it was.
 * - `closeAndReserve`: the next attempt under an outcome contract. Close
 *   the open reservation as `close` says (settled at what the attempt
 *   cost, or released) and hold the next attempt's amount, checked against
 *   the limits as if the closed hold were already settled. When it does
 *   not fit, nothing is written and the open hold stays as it was.
 *
 * Settling a job with no open reservation (unpriced work the policy let
 * run without one) at a `confirmed` charge records it as a charge: it is
 * spend all the same. A `committed` settle or a release of a job with no
 * open reservation changes nothing, since no estimate was held.
 */
export type TransitionBudget =
  | { reserve: ReserveRequest }
  | { settle: { usd: string; status: "committed" | "confirmed" } }
  | { release: true }
  | { releaseAndReserve: ReserveRequest }
  | { closeAndReserve: { close: { settle: { usd: string; status: "committed" | "confirmed" } } | { release: true }; reserve: ReserveRequest } };

export type BudgetOpKind = "reserve" | "settle" | "release" | "charge";

export interface BudgetOp {
  op: "budget";
  kind: BudgetOpKind;
  jobId: string;
  /** Decimal-string USD: the amount reserved, settled, or released. */
  usd: string;
  /** For `settle` and `charge`: how the spend is known. */
  status?: "committed" | "confirmed";
  /** For `reserve`: the limit the reservation was checked against, when there was one. */
  limit?: string;
}

export type JournalOp =
  | { op: "put"; job: Job }
  | { op: "event"; event: JobEvent }
  | BudgetOp
  | { op: "workflow"; run: WorkflowRunRecord };

interface JournalTransaction {
  seq: number;
  at: string;
  ops: JournalOp[];
  crc: number;
}

export type JobStoreErrorCode =
  | "STORE_CORRUPT"
  | "STORE_SCHEMA_UNSUPPORTED"
  | "STORE_READ_ONLY"
  | "STORE_CLOSED"
  | "STORE_BINARY_VALUE"
  | "JOB_NOT_FOUND"
  | "JOB_EXISTS"
  | "IDEMPOTENCY_KEY_EXISTS"
  | "BUDGET_EXCEEDED";

export class JobStoreError extends Error {
  constructor(
    readonly code: JobStoreErrorCode,
    message: string,
    /**
     * Structured detail. For `BUDGET_EXCEEDED`: `estimate`, `remaining` and
     * `limit` as decimal strings; when the reservation named a workflow run,
     * also `scope` (`shared` for the shared budget, `workflow` for the run's
     * own) and `runId`. A refusal with no `scope` is of the shared budget.
     */
    readonly data?: Record<string, unknown>
  ) {
    super(message);
    this.name = "JobStoreError";
  }
}

export function newJobId(now: Date = new Date()): string {
  return `job_${now.getTime().toString(36)}_${randomBytes(4).toString("hex")}`;
}

/** JSON with object keys sorted, so equal requests serialize equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The identity of a request for idempotency: operation, params, the
 * directory paths resolve against, and its routing and outcome members
 * when it has them (a request without them hashes as it always has).
 */
export function hashJobRequest(request: JobRequest): string {
  const canonical = canonicalJson({
    operation: request.operation,
    params: request.params,
    cwd: request.cwd,
    ...(request.routing !== undefined ? { routing: request.routing } : {}),
    ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function rejectBinary(value: unknown, path: string): void {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    throw new JobStoreError(
      "STORE_BINARY_VALUE",
      `The job store holds no binary data (at ${path}); store a reference instead`
    );
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => rejectBinary(item, `${path}[${i}]`));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) rejectBinary(item, `${path}.${key}`);
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function opsCrc(ops: JournalOp[]): number {
  return crc32(Buffer.from(JSON.stringify(ops), "utf-8"));
}

function serializeTransaction(seq: number, at: string, ops: JournalOp[]): string {
  return `${JSON.stringify({ seq, at, ops, crc: opsCrc(ops) })}\n`;
}

function headerLine(schemaVersion: number): string {
  return `${JSON.stringify({ type: "header", schemaVersion })}\n`;
}

/** Parse one transaction line; null when it is not valid JSON, has the wrong shape, or fails its crc. */
function parseTransaction(line: string): JournalTransaction | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const tx = parsed as Partial<JournalTransaction>;
  if (
    typeof tx.seq !== "number" ||
    typeof tx.at !== "string" ||
    !Array.isArray(tx.ops) ||
    typeof tx.crc !== "number"
  ) {
    return null;
  }
  if (opsCrc(tx.ops) !== tx.crc) return null;
  return tx as JournalTransaction;
}

interface ReadJournal {
  schemaVersion: number;
  transactions: JournalTransaction[];
  /** Bytes up to the end of the last good line. */
  goodLength: number;
  /** True when a torn or checksum-failing last line was dropped. */
  droppedTail: boolean;
}

/** Read a journal's committed transactions. Null when the file is missing or empty. */
function readJournal(file: string): ReadJournal | null {
  if (!existsSync(file)) return null;
  const content = readFileSync(file);
  if (content.length === 0) return null;

  const firstNewline = content.indexOf(0x0a);
  if (firstNewline < 0)
    throw new JobStoreError("STORE_CORRUPT", `${file}: the header line is incomplete`);
  let header: unknown;
  try {
    header = JSON.parse(content.subarray(0, firstNewline).toString("utf-8"));
  } catch {
    throw new JobStoreError("STORE_CORRUPT", `${file}: the header line is not valid JSON`);
  }
  const schemaVersion = (header as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (
    (header as { type?: unknown } | null)?.type !== "header" ||
    !Number.isInteger(schemaVersion)
  ) {
    throw new JobStoreError("STORE_CORRUPT", `${file}: the first line is not a journal header`);
  }
  if ((schemaVersion as number) > STORE_SCHEMA_VERSION) {
    throw new JobStoreError(
      "STORE_SCHEMA_UNSUPPORTED",
      `${file} was written at schema version ${schemaVersion}; this build reads up to ${STORE_SCHEMA_VERSION}. Upgrade VibeFrame.`
    );
  }

  const transactions: JournalTransaction[] = [];
  let offset = firstNewline + 1;
  let goodLength = offset;
  let droppedTail = false;
  while (offset < content.length) {
    const newline = content.indexOf(0x0a, offset);
    const complete = newline >= 0;
    const end = complete ? newline : content.length;
    const tx = complete ? parseTransaction(content.subarray(offset, end).toString("utf-8")) : null;
    const isLast = !complete || end + 1 >= content.length;
    const expectedSeq = (transactions.at(-1)?.seq ?? 0) + 1;
    if (!tx || tx.seq !== expectedSeq) {
      if (isLast) {
        droppedTail = true;
        break;
      }
      throw new JobStoreError(
        "STORE_CORRUPT",
        `${file}: transaction ${transactions.length + 1} is damaged and is not the last line; the journal cannot be trusted`
      );
    }
    transactions.push(tx);
    offset = end + 1;
    goodLength = offset;
  }
  return { schemaVersion: schemaVersion as number, transactions, goodLength, droppedTail };
}

/** Run the ordered migrations from `version` up to the current schema. */
function migrate(version: number, transactions: JournalTransaction[]): JournalTransaction[] {
  let current = transactions;
  for (let v = version; v < STORE_SCHEMA_VERSION; v++) {
    const step = MIGRATIONS.find((m) => m.from === v);
    if (!step) {
      throw new JobStoreError(
        "STORE_SCHEMA_UNSUPPORTED",
        `No migration from job store schema version ${v}`
      );
    }
    current = current.map((tx) => {
      const ops = step.up(tx.ops);
      return { seq: tx.seq, at: tx.at, ops, crc: opsCrc(ops) };
    });
  }
  return current;
}

function fsyncDir(dir: string): void {
  // Directory fsync makes a rename durable; some platforms cannot open a directory.
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Best effort.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeFully(fd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) written += writeSync(fd, data, written, data.length - written);
}

/** Replace `file` atomically: write a temp file beside it, fsync, rename, fsync the directory. */
function replaceFile(dir: string, file: string, content: string): void {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFully(fd, Buffer.from(content, "utf-8"));
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(temp, file);
  fsyncDir(dir);
}

/** Which jobs `listJobs` returns; every given condition must hold. */
export interface JobFilter {
  state?: JobState | readonly JobState[];
  /** Only jobs whose effective correlation id (`Job.correlationId`) equals this, compared as plain strings. */
  correlationId?: string;
}

export interface OpenJobStoreOptions {
  /** Never write: no directory, no header, no truncation, no migration on disk. */
  readOnly?: boolean;
}

export interface JobStore {
  readonly dir: string;
  readonly path: string;
  readonly readOnly: boolean;
  readonly schemaVersion: number;
  createJob(input: NewJob): Job;
  transition(
    jobId: string,
    to: JobState,
    patch?: JobPatch,
    reason?: string,
    budget?: TransitionBudget
  ): Job;
  patchJob(
    jobId: string,
    patch: JobPatch,
    event?: { type: string; data?: Record<string, unknown> }
  ): Job;
  appendEvent(jobId: string, type: string, data?: Record<string, unknown>): JobEvent;
  /**
   * Add a confirmed charge to settled spend for a job whose attempt already
   * ended (a run that reported its charge after the job was ended), with a
   * `settled` event, in one commit. `usd` is a decimal string above zero.
   */
  recordCharge(jobId: string, usd: string, data?: Record<string, unknown>): JobEvent;
  getJob(jobId: string): Job | undefined;
  listJobs(filter?: JobFilter): Job[];
  events(jobId: string, options?: { after?: number }): JobEvent[];
  findByIdempotencyKey(key: string): Job | undefined;
  countsByState(): Record<JobState, number>;
  /** Where the shared budget stands against `limit` (a decimal string; null or absent: no limit). */
  budget(limit?: string | null): BudgetSnapshot;
  /** Where one workflow run's own budget stands against `limit`: only the jobs tagged with the run count. */
  groupBudget(runId: string, limit?: string | null): BudgetSnapshot;
  /** Put a workflow run record whole, in one commit. Binary values are refused. */
  putWorkflowRun(run: WorkflowRunRecord): WorkflowRunRecord;
  getWorkflowRun(runId: string): WorkflowRunRecord | undefined;
  /** Every workflow run, oldest first. */
  listWorkflowRuns(): WorkflowRunRecord[];
  /**
   * Hear every job event this store commits, in seq order, right after the
   * commit that wrote it. A listener that throws never fails the commit. A
   * read-only store commits nothing, so never calls it. Returns the
   * function that stops the listener.
   */
  subscribe(listener: (event: JobEvent) => void): () => void;
  close(): void;
}

class JournalJobStore implements JobStore {
  readonly path: string;
  readonly schemaVersion = STORE_SCHEMA_VERSION;
  private readonly jobs = new Map<string, Job>();
  private readonly jobEvents = new Map<string, JobEvent[]>();
  private readonly byKey = new Map<string, string>();
  /** Open reservations by job id. */
  private readonly openReservations = new Map<string, Usd>();
  private settledSpend: Usd = ZERO;
  private readonly workflowRuns = new Map<string, WorkflowRunRecord>();
  /** Settled spend by workflow run id, from the jobs tagged with the run. */
  private readonly groupSettled = new Map<string, Usd>();
  private readonly listeners = new Set<(event: JobEvent) => void>();
  private txSeq = 0;
  private eventSeq = 0;
  private fd: number | undefined;
  private size = 0;
  private closed = false;

  constructor(
    readonly dir: string,
    readonly readOnly: boolean
  ) {
    this.path = journalPath(dir);
  }

  open(): void {
    checkStateDir(this.dir, { repair: !this.readOnly });
    const read = readJournal(this.path);
    if (this.readOnly) {
      if (read) this.load(migrate(read.schemaVersion, read.transactions));
      return;
    }

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    checkStateDir(this.dir, { repair: true });
    if (!read) {
      replaceFile(this.dir, this.path, headerLine(STORE_SCHEMA_VERSION));
    } else if (read.schemaVersion < STORE_SCHEMA_VERSION) {
      const migrated = migrate(read.schemaVersion, read.transactions);
      const body = migrated.map((tx) => serializeTransaction(tx.seq, tx.at, tx.ops)).join("");
      replaceFile(this.dir, this.path, headerLine(STORE_SCHEMA_VERSION) + body);
      this.load(migrated);
    } else {
      if (read.droppedTail) {
        const fd = openSync(this.path, "r+");
        try {
          ftruncateSync(fd, read.goodLength);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      this.load(read.transactions);
    }
    this.fd = openSync(this.path, "a", 0o600);
    this.size = fstatSync(this.fd).size;
  }

  private load(transactions: JournalTransaction[]): void {
    for (const tx of transactions) {
      this.apply(tx.ops);
      this.txSeq = tx.seq;
    }
  }

  private apply(ops: JournalOp[]): void {
    for (const op of ops) {
      if (op.op === "put") {
        this.jobs.set(op.job.id, op.job);
        if (op.job.idempotencyKey) this.byKey.set(op.job.idempotencyKey, op.job.id);
      } else if (op.op === "event") {
        const list = this.jobEvents.get(op.event.jobId) ?? [];
        list.push(op.event);
        this.jobEvents.set(op.event.jobId, list);
        this.eventSeq = Math.max(this.eventSeq, op.event.seq);
      } else if (op.op === "budget") {
        this.applyBudget(op);
      } else if (op.op === "workflow") {
        if (!op.run || typeof op.run.id !== "string") {
          throw new JobStoreError("STORE_CORRUPT", `${this.path}: a workflow operation is malformed`);
        }
        this.workflowRuns.set(op.run.id, op.run);
      } else {
        throw new JobStoreError("STORE_CORRUPT", `${this.path}: unknown journal operation`);
      }
    }
  }

  private applyBudget(op: BudgetOp): void {
    if (typeof op.jobId !== "string" || !isUsdString(op.usd)) {
      throw new JobStoreError("STORE_CORRUPT", `${this.path}: a budget operation is malformed`);
    }
    const usd = parseUsd(op.usd);
    if (op.kind === "reserve") {
      this.openReservations.set(op.jobId, usd);
    } else if (op.kind === "settle") {
      // Spend is settled only against a reservation it closes.
      if (this.openReservations.delete(op.jobId)) this.addSettled(op.jobId, usd);
    } else if (op.kind === "charge") {
      // Spend with no reservation to close: unpriced work allowed to run without one.
      this.addSettled(op.jobId, usd);
    } else if (op.kind === "release") {
      this.openReservations.delete(op.jobId);
    } else {
      throw new JobStoreError("STORE_CORRUPT", `${this.path}: unknown budget operation`);
    }
  }

  /** Add settled spend to the shared total and to the workflow run the job belongs to. */
  private addSettled(jobId: string, usd: Usd): void {
    this.settledSpend = add(this.settledSpend, usd);
    const runId = this.jobs.get(jobId)?.workflow?.runId;
    if (runId !== undefined) this.groupSettled.set(runId, add(this.groupSettled.get(runId) ?? ZERO, usd));
  }

  /** What open reservations hold: all of them, or only those of the jobs tagged with workflow run `runId`, less the hold of job `except`. */
  private openTotal(runId?: string, except?: string): Usd {
    let total = ZERO;
    for (const [jobId, usd] of this.openReservations) {
      if (jobId === except) continue;
      if (runId !== undefined && this.jobs.get(jobId)?.workflow?.runId !== runId) continue;
      total = add(total, usd);
    }
    return total;
  }

  /**
   * Refuse a reservation that does not fit under its limit, or under its
   * group's limit, for a job tagged with workflow run `runId`. `releasing`
   * names a job whose open hold the same commit releases, so it is not
   * counted, and `settling` what the same commit adds to its settled spend
   * (a job's spend counts toward its workflow run too). Runs before
   * anything is written.
   */
  private checkFits(request: ReserveRequest, runId: string | undefined, releasing?: string, settling: Usd = ZERO): void {
    const usd = parseUsd(request.usd);
    const group = request.group;
    if (group && group.id !== runId) {
      throw new RangeError(`A reservation for workflow run ${group.id} must be made by a job of that run`);
    }
    const refuse = (scope: BudgetScope, limit: Usd, remaining: Usd): never => {
      const where = scope === "workflow" ? `remaining budget of workflow run ${group?.id}` : "remaining budget";
      throw new JobStoreError(
        "BUDGET_EXCEEDED",
        `The estimate of $${formatUsd(usd)} does not fit in the ${where} of $${formatUsd(remaining)} (limit $${formatUsd(limit)})`,
        {
          estimate: formatUsd(usd),
          remaining: formatUsd(remaining),
          limit: formatUsd(limit),
          ...(group ? { scope, runId: group.id } : {}),
        }
      );
    };
    if (request.limit !== null) {
      const limit = parseUsd(request.limit);
      const remaining = sub(sub(sub(limit, this.settledSpend), settling), this.openTotal(undefined, releasing));
      if (compare(usd, remaining) > 0) refuse("shared", limit, remaining);
    }
    if (group) {
      const limit = parseUsd(group.limit);
      const remaining = sub(sub(sub(limit, this.groupSettled.get(group.id) ?? ZERO), settling), this.openTotal(group.id, releasing));
      if (compare(usd, remaining) > 0) refuse("workflow", limit, remaining);
    }
  }

  /**
   * What closing job `jobId`'s open hold as `close` says adds to settled
   * spend: the settled amount, or a confirmed charge with no hold to close.
   */
  private closingSpend(jobId: string, close: { settle: { usd: string; status: "committed" | "confirmed" } } | { release: true }): Usd {
    if (!("settle" in close)) return ZERO;
    const usd = parseUsd(close.settle.usd);
    if (this.openReservations.has(jobId)) return usd;
    return close.settle.status === "confirmed" && compare(usd, ZERO) > 0 ? usd : ZERO;
  }

  /**
   * The budget ops and events of one budget step on `job` (already in its
   * new state), and the reservation the job carries afterwards. The events
   * are numbered from `firstOffset` past the last committed event.
   */
  private budgetStep(
    job: Job,
    at: string,
    budget: TransitionBudget,
    firstOffset: number
  ): { ops: JournalOp[]; reservation: Reservation | null | undefined } {
    const ops: JournalOp[] = [];
    let offset = firstOffset;
    const record = (op: BudgetOp, type: string, data: Record<string, unknown>) => {
      ops.push(op, { op: "event", event: this.nextEvent(job, at, type, data, offset++) });
    };
    const open = this.openReservations.get(job.id);
    const held = open === undefined ? undefined : formatUsd(open);

    const reserve = (request: ReserveRequest): { ops: JournalOp[]; reservation: Reservation } => {
      const usd = formatUsd(parseUsd(request.usd));
      const op: BudgetOp = { op: "budget", kind: "reserve", jobId: job.id, usd };
      const data: Record<string, unknown> = { usd };
      if (request.limit !== null) {
        op.limit = formatUsd(parseUsd(request.limit));
        data.limit = op.limit;
      }
      if (request.group) {
        data.group = { id: request.group.id, limit: formatUsd(parseUsd(request.group.limit)) };
      }
      record(op, "reserved", data);
      return { ops, reservation: { usd, state: "reserved" } };
    };

    if ("reserve" in budget) {
      if (held !== undefined) {
        record(
          { op: "budget", kind: "settle", jobId: job.id, usd: held, status: "committed" },
          "settled",
          { usd: held, status: "committed", reason: "the previous attempt may have been billed" }
        );
      }
      return reserve(budget.reserve);
    }
    if ("closeAndReserve" in budget) {
      const { close, reserve: next } = budget.closeAndReserve;
      const closed = this.budgetStep(job, at, close, offset);
      ops.push(...closed.ops);
      offset += closed.ops.filter((op) => op.op === "event").length;
      return reserve(next);
    }
    if ("releaseAndReserve" in budget) {
      if (held !== undefined) {
        record({ op: "budget", kind: "release", jobId: job.id, usd: held }, "released", {
          usd: held,
          reason: "the failed attempt was not billed; the next candidate takes over",
        });
      }
      return reserve(budget.releaseAndReserve);
    }
    if (held === undefined) {
      // A charge the provider reported is spend even with no reservation to close; a committed estimate needs one.
      if ("settle" in budget && budget.settle.status === "confirmed" && compare(parseUsd(budget.settle.usd), ZERO) > 0) {
        const usd = formatUsd(parseUsd(budget.settle.usd));
        record({ op: "budget", kind: "charge", jobId: job.id, usd, status: budget.settle.status }, "settled", {
          usd,
          status: budget.settle.status,
          reserved: null,
        });
      }
      return { ops, reservation: undefined };
    }
    if ("settle" in budget) {
      const usd = formatUsd(parseUsd(budget.settle.usd));
      const status = budget.settle.status;
      record({ op: "budget", kind: "settle", jobId: job.id, usd, status }, "settled", {
        usd,
        status,
        reserved: held,
      });
      return { ops, reservation: { usd: held, state: status } };
    }
    record({ op: "budget", kind: "release", jobId: job.id, usd: held }, "released", { usd: held });
    return { ops, reservation: { usd: held, state: "released" } };
  }

  private writable(): number {
    if (this.closed) throw new JobStoreError("STORE_CLOSED", "The job store is closed");
    if (this.readOnly || this.fd === undefined) {
      throw new JobStoreError(
        "STORE_READ_ONLY",
        "The job store was opened read-only; only the runtime writes jobs"
      );
    }
    return this.fd;
  }

  /** One transaction: one append, one fsync, then the in-memory state. */
  private commit(at: string, ops: JournalOp[]): void {
    const fd = this.writable();
    const seq = this.txSeq + 1;
    const line = Buffer.from(serializeTransaction(seq, at, ops), "utf-8");
    try {
      writeFully(fd, line);
      fsyncSync(fd);
    } catch (error) {
      // Cut a partial append so the next commit does not follow a torn line.
      try {
        ftruncateSync(fd, this.size);
      } catch {
        // The torn tail is dropped on the next open.
      }
      throw error;
    }
    this.size += line.length;
    this.txSeq = seq;
    this.apply(ops);
    this.publish(ops);
  }

  /** Hand the committed events to the listeners; a listener's failure stays its own. */
  private publish(ops: JournalOp[]): void {
    if (this.listeners.size === 0) return;
    for (const op of ops) {
      if (op.op !== "event") continue;
      for (const listener of [...this.listeners]) {
        try {
          listener(clone(op.event));
        } catch {
          // The commit is durable; a failing listener does not undo it.
        }
      }
    }
  }

  private require(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) throw new JobStoreError("JOB_NOT_FOUND", `No job ${jobId}`);
    return job;
  }

  /** The event `offset` places after the last committed one (one commit can carry several). */
  private nextEvent(
    job: Job,
    at: string,
    type: string,
    data?: Record<string, unknown>,
    offset = 1
  ): JobEvent {
    const event: JobEvent = {
      seq: this.eventSeq + offset,
      jobId: job.id,
      at,
      type,
      state: job.state,
    };
    if (data !== undefined) event.data = data;
    return event;
  }

  createJob(input: NewJob): Job {
    this.writable();
    rejectBinary(input, "job");
    const at = new Date().toISOString();
    const id = input.id ?? newJobId();
    if (this.jobs.has(id)) throw new JobStoreError("JOB_EXISTS", `Job ${id} already exists`);
    const key = input.idempotencyKey ?? null;
    if (key && this.byKey.has(key)) {
      throw new JobStoreError(
        "IDEMPOTENCY_KEY_EXISTS",
        `Idempotency key ${key} already names job ${this.byKey.get(key)}`
      );
    }
    if (input.reserve) this.checkFits(input.reserve, input.workflow?.runId);
    const state: InitialJobState = input.state ?? "queued";
    const request = clone(input.request);
    const job: Job = {
      id,
      operation: request.operation,
      request,
      requestHash: hashJobRequest(request),
      provider: input.provider ?? null,
      model: input.model ?? null,
      state,
      history: [{ from: null, to: state, at, reason: "submitted", attempt: 1 }],
      attempts: 1,
      external: null,
      takeId: null,
      artifacts: [],
      error: null,
      cancelError: null,
      idempotencyKey: key,
      cost: input.cost ? clone(input.cost) : null,
      receipt: null,
      createdAt: at,
      updatedAt: at,
    };
    if (input.estimate) job.estimate = clone(input.estimate);
    if (input.policy !== undefined) job.policy = clone(input.policy);
    if (input.workflow) job.workflow = { runId: input.workflow.runId, stepId: input.workflow.stepId };
    if (input.correlationId !== undefined) job.correlationId = input.correlationId;
    if (input.caller !== undefined) job.caller = { ...input.caller };
    if (input.routing !== undefined) job.routing = clone(input.routing);
    const event = this.nextEvent(job, at, "created", { operation: job.operation, attempt: 1 });
    const step = input.reserve
      ? this.budgetStep(job, at, { reserve: input.reserve }, 2)
      : { ops: [], reservation: undefined };
    if (step.reservation !== undefined) job.reservation = step.reservation;
    this.commit(at, [{ op: "put", job }, { op: "event", event }, ...step.ops]);
    return clone(job);
  }

  transition(
    jobId: string,
    to: JobState,
    patch: JobPatch = {},
    reason?: string,
    budget?: TransitionBudget
  ): Job {
    this.writable();
    const current = this.require(jobId);
    if (!canTransition(current.state, to, reason)) {
      throw new InvalidTransitionError(jobId, current.state, to, reason);
    }
    rejectBinary(patch, "patch");
    if (budget && "reserve" in budget) this.checkFits(budget.reserve, current.workflow?.runId);
    if (budget && "releaseAndReserve" in budget) this.checkFits(budget.releaseAndReserve, current.workflow?.runId, jobId);
    if (budget && "closeAndReserve" in budget) {
      const { close, reserve } = budget.closeAndReserve;
      this.checkFits(reserve, current.workflow?.runId, jobId, this.closingSpend(jobId, close));
    }
    const at = new Date().toISOString();
    const attempts = isRetryTransition(reason) ? current.attempts + 1 : current.attempts;
    const entry: JobHistoryEntry = { from: current.state, to, at, attempt: attempts };
    if (reason !== undefined) entry.reason = reason;
    const job: Job = {
      ...clone(current),
      ...clone(patch),
      state: to,
      attempts,
      history: [...clone(current.history), entry],
      updatedAt: at,
    };
    const data: Record<string, unknown> = { from: current.state, to, attempt: attempts };
    if (reason !== undefined) data.reason = reason;
    if (patch.error) data.error = clone(patch.error);
    const event = this.nextEvent(job, at, "transition", data);
    const step = budget ? this.budgetStep(job, at, budget, 2) : { ops: [], reservation: undefined };
    if (step.reservation !== undefined) job.reservation = step.reservation;
    this.commit(at, [{ op: "put", job }, { op: "event", event }, ...step.ops]);
    return clone(job);
  }

  patchJob(
    jobId: string,
    patch: JobPatch,
    event?: { type: string; data?: Record<string, unknown> }
  ): Job {
    this.writable();
    const current = this.require(jobId);
    rejectBinary(patch, "patch");
    rejectBinary(event, "event");
    const at = new Date().toISOString();
    const job: Job = { ...clone(current), ...clone(patch), updatedAt: at };
    const recorded = this.nextEvent(
      job,
      at,
      event?.type ?? "patched",
      event?.data ? clone(event.data) : { fields: Object.keys(patch) }
    );
    this.commit(at, [
      { op: "put", job },
      { op: "event", event: recorded },
    ]);
    return clone(job);
  }

  appendEvent(jobId: string, type: string, data?: Record<string, unknown>): JobEvent {
    this.writable();
    const job = this.require(jobId);
    rejectBinary(data, "event");
    const at = new Date().toISOString();
    const event = this.nextEvent(job, at, type, data === undefined ? undefined : clone(data));
    this.commit(at, [{ op: "event", event }]);
    return clone(event);
  }

  recordCharge(jobId: string, usd: string, data: Record<string, unknown> = {}): JobEvent {
    this.writable();
    const job = this.require(jobId);
    rejectBinary(data, "event");
    const amount = parseUsd(usd);
    if (compare(amount, ZERO) <= 0) throw new RangeError(`A charge must be above zero, not ${usd}`);
    const at = new Date().toISOString();
    const charged = formatUsd(amount);
    const event = this.nextEvent(job, at, "settled", { ...clone(data), usd: charged, status: "confirmed", reserved: null });
    this.commit(at, [{ op: "budget", kind: "charge", jobId, usd: charged, status: "confirmed" }, { op: "event", event }]);
    return clone(event);
  }

  getJob(jobId: string): Job | undefined {
    const job = this.jobs.get(jobId);
    return job ? clone(job) : undefined;
  }

  listJobs(filter: JobFilter = {}): Job[] {
    const states = filter.state === undefined ? undefined : ([] as JobState[]).concat(filter.state);
    const correlationId = filter.correlationId;
    return [...this.jobs.values()]
      .filter((job) => !states || states.includes(job.state))
      .filter((job) => correlationId === undefined || job.correlationId === correlationId)
      .map(clone);
  }

  events(jobId: string, options: { after?: number } = {}): JobEvent[] {
    const after = options.after ?? 0;
    return (this.jobEvents.get(jobId) ?? []).filter((e) => e.seq > after).map(clone);
  }

  findByIdempotencyKey(key: string): Job | undefined {
    const id = this.byKey.get(key);
    return id ? this.getJob(id) : undefined;
  }

  countsByState(): Record<JobState, number> {
    const counts = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
    for (const job of this.jobs.values()) counts[job.state] += 1;
    return counts;
  }

  budget(limit: string | null = null): BudgetSnapshot {
    const reserved = this.openTotal();
    const ceiling = limit === null ? null : parseUsd(limit);
    return {
      limit: ceiling === null ? null : formatUsd(ceiling),
      reserved: formatUsd(reserved),
      settled: formatUsd(this.settledSpend),
      remaining: ceiling === null ? null : formatUsd(sub(sub(ceiling, this.settledSpend), reserved)),
    };
  }

  groupBudget(runId: string, limit: string | null = null): BudgetSnapshot {
    const reserved = this.openTotal(runId);
    const settled = this.groupSettled.get(runId) ?? ZERO;
    const ceiling = limit === null ? null : parseUsd(limit);
    return {
      limit: ceiling === null ? null : formatUsd(ceiling),
      reserved: formatUsd(reserved),
      settled: formatUsd(settled),
      remaining: ceiling === null ? null : formatUsd(sub(sub(ceiling, settled), reserved)),
    };
  }

  putWorkflowRun(run: WorkflowRunRecord): WorkflowRunRecord {
    this.writable();
    rejectBinary(run, "workflow");
    if (typeof run.id !== "string" || run.id.length === 0) throw new RangeError("A workflow run needs an id");
    const record = clone(run);
    this.commit(new Date().toISOString(), [{ op: "workflow", run: record }]);
    return clone(record);
  }

  getWorkflowRun(runId: string): WorkflowRunRecord | undefined {
    const run = this.workflowRuns.get(runId);
    return run ? clone(run) : undefined;
  }

  listWorkflowRuns(): WorkflowRunRecord[] {
    return [...this.workflowRuns.values()]
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
      .map(clone);
  }

  subscribe(listener: (event: JobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
  }
}

/**
 * Open the job store in `dir`. Writable opens create the directory (0700),
 * initialise a missing or empty journal, truncate a torn last line, and
 * migrate an older schema. Read-only opens do none of that and return an
 * empty view when the journal does not exist.
 */
export function openJobStore(dir: string, options: OpenJobStoreOptions = {}): JobStore {
  const store = new JournalJobStore(dir, options.readOnly === true);
  store.open();
  return store;
}

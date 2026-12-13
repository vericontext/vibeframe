/**
 * The durable job state machine.
 *
 * One transition table decides every move a job can make. The job store
 * applies a transition only through `canTransition`, so a move outside the
 * table never reaches the journal.
 *
 * - `waiting_approval`: accepted, but over the policy's approval threshold.
 *   Nothing is sent until someone approves it (it then moves to `queued`)
 *   or rejects it. It holds no slot.
 * - `queued`: accepted, waiting for a slot.
 * - `running`: a synchronous operation executing inside the runtime.
 * - `submitting`: the submit intent is persisted and the provider request is in flight.
 * - `waiting_external`: the provider accepted and its job id is persisted.
 * - `cancel_requested`: the provider accepted a cancel; a poll confirms it.
 * - `collecting`: downloading and verifying the outputs.
 * - `unknown_external_state`: a submit whose outcome is unknown (the provider
 *   may have accepted and billed it). It holds no slot and is never retried
 *   automatically.
 * - `completed`, `failed`, `cancelled`: terminal.
 */

export const JOB_STATES = [
  "waiting_approval",
  "queued",
  "running",
  "submitting",
  "waiting_external",
  "cancel_requested",
  "collecting",
  "unknown_external_state",
  "completed",
  "failed",
  "cancelled",
] as const;
export type JobState = (typeof JOB_STATES)[number];

export function isJobState(value: string): value is JobState {
  return (JOB_STATES as readonly string[]).includes(value);
}

export const TERMINAL_STATES: readonly JobState[] = ["completed", "failed", "cancelled"];

/** The states that hold one of the runtime's concurrency slots. */
export const ACTIVE_STATES: readonly JobState[] = [
  "running",
  "submitting",
  "waiting_external",
  "cancel_requested",
  "collecting",
];

export function isTerminalState(state: JobState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Reasons that gate an edge. An edge that names one is accepted only with
 * that reason; every other edge takes any reason or none.
 *
 * - `retry`: a user retry of a failed or cancelled job (a new attempt).
 * - `acknowledged_retry`: a retry of an `unknown_external_state` job after
 *   the user acknowledged that the provider may already have billed it.
 * - `reconcile`: the provider was asked about the unknown submit and gave a
 *   definite answer.
 * - `approved`: someone approved a job that waited for approval.
 * - `fallback`: a routed job's attempt failed with a retryable provider
 *   error that cannot have been billed, and the engine moves it to the next
 *   eligible candidate (a new attempt, like a retry). It waits for approval
 *   when the policy holds that candidate for it.
 * - `improve`: an attempt under an outcome contract ended without meeting
 *   it, the failure is retryable and the contract's attempts, spend limit
 *   and the shared budget allow another, so the engine queues the next
 *   attempt of the same request (a new attempt, like a retry). It waits for
 *   approval when the policy holds the next attempt for it.
 */
export const GATED_REASONS = ["retry", "acknowledged_retry", "reconcile", "approved", "fallback", "improve"] as const;
export type GatedReason = (typeof GATED_REASONS)[number];

export interface TransitionEdge {
  to: JobState;
  /** When set, the edge is accepted only with this reason (or one of these reasons). */
  reason?: GatedReason | readonly GatedReason[];
}

/** The reasons that gate `edge`, or undefined when it takes any reason. */
export function edgeReasons(edge: TransitionEdge): readonly GatedReason[] | undefined {
  if (edge.reason === undefined) return undefined;
  return typeof edge.reason === "string" ? [edge.reason] : edge.reason;
}

/** The only definition of which moves are legal. */
export const TRANSITIONS: Readonly<Record<JobState, readonly TransitionEdge[]>> = {
  waiting_approval: [
    { to: "queued", reason: "approved" },
    // Rejected, or withdrawn before anyone decided.
    { to: "cancelled" },
    { to: "failed" },
  ],
  queued: [{ to: "running" }, { to: "submitting" }, { to: "cancelled" }, { to: "failed" }],
  running: [
    { to: "collecting" },
    { to: "completed" },
    { to: "failed" },
    { to: "cancelled" },
    // A remote paid call interrupted mid-flight: it may have been billed.
    { to: "unknown_external_state" },
    // The attempt failed retryably and the next routing candidate takes over,
    // or it missed its outcome contract and the next attempt is queued.
    { to: "queued", reason: ["fallback", "improve"] },
    { to: "waiting_approval", reason: ["fallback", "improve"] },
  ],
  submitting: [
    { to: "waiting_external" },
    // The provider answered the submit with a finished result.
    { to: "collecting" },
    { to: "failed" },
    { to: "unknown_external_state" },
    // The provider refused the submit retryably and the next routing candidate
    // takes over, or the next attempt under an outcome contract is queued.
    { to: "queued", reason: ["fallback", "improve"] },
    { to: "waiting_approval", reason: ["fallback", "improve"] },
  ],
  waiting_external: [
    { to: "collecting" },
    { to: "cancel_requested" },
    { to: "cancelled" },
    { to: "failed" },
    // The provider reported the job failed, and the next attempt under an outcome contract is queued.
    { to: "queued", reason: "improve" },
    { to: "waiting_approval", reason: "improve" },
  ],
  cancel_requested: [
    { to: "cancelled" },
    // The job finished before the cancel took effect, or the provider reverted it.
    { to: "collecting" },
    { to: "waiting_external" },
    { to: "failed" },
  ],
  collecting: [
    { to: "completed" },
    { to: "failed" },
    // The result missed its outcome contract, and the next attempt is queued.
    { to: "queued", reason: "improve" },
    { to: "waiting_approval", reason: "improve" },
  ],
  unknown_external_state: [
    { to: "queued", reason: "acknowledged_retry" },
    // The retry is over the approval threshold: it waits before anything is sent.
    { to: "waiting_approval", reason: "acknowledged_retry" },
    { to: "waiting_external", reason: "reconcile" },
    { to: "failed", reason: "reconcile" },
  ],
  completed: [],
  failed: [
    { to: "queued", reason: "retry" },
    { to: "waiting_approval", reason: "retry" },
    // Re-collect a job whose download or verification failed, from the same external id.
    { to: "waiting_external", reason: "retry" },
  ],
  cancelled: [
    { to: "queued", reason: "retry" },
    { to: "waiting_approval", reason: "retry" },
  ],
};

export function canTransition(from: JobState, to: JobState, reason?: string): boolean {
  const edge = TRANSITIONS[from]?.find((e) => e.to === to);
  if (!edge) return false;
  const reasons = edgeReasons(edge);
  return reasons === undefined || (reasons as readonly string[]).includes(reason as string);
}

/** True when the edge starts a new attempt (a retry, a routing fallback to the next candidate, or the next attempt under an outcome contract). */
export function isRetryTransition(reason: string | undefined): boolean {
  return reason === "retry" || reason === "acknowledged_retry" || reason === "fallback" || reason === "improve";
}

export const INVALID_TRANSITION = "INVALID_TRANSITION";

export class InvalidTransitionError extends Error {
  readonly code = INVALID_TRANSITION;

  constructor(
    readonly jobId: string,
    readonly from: JobState,
    readonly to: JobState,
    readonly reason?: string
  ) {
    const edge = TRANSITIONS[from]?.find((e) => e.to === to);
    const gate = edge ? edgeReasons(edge) : undefined;
    const why = gate ? ` (requires reason ${gate.map((r) => `"${r}"`).join(" or ")}${reason ? `, got "${reason}"` : ""})` : "";
    super(`Job ${jobId} cannot move from ${from} to ${to}${why}`);
    this.name = "InvalidTransitionError";
  }
}

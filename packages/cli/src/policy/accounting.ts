/**
 * The shared shapes of cost accounting: what an operation is expected to
 * cost, what the budget holds for it, what the policy decided, and where the
 * budget stands. Every amount is a decimal string of USD (see `money.ts`),
 * never a float.
 */

/**
 * Where a cost figure is in its life:
 *
 * - `estimated`: priced before the run, from the model catalog or an
 *   existing estimator (exactly zero for local work and the mock provider).
 * - `reserved`: held against the budget, the work not yet settled.
 * - `committed`: settled at the estimate, because the provider did not
 *   report the charge.
 * - `confirmed`: settled at the charge the provider reported or that was
 *   metered.
 * - `unknown`: no price is known; no amount is invented for it.
 */
export type CostStatus = "estimated" | "reserved" | "committed" | "confirmed" | "unknown";

/** What an operation is expected to cost, before it runs. */
export interface CostEstimate {
  status: "estimated" | "unknown";
  /** Decimal-string USD. Present when `status` is `estimated`, absent when `unknown`. */
  usd?: string;
  /** How the figure was reached (for example a local operation, a catalog price, or no price). */
  basis: string;
  /** Where the figure came from (for example the catalog model it was priced from). */
  source: string;
}

export type ReservationState = "reserved" | "committed" | "confirmed" | "released";

/** An amount held against the shared budget for one job attempt, and how it ended. */
export interface Reservation {
  /** Decimal-string USD. */
  usd: string;
  state: ReservationState;
}

export type PolicyOutcome = "allowed" | "approval_required";

/** The policy's verdict on a request it did not refuse. */
export interface PolicyDecision {
  outcome: PolicyOutcome;
  /** The rules that were evaluated, in order. Empty when no policy is configured. */
  rules: string[];
  /** Who approved a request that required approval, and when (ISO 8601). */
  approvedBy?: { via: "cli" | "mcp" | "http"; at: string };
}

/**
 * Which budget refused a reservation: `shared` is the state directory's
 * spend limit (the policy's `maxSpendUsd`); `workflow` is one workflow run's
 * own budget, which only the jobs of that run draw on.
 */
export type BudgetScope = "shared" | "workflow";

/**
 * Where a budget stands: the shared one, or one workflow run's. Decimal-string
 * USD; `limit` and `remaining` are null when no limit is set.
 */
export interface BudgetSnapshot {
  limit: string | null;
  /** Held by open reservations. */
  reserved: string;
  /** Committed or confirmed spend. */
  settled: string;
  /** `limit - settled - reserved`. */
  remaining: string | null;
}

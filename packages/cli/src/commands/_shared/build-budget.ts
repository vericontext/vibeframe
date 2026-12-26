/**
 * @module _shared/build-budget
 *
 * The spend ceiling a build keeps while it runs.
 *
 * The plan checks the whole estimate against the cap before anything is
 * paid for. A running build can still drift past it: a provider bills more
 * than its estimate, a refused clip is retried on another provider, an
 * image costs more than its flat price. So every paid call goes through
 * {@link BuildBudget.spend}, which reserves the call's estimate first and
 * refuses the call when
 *
 *     actual cost of finished calls + estimates of calls in flight + this estimate > cap
 *
 * When a call returns, its estimate is replaced by what was metered (a
 * provider-reported charge or priced usage). A call that failed without a
 * charge costs nothing. A video still running at the provider keeps its
 * estimate.
 *
 * Calls already in flight together can each overrun their own estimate; the
 * budget cannot recall them, only stop the next submission.
 */

import { meterUsage } from "@vibeframe/ai-providers";

import { costOf } from "../../takes/record.js";

export interface BudgetedCall {
  beatId?: string;
  /** What is paid for: "video", "keyframe", "character:hero", ... */
  asset: string;
  /** What the call is expected to cost, from the plan's estimator. */
  estimateUsd: number;
}

export interface BudgetRefusal extends BudgetedCall {
  /** What was committed when the call was refused. */
  committedUsd: number;
}

/** Returned instead of the call's result when the call would cross the cap. */
export const OVER_BUDGET: unique symbol = Symbol("over-budget");

export class BuildBudget {
  private committed = 0;
  readonly refusals: BudgetRefusal[] = [];

  /** `capUsd` undefined: track spend, refuse nothing. */
  constructor(readonly capUsd?: number) {}

  /** Actual cost of finished calls plus estimates of calls in flight. */
  get committedUsd(): number {
    return this.committed;
  }

  /**
   * Reserve `call.estimateUsd`, run `fn`, then settle the reservation at
   * what was metered. `failed` says when a result means the provider did
   * not do the work (so, with nothing metered, it was not charged).
   */
  async spend<T>(
    call: BudgetedCall,
    fn: () => Promise<T>,
    failed: (result: T) => boolean = () => false
  ): Promise<T | typeof OVER_BUDGET> {
    const estimate = Math.max(0, call.estimateUsd);
    // Reserve synchronously, so concurrent beats cannot both pass the check.
    if (this.capUsd !== undefined && this.committed + estimate > this.capUsd + 1e-9) {
      this.refusals.push({ ...call, estimateUsd: estimate, committedUsd: this.committed });
      return OVER_BUDGET;
    }
    this.committed += estimate;
    let settled = estimate;
    try {
      const { result, usage } = await meterUsage(fn);
      if (usage.length > 0) settled = costOf(usage, () => ({ usd: estimate, basis: "estimate" })).usd;
      else if (failed(result)) settled = 0;
      return result;
    } finally {
      // A call that threw leaves its estimate reserved: it may have been billed.
      this.committed += settled - estimate;
    }
  }
}

/** True when a failed call was certainly not billed; an `unconfirmed` one keeps its estimate reserved. */
export function failedUnbilled(result: { success: boolean; errorKind?: string }): boolean {
  return !result.success && result.errorKind !== "unconfirmed";
}

/** One line for a build error or warning about refused calls. */
export function describeRefusals(budget: BuildBudget): string | undefined {
  if (budget.refusals.length === 0 || budget.capUsd === undefined) return undefined;
  const first = budget.refusals[0];
  const what = budget.refusals.length === 1 ? `1 paid call` : `${budget.refusals.length} paid calls`;
  return (
    `Stopped at the $${budget.capUsd.toFixed(2)} cost cap: ${what} not made ` +
    `(first: ${first.asset}${first.beatId ? ` for beat "${first.beatId}"` : ""}, ` +
    `$${first.estimateUsd.toFixed(2)} on top of $${first.committedUsd.toFixed(2)} committed).`
  );
}

/** The build's cost cap and where it came from. */
export function resolveCostCap(
  flagUsd: number | undefined,
  configUsd: number | null | undefined
): { usd: number; source: string } | undefined {
  if (flagUsd !== undefined) return { usd: flagUsd, source: "--max-cost" };
  if (typeof configUsd === "number" && Number.isFinite(configUsd)) {
    return { usd: configUsd, source: "build.maxCostUsd (vibe.config.json)" };
  }
  return undefined;
}

/** What a build or plan was asked to make, so a retry makes the same thing. */
export interface BuildSelection {
  beat?: string;
  tier?: string;
  videoModel?: string;
  resolution?: string;
  videoProvider?: string;
  composer?: string;
}

/** The selection as command flags, each value quoted when the shell would split it. */
export function selectionFlags(selection: BuildSelection): string {
  const quote = (value: string) => (/^[\w.,:/@-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
  const pairs: Array<[string, string | undefined]> = [
    ["--beat", selection.beat],
    ["--tier", selection.tier],
    ["--video-model", selection.videoModel],
    ["--resolution", selection.resolution],
    ["--video-provider", selection.videoProvider],
    ["--composer", selection.composer],
  ];
  return pairs.map(([flag, value]) => (value ? ` ${flag} ${quote(value)}` : "")).join("");
}

/**
 * The retries for a run refused at its cost cap: skip backdrops (when the
 * plan makes any), or raise the cap to the estimate. Both keep the beats,
 * tier, and video settings asked for, so a retry never builds something else.
 */
export function costCapRetries(opts: {
  command: "build" | "plan";
  projectDir: string;
  stage: string;
  selection: BuildSelection;
  estimateUsd: number;
  makesBackdrops: boolean;
}): string[] {
  const flags = selectionFlags(opts.selection);
  const base = `--stage ${opts.stage}${flags}`;
  return [
    ...(opts.makesBackdrops ? [`vibe ${opts.command} ${opts.projectDir} ${base} --skip-backdrop --json`] : []),
    `vibe build ${opts.projectDir} ${base} --max-cost ${opts.estimateUsd} --json`,
  ];
}

/**
 * Cost-tier metadata for CLI subcommands.
 *
 * Top-level `vibe --help` shows the four-tier table at the bottom; this
 * module attaches the tier *per subcommand* so users see the cost
 * directly on each `vibe <group> <sub> --help` page. The schema
 * generator also reads it back via the symbol stamped on each Command,
 * exposing the tier as `--describe` JSON for agents.
 *
 * The command modules apply the actual tier values near their command
 * registration so schema/help output stays close to the implementation.
 */

import type { Command } from "commander";
import chalk from "chalk";

import { COST_ESTIMATES } from "../output.js";

export type CostTier = "free" | "low" | "high" | "very-high";

/**
 * What a call in each tier costs, in the ranges `COST_ESTIMATES` gives its
 * commands. A tier is a kind of work as much as a price: image work is
 * `high` even when one image is a few cents.
 */
export const TIER_DESCRIPTION: Record<CostTier, string> = {
  "free": "local, no API call",
  "low": "about $0.01-$0.50 per call",
  "high": "about $0.01-$2 per call",
  "very-high": "about $0.50-$5 per clip, more for a whole build",
};

/**
 * Tier → chalk colorizer. Cool colors for safe tiers, warm for paid ones.
 * Used in `--help` footers (here) and in `vibe schema --list` human output.
 */
export const TIER_COLOR: Record<CostTier, (s: string) => string> = {
  "free": chalk.green,
  "low": chalk.cyan,
  "high": chalk.yellow,
  "very-high": chalk.red,
};

/**
 * Symbol used to stamp a Command with its cost tier. Hidden from
 * Commander's API surface; only `getCostTier` and `--describe` care.
 */
const COST_TIER_KEY = Symbol.for("@vibeframe/cli.costTier");

interface CostTieredCommand {
  [COST_TIER_KEY]?: CostTier;
}

/**
 * Attach a cost tier to a Command — adds a footer to its `--help`
 * output and stamps a private symbol so the schema generator can emit
 * `cost: "<tier>"`.
 *
 * Returns the command for chaining.
 */
export function applyTier<T extends Command>(cmd: T, tier: CostTier): T {
  (cmd as unknown as CostTieredCommand)[COST_TIER_KEY] = tier;
  // Append (rather than replace) so existing addHelpText("after", …)
  // examples blocks are preserved. Color signals tier at a glance —
  // green for free, red for very-high. Falls through chalk's NO_COLOR
  // / non-TTY detection automatically.
  // The command's own estimate when it has one, read at help time, when the
  // command knows its place in the tree.
  cmd.addHelpText("after", () => {
    const estimate = COST_ESTIMATES[commandPath(cmd)];
    const range = estimate && estimate.max > 0
      ? `about $${estimate.min.toFixed(2)}-$${estimate.max.toFixed(2)} ${estimate.unit}`
      : TIER_DESCRIPTION[tier];
    return `\n${TIER_COLOR[tier](`Cost: ${tier} (${range})`)}\n`;
  });
  return cmd;
}

/** "generate image" for `vibe generate image`: the names below the program. */
function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let at: Command | null = cmd; at?.parent; at = at.parent) names.unshift(at.name());
  return names.join(" ");
}

/**
 * Read back the cost tier from a Command, if `applyTier` was called.
 * Returns `undefined` for commands that haven't opted in (e.g. utility
 * commands like `setup`, `doctor`, `init`).
 */
export function getCostTier(cmd: Command): CostTier | undefined {
  return (cmd as unknown as CostTieredCommand)[COST_TIER_KEY];
}

/**
 * Bulk-apply tiers to a parent's already-registered subcommands by name.
 * Convenient for groups whose subcommands are registered via helper
 * functions (e.g. `registerHighlightsCommands(parent)` adds two
 * subcommands at once) — the caller doesn't have to track which slot
 * was filled most recently.
 *
 * Subcommands not present in `tiers` are left untiered. Names in
 * `tiers` that don't match any subcommand are silently ignored.
 */
export function applyTiers(parent: Command, tiers: Record<string, CostTier>): void {
  for (const cmd of parent.commands) {
    const tier = tiers[cmd.name()];
    if (tier) applyTier(cmd, tier);
  }
}

/**
 * `vibe take`: the record of every paid generation.
 *
 * Every video, image, and audio generation leaves a take (see takes/take.ts
 * and docs/take-graph.md). These commands list them, show one in full, total
 * the spend (saying how much of it is provider billing and how much is
 * estimate), promote an earlier take back into a project's beat slot, and
 * extend or edit a video take through its provider session.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, notFoundError, outputSuccess, spinner as createSpinner, usageError } from "./output.js";
import { upperBoundCost } from "./_shared/actual-cost.js";
import { createAndWriteJobRecord } from "./_shared/status-jobs.js";
import { executeTakeList, executeTakeLog, executeTakeShow, type TakeScope } from "../takes/query.js";
import { executeTakePromote } from "../takes/promote.js";
import { executeTakePrune } from "../takes/prune.js";
import { executeTakeSheet } from "../takes/sheet.js";
import { BEAT_SELECTION_HELP } from "./_shared/beat-selection.js";
import { executeTakeContinue, type TakeContinueResult } from "../takes/continue.js";
import type { VideoContinuation } from "@vibeframe/ai-providers";
import { TAKE_SLOTS, type TakeKind, type TakeSlot } from "../takes/take.js";

const KINDS: readonly TakeKind[] = ["video", "image", "audio"];

function scopeOf(options: { project?: string; global?: boolean }): TakeScope {
  return { cwd: process.cwd(), projectDir: options.project, global: options.global === true };
}

function kindOf(value: unknown): TakeKind | undefined {
  if (value === undefined) return undefined;
  if (!KINDS.includes(value as TakeKind)) {
    exitWithError(usageError(`Invalid --kind "${String(value)}".`, `Use one of: ${KINDS.join(", ")}.`));
  }
  return value as TakeKind;
}

function usd(value: number): string {
  return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** A take time as `YYYY-MM-DD HH:MM` in the reader's time zone (takes store UTC). */
export function localMinute(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export const takeCommand = new Command("take")
  .description("List, inspect, total, promote, continue, and prune the record of every paid generation (takes)")
  .addHelpText("after", `
A take is one generation as it happened: prompt, parameters, inputs and
outputs by hash, provider session, parent take, and cost with its basis
(reported by the provider, metered, estimate, or tier upper bound).

Inside a project, takes live in <project>/.vibeframe/takes/; elsewhere in
~/.vibeframe/takes/. Every take is also a line in ~/.vibeframe/ledger.jsonl,
which --global reads to cover every project on this machine.

A build records each beat asset (narration, backdrop, keyframe, video,
music) as a take. 'take promote' puts an earlier take back into its slot;
later builds keep it until the beat's cue changes or --force.

'take extend' and 'take edit' continue a video take through its provider
session (Grok and Gemini Omni extend and edit; Kling's legacy models
extend). The result is a new take whose parent is the one continued, made
for the same beat slot, so 'take promote' can put it into the build.

A project take keeps a copy of its output in .vibeframe/media/ so it can be
promoted back. 'take prune' removes copies no take refers to; with
--slots-only, also the copies of takes not in a slot now.

Examples:
  $ vibe take list --json
  $ vibe take list --beat 2 --kind video
  $ vibe take show take_mh2k1x0a_1f2e3d4c --json
  $ vibe take promote take_mh2k1x0a_1f2e3d4c --dry-run --json
  $ vibe take extend take_mh2k1x0a_1f2e3d4c --duration 6 --dry-run --json
  $ vibe take edit take_mh2k1x0a_1f2e3d4c --prompt "make it dusk" --max-cost 2
  $ vibe take log --since 2026-11-01 --json
  $ vibe take log --global
  $ vibe take prune --dry-run
  $ vibe take prune --slots-only --json
`);

takeCommand
  .command("list")
  .description("List takes, newest first")
  .option("--project <dir>", "Read this project's takes instead of the one around the current directory")
  .option("--global", "Read the global ledger: every take on this machine, in any project")
  .option("--kind <kind>", `Only this kind: ${KINDS.join(", ")}`)
  .option("--beat <id>", "Only takes a build made for this storyboard beat")
  .option("--since <date>", "Only takes made on or after this date (e.g. 2026-11-01)")
  .option("--limit <n>", "Most takes to show (default 50)")
  .action(async (options) => {
    const startedAt = Date.now();
    try {
      const limit = options.limit !== undefined ? Number(options.limit) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
        exitWithError(usageError(`Invalid --limit "${options.limit}".`, "Use a positive whole number."));
      }
      const result = await executeTakeList(scopeOf(options), {
        kind: kindOf(options.kind),
        beatId: options.beat,
        since: options.since,
        limit,
      });
      if (isJsonMode()) {
        outputSuccess({ command: "take list", startedAt, data: result as unknown as Record<string, unknown> });
        return;
      }
      if (result.takes.length === 0) {
        console.log(chalk.dim(`No takes in ${result.store}.`));
        return;
      }
      for (const take of result.takes) {
        const where = take.beatId ? ` beat ${take.beatId}${take.asset ? ` ${take.asset}` : ""}` : "";
        const held = take.inSlot ? chalk.green(take.inSlot.promoted ? "  [in slot, promoted]" : "  [in slot]") : "";
        console.log(
          `${chalk.bold(take.id)}  ${localMinute(take.createdAt)}  ${take.kind} ${take.operation}  ${take.provider}${take.model ? `/${take.model}` : ""}  ${take.status}  ${usd(take.usd)} (${take.basis})${where}${held}`,
        );
      }
      if (result.total > result.takes.length) console.log(chalk.dim(`${result.takes.length} of ${result.total} shown; use --limit for more.`));
    } catch (error) {
      exitWithError(failureFromError(error, "Could not list takes", { fallback: "general" }));
    }
  });

takeCommand
  .command("show")
  .description("Show one take in full")
  .argument("<take-id>", "Take id, e.g. take_mh2k1x0a_1f2e3d4c")
  .option("--project <dir>", "Look in this project first")
  .action(async (id: string, options) => {
    const startedAt = Date.now();
    try {
      const found = await executeTakeShow(id, scopeOf(options));
      if (!found) {
        exitWithError({ ...notFoundError(id), error: `Take not found: ${id}`, suggestion: "Run 'vibe take list --global' to see every take on this machine." });
      }
      if (isJsonMode()) {
        outputSuccess({ command: "take show", startedAt, data: { store: found.store, take: found.take } as unknown as Record<string, unknown> });
        return;
      }
      const { take } = found;
      console.log(chalk.bold(take.id));
      console.log(`  ${take.kind} ${take.operation} · ${take.provider}${take.model ? `/${take.model}` : ""} · ${take.status}`);
      console.log(`  cost ${usd(take.cost.usd)} (${take.cost.basis})`);
      if (take.parent) console.log(`  parent ${take.parent}`);
      console.log(`  prompt ${take.prompt}`);
      for (const output of take.outputs) console.log(`  output ${output.path}`);
      for (const input of take.inputs) console.log(`  input (${input.role}) ${input.path}`);
      console.log(chalk.dim(`  ${take.origin.via}: ${take.origin.command} · ${take.createdAt}`));
    } catch (error) {
      exitWithError(failureFromError(error, "Could not read the take", { fallback: "general" }));
    }
  });

takeCommand
  .command("log")
  .description("Total the spend on takes, and how much of it is provider billing")
  .option("--project <dir>", "Total this project's takes instead of the one around the current directory")
  .option("--global", "Total the global ledger: every take on this machine, in any project")
  .option("--kind <kind>", `Only this kind: ${KINDS.join(", ")}`)
  .option("--beat <id>", "Only takes a build made for this storyboard beat")
  .option("--since <date>", "Only takes made on or after this date (e.g. 2026-11-01)")
  .action(async (options) => {
    const startedAt = Date.now();
    try {
      const result = await executeTakeLog(scopeOf(options), { kind: kindOf(options.kind), beatId: options.beat, since: options.since });
      if (isJsonMode()) {
        outputSuccess({ command: "take log", startedAt, data: result as unknown as Record<string, unknown> });
        return;
      }
      console.log(`${chalk.bold(usd(result.totalUsd))} over ${result.takes} take(s)${result.since ? ` since ${result.since}` : ""} (${result.store})`);
      const billed = result.byBasis.reported + result.byBasis.metered;
      console.log(`  billing ${usd(billed)} · estimate ${usd(result.byBasis.estimate)} · upper bound ${usd(result.byBasis["upper-bound"])}`);
      if (result.failed.takes > 0) console.log(`  failed takes ${result.failed.takes} (${usd(result.failed.usd)})`);
      for (const g of result.byModel) console.log(`  ${g.key}  ${g.takes} take(s)  ${usd(g.usd)}`);
    } catch (error) {
      exitWithError(failureFromError(error, "Could not total takes", { fallback: "general" }));
    }
  });

takeCommand
  .command("promote")
  .description("Put a take's output into its beat slot; later builds keep it until the cue changes")
  .argument("<take-id>", "Take id, e.g. take_mh2k1x0a_1f2e3d4c")
  .option("--project <dir>", "Project to promote into (default: the one around the current directory)")
  .option("--beat <id>", "Beat to fill (default: the beat the take was made for)")
  .option("--asset <slot>", `Slot to fill: ${TAKE_SLOTS.join(", ")} (default: the slot the take was made for)`)
  .option("--dry-run", "Show what would change without writing")
  .action(async (id: string, options) => {
    const startedAt = Date.now();
    try {
      if (options.asset !== undefined && !TAKE_SLOTS.includes(options.asset as TakeSlot)) {
        exitWithError(usageError(`Invalid --asset "${String(options.asset)}".`, `Use one of: ${TAKE_SLOTS.join(", ")}.`));
      }
      const result = await executeTakePromote({
        takeId: id,
        cwd: process.cwd(),
        projectDir: options.project,
        beatId: options.beat,
        asset: options.asset as TakeSlot | undefined,
        dryRun: options.dryRun === true,
      });
      if (!result.success) exitWithError(result.failure);
      if (isJsonMode()) {
        outputSuccess({ command: "take promote", startedAt, dryRun: result.dryRun, data: result as unknown as Record<string, unknown> });
        return;
      }
      const verb = result.dryRun ? "Would promote" : "Promoted";
      console.log(`${verb} ${chalk.bold(result.takeId)} into the ${result.asset} slot of beat ${result.beatId} (${result.path})`);
      if (result.previousTakeId) console.log(chalk.dim(`  replaces ${result.previousTakeId}`));
      if (!result.dryRun) console.log(chalk.dim("  Run 'vibe build' to compose and render with it."));
    } catch (error) {
      exitWithError(failureFromError(error, "Could not promote the take", { fallback: "general" }));
    }
  });

/** A size in the unit that reads best: B, KB, or MB. */
export function formatBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

takeCommand
  .command("prune")
  .description("Remove take media copies no take refers to (--slots-only: keep only the copies of takes in a slot)")
  .option("--project <dir>", "Project to prune (default: the one around the current directory)")
  .option("--slots-only", "Also remove the copies of takes that do not fill a beat slot now; they can no longer be promoted from a copy")
  .option("--dry-run", "Show what would be removed without removing it")
  .action(async (options) => {
    const startedAt = Date.now();
    try {
      const result = await executeTakePrune({
        cwd: process.cwd(),
        projectDir: options.project,
        slotsOnly: options.slotsOnly === true,
        dryRun: options.dryRun === true,
      });
      if (!result.success) exitWithError(result.failure);
      if (isJsonMode()) {
        outputSuccess({ command: "take prune", startedAt, dryRun: result.dryRun, data: result as unknown as Record<string, unknown> });
        return;
      }
      const verb = result.dryRun ? "Would remove" : "Removed";
      console.log(`${verb} ${result.removed.length} file(s), ${formatBytes(result.freedBytes)}, from ${result.mediaDir}; kept ${result.kept}`);
      for (const file of result.removed) {
        const owners = file.takeIds ? ` (${file.takeIds.join(", ")})` : "";
        console.log(chalk.dim(`  ${file.reason.padEnd(12)} ${file.file}  ${formatBytes(file.bytes)}${owners}`));
      }
      if (result.unpromotable.length > 0) {
        console.log(chalk.yellow(`  ${result.unpromotable.length} take(s) ${result.dryRun ? "would lose" : "lost"} their copy and can be promoted only while their output file is unchanged.`));
      }
    } catch (error) {
      exitWithError(failureFromError(error, "Could not prune take media", { fallback: "general" }));
    }
  });

takeCommand
  .command("sheet")
  .description("Contact sheet of a project's video takes: three frames a take, the one in each slot marked, to choose what to promote")
  .option("--project <dir>", "Project to read (default: the one around the current directory)")
  .option("--beat <ids>", BEAT_SELECTION_HELP)
  .option("-o, --output <path>", "Sheet image, a .png inside the project (default .vibeframe/sheets/takes.png; later pages add -2, -3)")
  .action(async (options) => {
    const startedAt = Date.now();
    try {
      const result = await executeTakeSheet({
        cwd: process.cwd(),
        projectDir: options.project,
        beat: options.beat,
        output: options.output,
      });
      if (!result.success) exitWithError(result.failure);
      if (isJsonMode()) {
        outputSuccess({ command: "take sheet", startedAt, data: result as unknown as Record<string, unknown> });
        return;
      }
      if (result.takes === 0) {
        console.log("No completed video takes for these beats yet.");
        return;
      }
      for (const page of result.pages) {
        console.log(chalk.bold(page.path));
        for (const row of page.rows) {
          const settings = [row.provider, row.model, row.resolution].filter(Boolean).join(" ");
          const mark = row.inSlot ? chalk.green("in slot") : row.missing ? chalk.yellow("media gone") : chalk.dim("-");
          console.log(`  ${String(row.row).padStart(2)}  ${row.beatId.padEnd(12)} ${row.takeId}  ${settings}  $${row.costUsd.toFixed(2)}  ${mark}`);
        }
      }
      console.log(chalk.dim("  Promote a row: vibe take promote <take-id>"));
    } catch (error) {
      exitWithError(failureFromError(error, "Could not make the take sheet", { fallback: "general" }));
    }
  });

function registerContinuation(continuation: VideoContinuation): void {
  const extend = continuation === "extend";
  const cmd = takeCommand
    .command(continuation)
    .description(extend ? "Extend a video take from its last frame, through its provider session" : "Revise a video take with a prompt, through its provider session")
    .argument("<take-id>", "Video take id, e.g. take_mh2k1x0a_1f2e3d4c")
    .option("--project <dir>", "Look for the take in this project first")
    .option("--prompt <text>", extend ? "How the video carries on" : "What to change (required)")
    .option("-o, --output <path>", `Output file (default: beside the take's output, as <name>-${extend ? "extended" : "edited"}.mp4)`)
    .option("--max-cost <usd>", "Refuse before any provider request when the estimate is above this USD cap")
    .option("-k, --api-key <key>", "API key for the take's provider")
    .option("--no-wait", "Return once the provider accepted the job; check it with 'vibe status job'")
    .option("--dry-run", "Show the provider, output, and estimate without calling the provider");
  if (extend) {
    cmd
      .option("-d, --duration <sec>", "Seconds to add (provider's default when omitted)")
      .option("--negative <prompt>", "What to avoid (Kling only)");
  }
  cmd.action(async (id: string, options) => {
    const startedAt = Date.now();
    const command = `take ${continuation}`;
    let spin: ReturnType<typeof createSpinner> | null = null;
    try {
      const maxCostUsd = options.maxCost !== undefined ? Number.parseFloat(String(options.maxCost)) : undefined;
      if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
        exitWithError(usageError(`Invalid --max-cost "${String(options.maxCost)}".`, "Pass a USD amount, e.g. --max-cost 2."));
      }
      const duration = options.duration !== undefined ? Number(options.duration) : undefined;
      const run = (dryRun: boolean) =>
        executeTakeContinue({
          takeId: id,
          continuation,
          cwd: process.cwd(),
          projectDir: options.project,
          prompt: options.prompt,
          duration,
          negative: options.negative,
          output: options.output,
          wait: options.wait,
          dryRun,
          maxCostUsd,
          apiKey: options.apiKey,
          via: "cli",
          command,
        });
      // Plan first: every refusal (unknown take, a provider that cannot continue it, the cost cap) comes before the spinner.
      const plan = await run(true);
      if (!plan.success) exitWithError(plan.failure);
      if (options.dryRun) {
        if (isJsonMode()) {
          outputSuccess({ command, startedAt, dryRun: true, costUsd: plan.estimate.usd, costEstimated: true, data: plan as unknown as Record<string, unknown> });
          return;
        }
        printPlan(plan);
        return;
      }
      if (!isJsonMode()) spin = createSpinner(`${extend ? "Extending" : "Editing"} ${id} on ${plan.provider} (this may take a few minutes)...`).start();
      const result = await run(false);
      if (!result.success) exitWithError(result.failure);
      // A job left running gets a record, so 'vibe status job' can poll and download it later.
      const record =
        result.status !== "completed" && result.taskId
          ? await createAndWriteJobRecord({
              jobType: "generate-video",
              provider: result.provider,
              providerTaskId: result.taskId,
              providerJob: result.job,
              status: "running",
              command: `vibe ${command}`,
              prompt: result.prompt,
              outputPath: result.output,
              takeId: result.takeId,
            })
          : undefined;
      if (isJsonMode()) {
        // A provider that reported the charge was metered; outputSuccess prices the meter.
        const cost = result.metered
          ? { costUsd: undefined, estimated: undefined, warnings: [] as string[] }
          : upperBoundCost(result.estimate.usd, 1, result.provider);
        outputSuccess({
          command,
          startedAt,
          costUsd: cost.costUsd,
          costEstimated: cost.estimated,
          warnings: [...cost.warnings, ...(result.takeError ? [result.takeError] : [])],
          data: { ...(result as unknown as Record<string, unknown>), jobId: record?.id, statusCommand: record?.retryWith[0] },
        });
        return;
      }
      if (record) {
        spin?.succeed(chalk.green(`${extend ? "Extension" : "Edit"} started: ${result.provider} task ${result.taskId}`));
        console.log(chalk.dim(`  Check it with: ${record.retryWith[0]}`));
        return;
      }
      spin?.succeed(chalk.green(`${extend ? "Extended" : "Edited"} ${id}${result.takeId ? ` as ${chalk.bold(result.takeId)}` : ""}`));
      if (result.outputPath) console.log(`  Saved to: ${result.outputPath}`);
      if (result.takeError) console.log(chalk.yellow(`  ${result.takeError}`));
      if (result.takeId) console.log(chalk.dim(`  Put it into the build with: vibe take promote ${result.takeId}`));
    } catch (error) {
      spin?.stop();
      exitWithError(failureFromError(error, `Could not ${continuation} the take`, { fallback: "general" }));
    }
  });
}

function printPlan(plan: TakeContinueResult): void {
  console.log(`Would ${plan.continuation} ${chalk.bold(plan.parentTakeId)} on ${plan.provider} (job ${plan.source.id})`);
  if (plan.prompt) console.log(`  prompt ${plan.prompt}`);
  console.log(`  output ${plan.output}`);
  console.log(`  cost ${plan.estimate.basis === "upper-bound" ? "up to " : "about "}${usd(plan.estimate.usd)} (${plan.estimate.basis})`);
}

registerContinuation("extend");
registerContinuation("edit");

applyTiers(takeCommand, { list: "free", show: "free", log: "free", promote: "free", prune: "free", sheet: "free", extend: "very-high", edit: "very-high" });

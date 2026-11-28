/**
 * @module manifest/take
 * @description Read the take record: every paid generation, its inputs and
 *   outputs, its provider session, and what it cost with the basis of that
 *   figure; promote an earlier take back into a project's beat slot (free,
 *   no provider calls); prune take media copies (free, local); and extend
 *   or edit a video take through its provider session (paid).
 */

import { z } from "zod";

import { defineTool, failedTool, type AnyTool } from "../define-tool.js";
import { executeTakeList, executeTakeLog, executeTakeShow } from "../../takes/query.js";
import { executeTakePromote } from "../../takes/promote.js";
import { executeTakePrune } from "../../takes/prune.js";
import { executeTakeSheet } from "../../takes/sheet.js";
import { BEAT_SELECTION_HELP } from "../../commands/_shared/beat-selection.js";
import { executeTakeContinue, type TakeContinueResult } from "../../takes/continue.js";
import { TAKE_SLOTS } from "../../takes/take.js";

const SCOPE = {
  projectDir: z.string().optional().describe("Project whose takes to read. Defaults to the project around the workspace, else the global store."),
  global: z.boolean().optional().describe("Read the global ledger instead: every take on this machine, in any project."),
};

const FILTER = {
  kind: z.enum(["video", "image", "audio"]).optional().describe("Only this kind of take."),
  beatId: z.string().optional().describe("Only takes a build made for this storyboard beat."),
  since: z.string().optional().describe("Only takes made on or after this date, e.g. 2026-11-01."),
};

export const takeListTool = defineTool({
  name: "take_list",
  category: "take",
  cost: "free",
  title: "List Takes",
  annotations: { readOnly: true, openWorld: false },
  description:
    "List takes (the record of every paid generation), newest first: id, kind, provider/model, status, cost and its basis (reported, metered, estimate, upper-bound), prompt, output path, the beat slot a build made it for, and inSlot when its output is what that slot holds now.",
  schema: z.object({
    ...SCOPE,
    ...FILTER,
    limit: z.number().int().positive().optional().describe("Most takes to return (default 50)."),
  }),
  async execute(args, ctx) {
    const result = await executeTakeList(
      { cwd: ctx.workingDirectory, projectDir: args.projectDir, global: args.global },
      { kind: args.kind, beatId: args.beatId, since: args.since, limit: args.limit },
    );
    return {
      success: true,
      data: result as unknown as Record<string, unknown>,
      humanLines: [`${result.takes.length} of ${result.total} take(s) in ${result.store}`],
    };
  },
});

export const takeShowTool = defineTool({
  name: "take_show",
  category: "take",
  cost: "free",
  title: "Show Take",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Show one take in full: prompt, parameters, inputs and outputs with sha256, provider session handle, parent take, origin, and cost with its usage records.",
  schema: z.object({
    takeId: z.string().describe("Take id, e.g. take_mh2k1x0a_1f2e3d4c"),
    projectDir: SCOPE.projectDir,
  }),
  async execute(args, ctx) {
    const found = await executeTakeShow(args.takeId, { cwd: ctx.workingDirectory, projectDir: args.projectDir });
    if (!found) return { success: false, error: `Take not found: ${args.takeId}` };
    return {
      success: true,
      data: { store: found.store, take: found.take } as unknown as Record<string, unknown>,
      humanLines: [`${found.take.id}: ${found.take.kind} ${found.take.operation} (${found.take.provider}), $${found.take.cost.usd} ${found.take.cost.basis}`],
    };
  },
});

export const takeLogTool = defineTool({
  name: "take_log",
  category: "take",
  cost: "free",
  title: "Total Take Spend",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Total the spend on takes by provider, model, and kind, and split it by basis: provider-reported or metered billing versus estimates and tier upper bounds. Use global for every project on this machine.",
  schema: z.object({ ...SCOPE, ...FILTER }),
  async execute(args, ctx) {
    const result = await executeTakeLog(
      { cwd: ctx.workingDirectory, projectDir: args.projectDir, global: args.global },
      { kind: args.kind, beatId: args.beatId, since: args.since },
    );
    return {
      success: true,
      data: result as unknown as Record<string, unknown>,
      humanLines: [`$${result.totalUsd} over ${result.takes} take(s) (${result.store})`],
    };
  },
});

export const takePromoteTool = defineTool({
  name: "take_promote",
  category: "take",
  cost: "free",
  title: "Promote Take",
  annotations: { readOnly: false, openWorld: false },
  description:
    "Put an earlier take's output back into a project's beat slot (narration, backdrop, keyframe, video, music), replacing what the slot holds. Later builds keep the promoted take until the beat's cue is edited or the build runs with force. Free; copies a preserved file, no provider call. Use dryRun to see the change first.",
  schema: z.object({
    takeId: z.string().describe("Take id, e.g. take_mh2k1x0a_1f2e3d4c"),
    projectDir: SCOPE.projectDir,
    beatId: z.string().optional().describe("Beat to fill. Default: the beat the take was made for."),
    asset: z.enum(TAKE_SLOTS).optional().describe("Slot to fill. Default: the slot the take was made for."),
    dryRun: z.boolean().optional().describe("Report what would change without writing."),
  }),
  async execute(args, ctx) {
    const result = await executeTakePromote({ ...args, cwd: ctx.workingDirectory });
    if (!result.success) return failedTool(result, "Could not promote the take");
    return {
      success: true,
      data: result as unknown as Record<string, unknown>,
      humanLines: [`${result.dryRun ? "Would promote" : "Promoted"} ${result.takeId} into the ${result.asset} slot of beat ${result.beatId} (${result.path})`],
    };
  },
});

export const takePruneTool = defineTool({
  name: "take_prune",
  category: "take",
  cost: "free",
  title: "Prune Take Media",
  annotations: { readOnly: false, destructive: true, openWorld: false },
  description:
    "Remove a project's take media copies (.vibeframe/media/) that no take refers to, and stale temp files. With slotsOnly, also remove the copies of takes that do not fill a beat slot now; those takes stay recorded but can be promoted only while their output file is unchanged (listed in unpromotable). Never touches take records or slot files. Free; run with dryRun first.",
  schema: z.object({
    projectDir: z.string().optional().describe("Project to prune. Defaults to the project around the workspace."),
    slotsOnly: z.boolean().optional().describe("Also remove the copies of takes that do not fill a slot now."),
    dryRun: z.boolean().optional().describe("Report what would be removed without removing it."),
  }),
  async execute(args, ctx) {
    const result = await executeTakePrune({ ...args, cwd: ctx.workingDirectory });
    if (!result.success) return failedTool(result, "Could not prune take media");
    return {
      success: true,
      data: result as unknown as Record<string, unknown>,
      humanLines: [`${result.dryRun ? "Would remove" : "Removed"} ${result.removed.length} file(s), ${result.freedBytes} bytes; kept ${result.kept}`],
    };
  },
});

export const takeSheetTool = defineTool({
  name: "take_sheet",
  category: "take",
  cost: "free",
  title: "Take Contact Sheet",
  annotations: { readOnly: false, destructive: false, openWorld: false },
  description:
    "Make a contact sheet PNG of a project's completed video takes: one row per take, three frames each (10%, 50%, 90%), beats in storyboard order, a green border on the take that fills the beat's video slot now. The image has no text; the result names every row (take id, provider, model, resolution, cost, in slot). Look at the image, then promote the take you choose with take_promote. Free and local.",
  schema: z.object({
    projectDir: z.string().optional().describe("Project to read. Defaults to the project around the workspace."),
    beat: z.string().optional().describe(`${BEAT_SELECTION_HELP}.`),
    output: z.string().optional().describe("Sheet image: a .png path inside the project. Default .vibeframe/sheets/takes.png; later pages add -2, -3."),
  }),
  async execute(args, ctx) {
    const result = await executeTakeSheet({ ...args, cwd: ctx.workingDirectory });
    if (!result.success) return failedTool(result, "Could not make the take sheet");
    return {
      success: true,
      data: result as unknown as Record<string, unknown>,
      humanLines:
        result.takes === 0
          ? ["No completed video takes for these beats yet."]
          : result.pages.map((page) => `${page.path}: ${page.rows.length} take(s)`),
    };
  },
});

const CONTINUE = {
  takeId: z.string().describe("Video take id, e.g. take_mh2k1x0a_1f2e3d4c"),
  projectDir: z.string().optional().describe("Project to look for the take in first."),
  output: z.string().optional().describe("Output file. Default: beside the take's output, as <name>-extended.mp4 or <name>-edited.mp4."),
  maxCostUsd: z.number().nonnegative().optional().describe("Refuse before any provider request when the estimate is above this USD cap."),
  wait: z.boolean().optional().describe("Wait for the provider to finish (default true). False returns once it accepted the job."),
  dryRun: z.boolean().optional().describe("Report the provider, output path, and cost estimate without calling the provider."),
};

function continuedData(result: TakeContinueResult): Record<string, unknown> {
  // A metered continuation leaves costUsd to the call's usage meter; otherwise report the estimate.
  const cost = result.metered ? {} : { costUsd: result.estimate.usd, costEstimated: true };
  return { ...cost, ...(result as unknown as Record<string, unknown>) };
}

function continuedLine(result: TakeContinueResult): string {
  const done = result.continuation === "extend" ? "Extended" : "Edited";
  if (result.dryRun) {
    return `Would ${result.continuation} ${result.parentTakeId} on ${result.provider}: ${result.estimate.basis === "upper-bound" ? "up to" : "about"} $${result.estimate.usd} -> ${result.output}`;
  }
  if (result.status !== "completed") return `${result.provider} accepted the ${result.continuation} of ${result.parentTakeId} (task ${result.taskId}, ${result.status})`;
  return `${done} ${result.parentTakeId}${result.takeId ? ` as ${result.takeId}` : ""} -> ${result.outputPath}`;
}

export const takeExtendTool = defineTool({
  name: "take_extend",
  category: "take",
  cost: "very-high",
  title: "Extend Take",
  annotations: { readOnly: false, openWorld: true },
  description:
    "Extend a video take from its last frame through its provider session (Grok and Gemini Omni; Kling legacy models). Records a new take whose parent is the one extended, for the same beat slot, so take_promote can put it into the build. Paid: run with dryRun first and confirm the spend; maxCostUsd refuses before any request.",
  schema: z.object({
    ...CONTINUE,
    prompt: z.string().optional().describe("How the video carries on."),
    duration: z.number().positive().optional().describe("Seconds to add. The provider's default when omitted."),
    negative: z.string().optional().describe("What to avoid (Kling only)."),
  }),
  async execute(args, ctx) {
    const result = await executeTakeContinue({ ...args, continuation: "extend", cwd: ctx.workingDirectory, via: "mcp", command: "take_extend" });
    if (!result.success) return failedTool(result, "Could not extend the take");
    return { success: true, data: continuedData(result), humanLines: [continuedLine(result)] };
  },
});

export const takeEditTool = defineTool({
  name: "take_edit",
  category: "take",
  cost: "very-high",
  title: "Edit Take",
  annotations: { readOnly: false, openWorld: true },
  description:
    "Revise a video take with a prompt through its provider session (Grok and Gemini Omni). Records a new take whose parent is the one edited, for the same beat slot, so take_promote can put it into the build. Paid: run with dryRun first and confirm the spend; maxCostUsd refuses before any request.",
  schema: z.object({
    ...CONTINUE,
    prompt: z.string().min(1).describe("What to change."),
  }),
  async execute(args, ctx) {
    const result = await executeTakeContinue({ ...args, continuation: "edit", cwd: ctx.workingDirectory, via: "mcp", command: "take_edit" });
    if (!result.success) return failedTool(result, "Could not edit the take");
    return { success: true, data: continuedData(result), humanLines: [continuedLine(result)] };
  },
});

export const takeTools: readonly AnyTool[] = [
  takeListTool as unknown as AnyTool,
  takeShowTool as unknown as AnyTool,
  takeLogTool as unknown as AnyTool,
  takePromoteTool as unknown as AnyTool,
  takePruneTool as unknown as AnyTool,
  takeSheetTool as unknown as AnyTool,
  takeExtendTool as unknown as AnyTool,
  takeEditTool as unknown as AnyTool,
];

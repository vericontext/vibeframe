import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

import { defineTool, type AnyTool } from "../define-tool.js";
import { parseStoryboard } from "../../commands/_shared/storyboard-parse.js";
import {
  getStoryboardBeat,
  moveStoryboardBeat,
  setStoryboardCue,
  validateStoryboardMarkdown,
} from "../../commands/_shared/storyboard-edit.js";
import { executeStoryboardRevision } from "../../commands/_shared/storyboard-revise.js";
import { createBuildPlan } from "../../commands/_shared/build-plan.js";
import { BUILD_VIDEO_PROVIDERS } from "../../commands/_shared/build-video-providers.js";
import { TTS_PROVIDER_NAMES } from "../../commands/_shared/tts-providers.js";
import { BEAT_SELECTION_HELP } from "../../commands/_shared/beat-selection.js";
import { FORCEABLE_ASSETS } from "../../commands/_shared/build-force.js";

const PROJECT_DIR_DESCRIPTION =
  "Project directory. Defaults to the surface's cwd; in MCP hosts, relative paths resolve under the configured server workspace.";

const projectDirSchema = z.object({
  projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
});

async function readStoryboard(
  projectDir: string
): Promise<{ path: string; markdown: string } | null> {
  const path = resolve(projectDir, "STORYBOARD.md");
  if (!existsSync(path)) return null;
  return { path, markdown: await readFile(path, "utf-8") };
}

export const storyboardListTool = defineTool({
  name: "storyboard_list",
  category: "storyboard",
  cost: "free",
  title: "List Storyboard Beats",
  annotations: { readOnly: true, openWorld: false },
  description: "List beats, ids, durations, and cue blocks from a project's STORYBOARD.md.",
  schema: projectDirSchema,
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const file = await readStoryboard(projectDir);
    if (!file) return { success: false, error: `STORYBOARD.md not found in ${projectDir}` };
    const parsed = parseStoryboard(file.markdown);
    return {
      success: true,
      data: {
        projectDir,
        beats: parsed.beats.map((beat) => ({
          id: beat.id,
          heading: beat.heading,
          durationSec: beat.duration ?? null,
          cues: beat.cues ?? {},
        })),
      },
      humanLines: parsed.beats.map((beat) => `${beat.id} ${beat.duration ?? "-"}s ${beat.heading}`),
    };
  },
});

export const storyboardValidateTool = defineTool({
  name: "storyboard_validate",
  category: "storyboard",
  cost: "free",
  title: "Validate Storyboard",
  annotations: { readOnly: true, openWorld: false },
  description: "Validate STORYBOARD.md beat ids and cue blocks.",
  schema: projectDirSchema,
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const file = await readStoryboard(projectDir);
    if (!file) return { success: false, error: `STORYBOARD.md not found in ${projectDir}` };
    const result = validateStoryboardMarkdown(file.markdown);
    return {
      success: result.ok,
      data: {
        ok: result.ok,
        issues: result.issues,
        beats: result.beats.map((beat) => ({
          id: beat.id,
          heading: beat.heading,
          durationSec: beat.duration ?? null,
          cues: beat.cues ?? {},
        })),
      },
      humanLines: [
        `Storyboard ${result.ok ? "valid" : "invalid"} — ${result.beats.length} beat(s)`,
      ],
      error: result.ok
        ? undefined
        : `${result.issues.filter((issue) => issue.severity === "error").length} storyboard error(s)`,
    };
  },
});

export const storyboardGetTool = defineTool({
  name: "storyboard_get",
  category: "storyboard",
  cost: "free",
  title: "Get Storyboard Beat",
  annotations: { readOnly: true, openWorld: false },
  description: "Return one STORYBOARD.md beat as structured data.",
  schema: z.object({
    projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
    beat: z.string().describe("Beat id to return."),
  }),
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const file = await readStoryboard(projectDir);
    if (!file) return { success: false, error: `STORYBOARD.md not found in ${projectDir}` };
    const beat = getStoryboardBeat(file.markdown, args.beat);
    if (!beat) return { success: false, error: `Beat not found: ${args.beat}` };
    return {
      success: true,
      data: { beat },
      humanLines: [JSON.stringify(beat, null, 2)],
    };
  },
});

export const storyboardSetTool = defineTool({
  name: "storyboard_set",
  category: "storyboard",
  cost: "free",
  title: "Set Storyboard Cue",
  annotations: { readOnly: false, idempotent: true, openWorld: false },
  description: "Set or unset one cue on one beat in STORYBOARD.md.",
  schema: z.object({
    projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
    beat: z.string().describe("Beat id to mutate."),
    key: z.string().describe("Cue key to set."),
    value: z.string().optional().describe("Cue value. Required unless unset is true."),
    jsonValue: z.boolean().optional().describe("Parse value as JSON before writing."),
    unset: z.boolean().optional().describe("Remove the cue key."),
  }),
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const file = await readStoryboard(projectDir);
    if (!file) return { success: false, error: `STORYBOARD.md not found in ${projectDir}` };
    try {
      const value =
        args.jsonValue && args.value !== undefined ? JSON.parse(args.value) : args.value;
      const next = setStoryboardCue(file.markdown, {
        beatId: args.beat,
        key: args.key,
        value,
        unset: args.unset,
      });
      await writeFile(file.path, next, "utf-8");
      return {
        success: true,
        data: { beat: args.beat, key: args.key },
        humanLines: [`Updated ${args.beat}.${args.key}`],
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
});

export const storyboardMoveTool = defineTool({
  name: "storyboard_move",
  category: "storyboard",
  cost: "free",
  title: "Reorder Storyboard Beat",
  annotations: { readOnly: false, openWorld: false },
  description: "Move one beat after another beat in STORYBOARD.md.",
  schema: z.object({
    projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
    beat: z.string().describe("Beat id to move."),
    after: z.string().describe("Beat id that should precede the moved beat."),
  }),
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const file = await readStoryboard(projectDir);
    if (!file) return { success: false, error: `STORYBOARD.md not found in ${projectDir}` };
    try {
      const next = moveStoryboardBeat(file.markdown, {
        beatId: args.beat,
        afterBeatId: args.after,
      });
      await writeFile(file.path, next, "utf-8");
      return {
        success: true,
        data: { beat: args.beat, after: args.after },
        humanLines: [`Moved ${args.beat} after ${args.after}`],
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
});

export const storyboardReviseTool = defineTool({
  name: "storyboard_revise",
  category: "storyboard",
  cost: "low",
  title: "Revise Storyboard with AI",
  annotations: { readOnly: false, openWorld: true },
  description:
    "Revise an existing STORYBOARD.md from a natural-language request. Reads project context, validates the revised storyboard, and writes unless dryRun is true.",
  schema: z.object({
    projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
    request: z
      .string()
      .describe("Revision request, e.g. 'make the hook punchier and shorten to 30 seconds'."),
    durationSec: z.number().optional().describe("Target total duration in seconds."),
    composer: z
      .enum(["claude", "openai", "gemini"])
      .optional()
      .describe("Revision LLM provider. Defaults to project config or available API keys."),
    dryRun: z.boolean().optional().describe("Preview the revised storyboard without writing."),
  }),
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const result = await executeStoryboardRevision({
      projectDir,
      request: args.request,
      durationSec: args.durationSec,
      composer: args.composer,
      dryRun: args.dryRun ?? false,
    });
    return {
      success: result.success,
      data: result as unknown as Record<string, unknown>,
      humanLines: [
        result.success
          ? `Storyboard revised: ${result.summary || result.changedBeats.join(", ") || "ok"}`
          : `Storyboard revision failed: ${result.message ?? result.code ?? "unknown error"}`,
      ],
      error: result.success ? undefined : (result.message ?? result.code),
    };
  },
});

export const planTool = defineTool({
  name: "plan",
  category: "storyboard",
  cost: "free",
  title: "Plan Build Cost and Stages",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Read STORYBOARD.md and return the build plan, missing artifacts, provider needs, and estimated cost.",
  schema: z.object({
    projectDir: z.string().optional().describe(PROJECT_DIR_DESCRIPTION),
    stage: z
      .enum(["assets", "compose", "sync", "render", "all"])
      .optional()
      .describe("Stage to plan. Default all."),
    beat: z.string().optional().describe(`${BEAT_SELECTION_HELP}.`),
    mode: z.enum(["agent", "batch", "auto"]).optional().describe("Build mode. Default auto."),
    skipNarration: z
      .boolean()
      .optional()
      .describe("Don't include narration generation in the plan."),
    skipBackdrop: z
      .boolean()
      .optional()
      .describe("Don't include backdrop image generation in the plan."),
    skipVideo: z.boolean().optional().describe("Don't include video generation in the plan."),
    skipMusic: z.boolean().optional().describe("Don't include music generation in the plan."),
    ttsProvider: z
      .enum(TTS_PROVIDER_NAMES)
      .optional()
      .describe("TTS provider override."),
    voice: z.string().optional().describe("Voice id."),
    imageProvider: z.string().optional().describe("Image provider override."),
    imageQuality: z.enum(["standard", "hd"]).optional().describe("Image quality override."),
    imageSize: z.string().optional().describe("Image size override."),
    videoTier: z
      .enum(["draft", "final"])
      .optional()
      .describe("Video tier from build.video in vibe.config.json (provider, model, resolution)."),
    videoModel: z
      .string()
      .optional()
      .describe("Video model for every beat (catalog ID or alias, e.g. lite); a beat's videoModel cue wins."),
    resolution: z
      .string()
      .optional()
      .describe("Video resolution for every beat (e.g. 480p, 720p); a beat's resolution cue wins."),
    videoProvider: z
      .enum(BUILD_VIDEO_PROVIDERS)
      .optional()
      .describe("Video provider override."),
    musicProvider: z
      .enum(["elevenlabs", "replicate"])
      .optional()
      .describe("Music provider override."),
    composer: z
      .enum(["template", "footage"])
      .optional()
      .describe(
        "The deterministic composer the build will run (template or footage). Omit it when the host agent authors each scene."
      ),
    force: z.boolean().optional().describe("Remake every asset that already exists."),
    forceAssets: z
      .array(z.enum(FORCEABLE_ASSETS))
      .optional()
      .describe("Remake only these kinds of existing assets, e.g. [\"video\"] for a new take of each clip from its current keyframe."),
  }),
  async execute(args, ctx) {
    const projectDir = args.projectDir
      ? resolve(ctx.workingDirectory, args.projectDir)
      : ctx.workingDirectory;
    const plan = await createBuildPlan({
      projectDir,
      stage: args.stage,
      beat: args.beat,
      mode: args.mode,
      skipNarration: args.skipNarration,
      skipBackdrop: args.skipBackdrop,
      skipVideo: args.skipVideo,
      skipMusic: args.skipMusic,
      ttsProvider: args.ttsProvider,
      voice: args.voice,
      imageProvider: args.imageProvider,
      imageQuality: args.imageQuality,
      imageSize: args.imageSize,
      videoProvider: args.videoProvider,
      videoTier: args.videoTier,
      videoModel: args.videoModel,
      videoResolution: args.resolution,
      musicProvider: args.musicProvider,
      composer: args.composer,
      force: args.forceAssets?.length ? args.forceAssets : args.force,
    });
    return {
      success: plan.validation.ok,
      data: plan as unknown as Record<string, unknown>,
      humanLines: [
        `Plan ${plan.status}: ${plan.beats.length} beat(s), missing=${plan.missing.join(", ") || "none"}, est=$${plan.estimatedCostUsd.toFixed(2)}`,
      ],
      error: plan.validation.ok ? undefined : "Storyboard validation failed",
    };
  },
});

export const storyboardTools: readonly AnyTool[] = [
  storyboardListTool as unknown as AnyTool,
  storyboardValidateTool as unknown as AnyTool,
  storyboardGetTool as unknown as AnyTool,
  storyboardSetTool as unknown as AnyTool,
  storyboardMoveTool as unknown as AnyTool,
  storyboardReviseTool as unknown as AnyTool,
  planTool as unknown as AnyTool,
];

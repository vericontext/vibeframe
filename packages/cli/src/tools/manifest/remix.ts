/**
 * @module manifest/pipeline
 * @description Pipeline tools.
 *   remix_highlights, remix_auto_shorts (long-form -> clips),
 *   run (YAML pipeline executor - wraps top-level `vibe run`).
 *
 * `pipeline_script_to_video` was retired alongside the CLI subcommand -
 * the skill-driven `build` flow replaces it (idempotent, cheaper,
 * per-beat editable). `remix_regenerate_scene` followed it out for the
 * same reason: `vibe build <project> --beat <id> --force` regenerates one
 * beat against the storyboard the project already owns.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { defineTool, type AnyTool, failedTool } from "../define-tool.js";
import {
  executeHighlights,
  executeAutoShorts,
} from "../../commands/ai-highlights.js";
import { loadPipeline, executePipeline, pipelineCost } from "../../pipeline/index.js";
import { usageError } from "../../commands/output.js";
import { loadWorkflow } from "../../workflow/load.js";
import { STT_KEYS_TEXT, sttSchema } from "./_stt.js";

export const pipelineHighlightsTool = defineTool({
  name: "remix_highlights",
  category: "pipeline",
  cost: "high",
  title: "Extract Video Highlights",
  annotations: { readOnly: false, openWorld: true },
  description:
    `Extract highlight clips from a longer video using AI analysis. Requires ANTHROPIC_API_KEY plus a transcription key, or GOOGLE_API_KEY (with useGemini). ${STT_KEYS_TEXT}.`,
  schema: z.object({
    media: z.string().describe("Path to the input video or audio file"),
    output: z.string().optional().describe("Path for a JSON file with the highlights"),
    duration: z.number().optional().describe("Target total duration of the highlights in seconds (default: no target)"),
    count: z.number().optional().describe("Maximum number of highlights (default: no limit)"),
    threshold: z.number().optional().describe("Minimum confidence threshold 0-1 (default: 0.7)"),
    criteria: z.enum(["emotional", "informative", "funny", "all"]).optional().describe("Highlight selection criteria (default: all)"),
    language: z.string().optional().describe("Language code for transcription (default: detected)"),
    stt: sttSchema,
    useGemini: z.boolean().optional().describe("Use Gemini visual+audio analysis for a video file (requires GOOGLE_API_KEY); audio files are always transcribed"),
    lowRes: z.boolean().optional().describe("Use lower resolution for Gemini analysis of longer videos"),
  }),
  async execute(args) {
    const result = await executeHighlights(args);
    if (!result.success) return failedTool(result, "Highlights failed");
    return {
      success: true,
      data: {
        highlights: result.highlights.length,
        totalDuration: result.totalDuration,
        totalHighlightDuration: result.totalHighlightDuration,
        outputPath: result.outputPath,
      },
      humanLines: [`✅ ${result.highlights.length} highlights extracted${result.outputPath ? ` → ${result.outputPath}` : ""}`],
    };
  },
});

export const pipelineAutoShortsTool = defineTool({
  name: "remix_auto_shorts",
  category: "pipeline",
  cost: "high",
  title: "Generate Auto Shorts",
  annotations: { readOnly: false, openWorld: true },
  description:
    "Automatically generate short-form content (Reels/TikTok/Shorts) from a longer video. Same API key requirements as remix_highlights.",
  schema: z.object({
    video: z.string().describe("Path to the input video file"),
    outputDir: z.string().optional().describe("Output directory for shorts (default: the input video's folder)"),
    duration: z.number().optional().describe("Target duration per short in seconds (default: 60)"),
    count: z.number().optional().describe("Number of shorts to generate (default: 1)"),
    aspect: z.enum(["9:16", "1:1"]).optional().describe("Output aspect ratio (default: 9:16)"),
    addCaptions: z.boolean().optional().describe("Not implemented yet: shorts have no captions, and asking for them adds a warning"),
    captionStyle: z.enum(["minimal", "bold", "animated"]).optional().describe("Caption style (not implemented yet)"),
    analyzeOnly: z.boolean().optional().describe("Only analyze without generating shorts"),
    language: z.string().optional().describe("Language code for transcription (default: detected)"),
    stt: sttSchema,
    useGemini: z.boolean().optional().describe("Use Gemini visual+audio analysis (requires GOOGLE_API_KEY)"),
    lowRes: z.boolean().optional().describe("Use lower resolution for Gemini analysis of longer videos"),
  }),
  async execute(args) {
    const result = await executeAutoShorts(args);
    if (!result.success) return failedTool(result, "Auto-shorts failed");
    return {
      success: true,
      data: {
        shorts: result.shorts.length,
        shortsDetails: result.shorts.map((s) => ({
          index: s.index,
          duration: s.duration,
          confidence: s.confidence,
          reason: s.reason,
          outputPath: s.outputPath,
        })),
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      },
      humanLines: [`✅ ${result.shorts.length} shorts generated`],
    };
  },
});

// Wraps top-level `vibe run <pipeline>`. The CLI command is hand-written.
export const pipelineRunTool = defineTool({
  name: "run",
  category: "pipeline",
  cost: "very-high",
  title: "Run YAML Pipeline",
  annotations: { readOnly: false, openWorld: true },
  description:
    "Execute a declarative YAML pipeline (Video as Code). Accepts either a file path or inline YAML. Supports dry-run, resume-from-checkpoint, and budget limits. Cost depends on the steps — use dryRun: true first to preview.",
  schema: z.object({
    pipelinePath: z.string().optional().describe("Path to a pipeline YAML file. Mutually exclusive with pipelineYaml."),
    pipelineYaml: z.string().optional().describe("Inline YAML pipeline content. Mutually exclusive with pipelinePath."),
    outputDir: z.string().optional().describe("Directory for step outputs (default: pipeline's dir)"),
    dryRun: z.boolean().optional().describe("Validate and show execution plan without running (default: false)"),
    resume: z.boolean().optional().describe("Resume from last checkpoint, skipping completed steps"),
    failFast: z.boolean().optional().describe("Stop on first failed step (default: continue)"),
    budgetUsd: z.number().optional().describe("Abort if upper-bound cost estimate exceeds this USD amount"),
    budgetTokens: z.number().optional().describe("Abort if provider token usage exceeds this count"),
    maxErrors: z.number().optional().describe("Abort if failed step count exceeds this"),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("LLM effort level (Opus 4.7 Task Budgets)"),
  }),
  async execute(args) {
    if (!args.pipelinePath && !args.pipelineYaml) {
      return { success: false, error: "must provide either pipelinePath or pipelineYaml" };
    }
    if (args.pipelinePath && args.pipelineYaml) {
      return { success: false, error: "pipelinePath and pipelineYaml are mutually exclusive" };
    }

    let resolvedPath = args.pipelinePath;
    let tempDir: string | undefined;
    if (args.pipelineYaml) {
      // A private, uniquely named dir: a guessable tmp path can be pre-created or symlinked.
      tempDir = await mkdtemp(join(tmpdir(), "vibe-mcp-pipeline-"));
      resolvedPath = join(tempDir, "pipeline.yaml");
      await writeFile(resolvedPath, args.pipelineYaml, "utf-8");
    }

    try {
      // A workflow file (steps that name an operation) runs through workflow_run, not here.
      const workflow = existsSync(resolve(process.cwd(), resolvedPath!)) ? await loadWorkflow(resolvedPath!) : undefined;
      if (workflow && !workflow.ok) return { success: false, error: workflow.failure.error, failure: workflow.failure };
      if (workflow?.format === "workflow") {
        const failure = {
          ...usageError(
            "This is a workflow file (its steps name an operation); the run tool runs legacy action: pipelines.",
            "Use workflow_run to run it, workflow_estimate to price it first, or workflow_validate to check it.",
          ),
          data: { tool: "workflow_run" },
        };
        return { success: false, error: failure.error, failure };
      }
      const manifest = await loadPipeline(resolvedPath!);
      if (args.effort) manifest.effort = args.effort;

      const budget: Record<string, number> = {};
      if (typeof args.budgetUsd === "number") budget.costUsd = args.budgetUsd;
      if (typeof args.budgetTokens === "number") budget.tokens = args.budgetTokens;
      if (typeof args.maxErrors === "number") budget.maxToolErrors = args.maxErrors;

      const result = await executePipeline(manifest, {
        outputDir: args.outputDir,
        dryRun: args.dryRun,
        resume: args.resume,
        failFast: args.failFast,
        budget: Object.keys(budget).length > 0 ? budget : undefined,
      });

      const cost = pipelineCost(result);
      return {
        success: result.success,
        data: {
          name: result.name,
          costUsd: cost.costUsd,
          ...(cost.estimated ? { costEstimated: true } : {}),
          completedSteps: result.completedSteps,
          totalSteps: result.totalSteps,
          totalDuration: result.totalDuration,
          outputDir: result.outputDir,
          error: result.error,
          budget: result.budget,
          steps: result.steps.map((s) => ({
            id: s.id,
            action: s.action,
            success: s.success,
            output: s.output,
            duration: s.duration,
            costUsd: s.costUsd,
            error: s.error,
            ...(s.errorCode ? { errorCode: s.errorCode } : {}),
            ...(s.errorKind ? { errorKind: s.errorKind } : {}),
          })),
        },
        humanLines: [`Pipeline ${result.name}: ${result.completedSteps}/${result.totalSteps}`],
        error: result.error,
      };
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },
});

export const remixTools: readonly AnyTool[] = [
  pipelineHighlightsTool as unknown as AnyTool,
  pipelineAutoShortsTool as unknown as AnyTool,
  pipelineRunTool as unknown as AnyTool,
];

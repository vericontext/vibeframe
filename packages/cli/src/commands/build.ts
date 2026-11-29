import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { resolve, join } from "node:path";
import { readFileSync, existsSync } from "node:fs";

import {
  executeSceneBuild,
  type SceneBuildMode,
  type SceneBuildProgressEvent,
  type SceneBuildResult,
  type BuildMusicProvider,
  type BuildVideoProvider,
} from "./_shared/scene-build.js";
import {
  createBuildPlan,
  DETERMINISTIC_COMPOSERS,
  type AssetPlan,
  type BuildPlanResult,
  type BuildStage,
} from "./_shared/build-plan.js";
import { parseStoryboard } from "./_shared/storyboard-parse.js";
import { costCapRetries, resolveCostCap } from "./_shared/build-budget.js";
import { resolveVideoTier } from "./_shared/build-video-settings.js";
import { FORCE_HELP, parseForce, type BuildForce } from "./_shared/build-force.js";
import { BEAT_SELECTION_HELP } from "./_shared/beat-selection.js";
import {
  costCapError,
  exitWithError,
  generalError,
  isJsonMode,
  isQuietMode,
  outputSuccess,
  usageError,
} from "./output.js";
import { BUILD_VIDEO_PROVIDERS } from "./_shared/build-video-providers.js";
import { TTS_PROVIDER_NAMES } from "./_shared/tts-providers.js";

const VALID_MODES: SceneBuildMode[] = ["agent", "batch", "auto"];
const VALID_STAGES: BuildStage[] = ["assets", "transcript", "compose", "sync", "render", "all"];
const VALID_IMAGE_PROVIDERS = ["openai", "gemini", "grok"] as const;
const VALID_VIDEO_PROVIDERS: readonly BuildVideoProvider[] = BUILD_VIDEO_PROVIDERS;
const VALID_MUSIC_PROVIDERS: BuildMusicProvider[] = ["elevenlabs", "replicate"];

/** Whether any part of a build's cost is an estimate rather than a provider charge or metered usage. */
function buildCostEstimated(result: { costUsd?: number; stageReports?: Record<string, { costUsd: number; costEstimated?: boolean }> }): boolean {
  if (!result.stageReports) return (result.costUsd ?? 0) > 0;
  return Object.values(result.stageReports).some((stage) => stage.costUsd > 0 && stage.costEstimated !== false);
}

export const buildCommand = new Command("build")
  .description("Build a VibeFrame video project from STORYBOARD.md")
  .argument("[project-dir]", "Video project directory", ".")
  .option("--stage <stage>", `Build stage: ${VALID_STAGES.join("|")}`, "all")
  .option("--beat <ids>", BEAT_SELECTION_HELP)
  .option("--mode <mode>", "Retained for compatibility; scene HTML is always authored by your host agent unless --composer template is set", "auto")
  .option(
    "--composer <provider>",
    "Set to `template` for the deterministic AI-video composer (concat bg + lower-thirds, no model) or `footage` for the crossfade footage cut (clips + narration + music, no HTML render). Omit to let the host agent author each scene."
  )
  .option(
    "--max-cost <usd>",
    "USD cap: refuse when the estimate is over it, and stop submitting once the next paid call would cross it (default: build.maxCostUsd in vibe.config.json)"
  )
  .option("--skip-narration", "Don't dispatch TTS even when beats declare narration cues")
  .option("--skip-backdrop", "Don't dispatch image-gen even when beats declare backdrop cues")
  .option("--skip-video", "Don't dispatch video generation even when beats declare video cues")
  .option(
    "--skip-keyframe",
    "Don't generate keyframe stills (review keyframes first with --skip-video, then build)"
  )
  .option("--skip-music", "Don't dispatch music generation even when beats declare music cues")
  .option(
    "--skip-transcript",
    "Don't transcribe narration for word-sync (default: transcribe when narration + OpenAI key exist)"
  )
  .option("--skip-render", "Compose only - don't render to MP4")
  .option("--tts <provider>", `TTS provider: ${TTS_PROVIDER_NAMES.join("|")}`)
  .option("--voice <id>", "Voice id")
  .option("--image-provider <name>", `Image provider: ${VALID_IMAGE_PROVIDERS.join("|")}`)
  .option(
    "--image-model <model>",
    "Image model for keyframes/backdrops/character sheets (gemini: flash|lite|pro, openai: gpt-image-2.5-sunburst|gpt-image-2.5-flare|gpt-image-2). Provider default when omitted."
  )
  .option("--video-provider <name>", `Video provider: ${VALID_VIDEO_PROVIDERS.join("|")}`)
  .option("--tier <tier>", "Video tier from build.video in vibe.config.json: draft|final")
  .option("--video-model <model>", "Video model for every beat (catalog ID or alias, e.g. lite); a beat's videoModel cue wins")
  .option("--resolution <res>", "Video resolution for every beat (e.g. 480p, 720p); a beat's resolution cue wins")
  .option("--video-concurrency <n>", "Clips to run at once (default build.video.concurrency, else 4)")
  .option("--video-wait <minutes>", "Minutes to wait for each clip before reporting it pending (default 15; 0 submits and returns)")
  .option("--music-provider <name>", `Music provider: ${VALID_MUSIC_PROVIDERS.join("|")}`)
  .option("--quality <q>", "Image quality: standard|hd", "hd")
  .option("--image-size <s>", "Image size: 1024x1024|1536x1024|1024x1536", "1536x1024")
  .option("--force [assets]", FORCE_HELP)
  .option("--dry-run", "Preview parameters without dispatching")
  .addHelpText(
    "after",
    `
Examples:
  $ vibe init my-video --profile agent
  $ vibe build my-video --mode agent --tts kokoro
  $ vibe build my-video --skip-render

Advanced equivalent: \`vibe scene build\`.`
  )
  .action(async (projectDirArg: string, options) => {
    const startedAt = Date.now();
    const projectDir = resolve(projectDirArg);
    const mode = String(options.mode ?? "auto") as SceneBuildMode;
    if (!VALID_MODES.includes(mode)) {
      exitWithError(
        usageError(`Invalid --mode: ${mode}`, `Must be one of: ${VALID_MODES.join(", ")}`)
      );
    }
    const stage = String(options.stage ?? "all") as BuildStage;
    if (!VALID_STAGES.includes(stage)) {
      exitWithError(
        usageError(`Invalid --stage: ${stage}`, `Must be one of: ${VALID_STAGES.join(", ")}`)
      );
    }
    const maxCostUsd =
      options.maxCost !== undefined ? Number.parseFloat(String(options.maxCost)) : undefined;
    if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
      exitWithError(
        usageError(
          `Invalid --max-cost: ${String(options.maxCost)}`,
          "Must be a non-negative USD amount."
        )
      );
    }
    const videoConcurrency =
      options.videoConcurrency === undefined ? undefined : Number(options.videoConcurrency);
    if (videoConcurrency !== undefined && (!Number.isInteger(videoConcurrency) || videoConcurrency < 1)) {
      exitWithError(
        usageError(`Invalid --video-concurrency: ${String(options.videoConcurrency)}`, "Use a whole number of 1 or more.")
      );
    }
    const videoWaitMinutes = options.videoWait === undefined ? undefined : Number(options.videoWait);
    if (videoWaitMinutes !== undefined && (!Number.isFinite(videoWaitMinutes) || videoWaitMinutes < 0)) {
      exitWithError(usageError(`Invalid --video-wait: ${String(options.videoWait)}`, "Use a number of minutes, 0 or more."));
    }
    let force: BuildForce = false;
    try {
      force = parseForce(options.force);
    } catch (error) {
      exitWithError(usageError(`Invalid --force: ${String(options.force)}`, (error as Error).message));
    }
    const composer = options.composer === undefined ? undefined : String(options.composer).toLowerCase();
    if (composer !== undefined && !DETERMINISTIC_COMPOSERS.includes(composer as "template")) {
      exitWithError(
        usageError(
          `Invalid --composer: ${String(options.composer)}`,
          `Must be one of: ${DETERMINISTIC_COMPOSERS.join(", ")}. Omit it to let your host agent author each scene.`
        )
      );
    }
    const videoProvider = parseOptionalProvider(
      options.videoProvider,
      VALID_VIDEO_PROVIDERS,
      "video"
    ) as BuildVideoProvider | undefined;
    const musicProvider = parseOptionalProvider(
      options.musicProvider,
      VALID_MUSIC_PROVIDERS,
      "music"
    ) as BuildMusicProvider | undefined;
    const imageProvider = parseOptionalProvider(
      options.imageProvider,
      VALID_IMAGE_PROVIDERS,
      "image"
    );

    const params = {
      projectDir,
      stage,
      beatId: options.beat,
      mode,
      composer: composer as "template" | "footage" | undefined,
      maxCostUsd,
      skipNarration: options.skipNarration ?? false,
      skipBackdrop: options.skipBackdrop ?? false,
      skipVideo: options.skipVideo ?? false,
      skipKeyframe: options.skipKeyframe ?? false,
      skipMusic: options.skipMusic ?? false,
      skipTranscript: options.skipTranscript ?? false,
      skipRender: options.skipRender ?? false,
      ttsProvider: options.tts,
      voice: options.voice,
      imageProvider,
      videoProvider,
      videoTier: options.tier,
      videoModel: options.videoModel,
      videoResolution: options.resolution,
      musicProvider,
      imageQuality: options.quality,
      imageModel: options.imageModel,
      imageSize: options.imageSize,
      force,
    };

    if (options.dryRun) {
      const plan = await createBuildPlan({
        projectDir,
        stage,
        beat: options.beat,
        mode,
        skipNarration: options.skipNarration,
        skipBackdrop: options.skipBackdrop,
        skipVideo: options.skipVideo,
        skipKeyframe: options.skipKeyframe,
        skipMusic: options.skipMusic,
        skipTranscript: options.skipTranscript,
        ttsProvider: options.tts,
        voice: options.voice,
        imageProvider,
        imageQuality: options.quality,
        imageModel: options.imageModel,
        imageSize: options.imageSize,
        videoProvider,
      videoTier: options.tier,
      videoModel: options.videoModel,
      videoResolution: options.resolution,
        musicProvider,
        composer: composer as "template" | "footage" | undefined,
        force,
      });
      if (!plan.validation.ok) {
        const data = {
          params,
          plan,
          ...buildPlanValidationFailureData(plan),
        };
        if (isJsonMode() || isQuietMode()) {
          outputSuccess({
            command: "build",
            startedAt,
            dryRun: true,
            warnings: plan.warnings,
            data,
          });
          process.exitCode = 1;
          return;
        }
        printBuildDryRun(projectDirArg, params, plan);
        process.exitCode = 1;
        return;
      }
      const costCap = resolveCostCap(maxCostUsd, plan.config.config.build.maxCostUsd);
      if (costCap && plan.estimatedCostUsd > costCap.usd) {
        // A refused build is a failure, not a success carrying a warning, so
        // it takes the same structured-error path as every other refusal:
        // `success:false` on stderr, exit 1. The priced plan rides along in
        // `data` so the caller still gets the estimate it was refused on.
        exitWithError(
          costCapError({
            estimatedCostUsd: plan.estimatedCostUsd,
            maxCostUsd: costCap.usd,
            capSource: costCap.source,
            retryWith: unique([
              ...plan.retryWith,
              ...costCapRetries({
                command: "build",
                projectDir: projectDirArg,
                stage,
                selection: {
                  beat: options.beat,
                  tier: options.tier,
                  videoModel: options.videoModel,
                  resolution: options.resolution,
                  videoProvider,
                  composer,
                },
                estimateUsd: plan.estimatedCostUsd,
                makesBackdrops: plan.beats.some((beat) => beat.assets.backdrop?.willGenerate === true),
              }),
            ]),
            data: { params, plan, costCapUsd: costCap.usd },
          })
        );
      }
      if (!isJsonMode() && !isQuietMode()) {
        printBuildDryRun(projectDirArg, params, plan);
        return;
      }
      outputSuccess({
        command: "build",
        startedAt,
        dryRun: true,
        data: { params, plan },
      });
      return;
    }

    const spinner = isJsonMode() || isQuietMode() ? null : ora("Building video project...").start();
    const result = await executeSceneBuild({
      projectDir,
      mode,
      stage,
      beatId: options.beat,
      composer: composer as "template" | "footage" | undefined,
      maxCostUsd,
      skipNarration: options.skipNarration,
      skipBackdrop: options.skipBackdrop,
      skipVideo: options.skipVideo,
      skipKeyframe: options.skipKeyframe,
      skipMusic: options.skipMusic,
      skipTranscript: options.skipTranscript,
      skipRender: options.skipRender,
      ttsProvider: options.tts,
      voice: options.voice,
      imageProvider,
      videoProvider,
      videoTier: options.tier,
      videoModel: options.videoModel,
      videoResolution: options.resolution,
      videoConcurrency,
      videoWaitMs: videoWaitMinutes === undefined ? undefined : videoWaitMinutes * 60_000,
      musicProvider,
      imageQuality: options.quality,
      imageModel: options.imageModel,
      imageSize: options.imageSize,
      force,
      onProgress: (e: SceneBuildProgressEvent) => {
        if (!spinner) return;
        if (e.type === "phase-start") spinner.text = `Phase: ${e.phase}...`;
        else if (e.type === "transcript-generated")
          spinner.text = `Transcribed narration: ${e.beatId} (${e.wordCount} words)`;
        else if (e.type === "render-done") spinner.text = `Rendered: ${e.outputPath}`;
      },
    });

    if (!result.success) {
      spinner?.fail(`Build failed: ${result.error}`);
      if (isJsonMode()) {
        outputSuccess({ command: "build", startedAt, costUsd: result.costUsd ?? 0, costEstimated: buildCostEstimated(result), data: buildFailureData(result) });
        process.exitCode = 1;
        return;
      }
      exitWithError({
        ...generalError(result.error ?? "Build failed", result.suggestion),
        code: result.code ?? "ERROR",
        message: result.message,
        retryWith: result.retryWith,
        recoverable: result.recoverable,
        retryable: result.recoverable ?? false,
      });
    }

    if (isJsonMode() || isQuietMode()) {
      // The envelope repeats the build report's cost: the assets stage sums its takes (provider charges where reported).
      outputSuccess({ command: "build", startedAt, costUsd: result.costUsd ?? 0, costEstimated: buildCostEstimated(result), data: { ...result } });
      return;
    }

    if (result.phase === "needs-author") {
      printNeedsAuthor(result);
      return;
    }

    printBuildResult(spinner, result, projectDirArg);
  });

type BuildDryRunParams = {
  projectDir: string;
  stage: BuildStage;
  beatId: unknown;
  mode: SceneBuildMode;
  composer: unknown;
  maxCostUsd: unknown;
  skipNarration: boolean;
  skipBackdrop: boolean;
  skipVideo: boolean;
  skipKeyframe: boolean;
  skipMusic: boolean;
  skipTranscript: boolean;
  skipRender: boolean;
  ttsProvider: unknown;
  voice: unknown;
  imageProvider: unknown;
  videoProvider: unknown;
  musicProvider: unknown;
  imageQuality: unknown;
  imageSize: unknown;
  videoTier?: unknown;
  videoModel?: unknown;
  videoResolution?: unknown;
  force: BuildForce;
};

function printBuildDryRun(
  projectDirArg: string,
  params: BuildDryRunParams,
  plan?: Awaited<ReturnType<typeof createBuildPlan>>
): void {
  console.log();
  console.log(chalk.bold.cyan("VibeFrame Build - dry run"));
  console.log(chalk.dim("-".repeat(60)));
  console.log(`  Project:       ${chalk.bold(projectDirArg)}`);
  console.log(`  Stage:         ${chalk.bold(params.stage)}`);
  if (params.beatId) console.log(`  Beat:          ${chalk.bold(String(params.beatId))}`);
  console.log(`  Mode:          ${chalk.bold(params.mode)}`);
  if (params.maxCostUsd !== undefined)
    console.log(`  Max cost:      ${chalk.bold(`$${String(params.maxCostUsd)}`)}`);
  console.log(`  Composer:      ${chalk.bold(String(params.composer ?? "auto"))}`);
  // With a plan, name what it will actually make with each provider; without one, what was asked.
  const makes = (kinds: Array<"narration" | "backdrop" | "keyframe" | "video" | "music">) =>
    plan?.beats.filter((beat) => kinds.some((kind) => beat.assets[kind]?.willGenerate)).length;
  const resolved = (kind: string) => plan?.providerResolution.find((r) => r.kind === kind)?.resolved;
  const line = (label: string, asked: string, kinds: Parameters<typeof makes>[0], skipped: boolean, detail = "") => {
    const count = makes(kinds);
    const value =
      skipped ? chalk.dim("skipped")
      : count === 0 ? chalk.dim("nothing to make")
      : `${chalk.bold(asked)}${detail ? ` ${chalk.dim(detail)}` : ""}${count !== undefined ? chalk.dim(` (${count} beat${count === 1 ? "" : "s"})`) : ""}`;
    console.log(`  ${`${label}:`.padEnd(15)}${value}`);
  };
  line("TTS", String(resolved("narration") ?? params.ttsProvider ?? "auto"), ["narration"], params.skipNarration);
  line(
    "Image",
    String(resolved("backdrop") ?? params.imageProvider ?? "openai"),
    ["backdrop", "keyframe"],
    params.skipBackdrop && params.skipKeyframe,
    `${params.imageQuality ?? plan?.config.config.build.imageQuality ?? "hd"} ${params.imageSize ?? plan?.config.config.build.imageSize ?? ""}`.trim()
  );
  const tier = plan ? resolveVideoTier(params.videoTier as string | undefined, plan.config.config.build.video) : undefined;
  const tierDetail = tier?.tier
    ? [[tier.settings?.model, tier.settings?.resolution].filter(Boolean).join(" "), `${tier.tier} tier`].filter(Boolean).join(", ")
    : [params.videoModel, params.videoResolution].filter(Boolean).join(" ");
  line("Video", String(resolved("video") ?? params.videoProvider ?? "auto"), ["video"], params.skipVideo, tierDetail);
  line("Music", String(resolved("music") ?? params.musicProvider ?? "auto"), ["music"], params.skipMusic);
  console.log(`  Render:        ${chalk.bold(params.skipRender ? "skip" : "yes")}`);
  console.log(`  Regenerate:    ${chalk.bold(params.force ? "yes" : "cache when possible")}`);

  // Pre-render cost rollup. Counts beats from STORYBOARD.md and applies
  // per-primitive midpoints. Conservative — overestimates so a $5 budget doesn't blow past $5.
  const estimate = estimateBuildCost(params);
  if (plan) {
    console.log();
    console.log(chalk.bold.cyan("Estimated cost"));
    console.log(chalk.dim("-".repeat(60)));
    console.log(
      `  Status:        ${plan.status === "invalid" ? chalk.red(plan.status) : chalk.green(plan.status)}`
    );
    console.log(`  Beats:         ${chalk.bold(plan.beats.length)}`);
    console.log(
      `  Missing:       ${chalk.bold(plan.missing.length > 0 ? plan.missing.join(", ") : "none")}`
    );
    console.log(
      `  Providers:     ${chalk.bold(plan.providers.length > 0 ? plan.providers.join(", ") : "none")}`
    );
    console.log(
      `  ${chalk.bold("Total:")}         ${chalk.bold(`$${plan.estimatedCostUsd.toFixed(2)}`)}`
    );
    if (plan.warnings.length > 0) {
      console.log();
      for (const warning of plan.warnings) console.log(chalk.yellow(`  Warning: ${warning}`));
    }
    if (plan.validation.issues.length > 0) {
      console.log();
      for (const issue of plan.validation.issues) {
        const color = issue.severity === "error" ? chalk.red : chalk.yellow;
        console.log(color(`  [${issue.code}] ${issue.message}`));
      }
    }
    printBuildAssetPlan(plan);
    if (plan.nextCommands.length > 0) {
      console.log();
      console.log(chalk.bold.cyan("Next"));
      console.log(chalk.dim("-".repeat(60)));
      for (const command of plan.nextCommands) console.log(`  ${command}`);
    }
  } else if (estimate) {
    console.log();
    console.log(chalk.bold.cyan("Estimated cost (tier-derived, conservative)"));
    console.log(chalk.dim("-".repeat(60)));
    console.log(`  Beats:         ${chalk.bold(estimate.beats)}`);
    if (!params.skipNarration) {
      console.log(
        `  Narration:     ${chalk.cyan(`$${estimate.narrationUsd.toFixed(2)}`)} ${chalk.dim(`(${estimate.beats} × low)`)}`
      );
    }
    if (!params.skipBackdrop) {
      console.log(
        `  Backdrops:     ${chalk.yellow(`$${estimate.backdropUsd.toFixed(2)}`)} ${chalk.dim(`(${estimate.beats} × high)`)}`
      );
    }
    if (params.mode !== "agent") {
      console.log(
        `  Compose (LLM): ${chalk.cyan(`$${estimate.composeUsd.toFixed(2)}`)} ${chalk.dim(`(${estimate.beats} × ~$0.06 batch mode)`)}`
      );
    } else {
      console.log(
        `  Compose:       ${chalk.dim(`$0.00 (agent mode — host LLM does composition)`)}`
      );
    }
    console.log(
      `  ${chalk.bold("Total:")}         ${chalk.bold(`$${estimate.totalUsd.toFixed(2)}`)}`
    );
  }

  console.log();
  console.log(chalk.dim("No assets, provider calls, or video files were created."));
}

function printBuildAssetPlan(plan: BuildPlanResult): void {
  if (plan.beats.length === 0) return;
  console.log();
  console.log(chalk.bold.cyan("Asset plan"));
  console.log(chalk.dim("-".repeat(60)));
  for (const beat of plan.beats) {
    const parts = [
      `narration: ${formatAssetPlanStatus(beat.assets.narration)}`,
      `backdrop: ${formatAssetPlanStatus(beat.assets.backdrop)}`,
      `video: ${formatAssetPlanStatus(beat.assets.video)}`,
      `music: ${formatAssetPlanStatus(beat.assets.music)}`,
    ];
    console.log(`  ${chalk.bold(beat.id.padEnd(12))} ${parts.join("   ")}`);
  }
}

function formatAssetPlanStatus(asset: AssetPlan | null): string {
  if (!asset) return chalk.dim("no cue");
  if (asset.reason === "referenced-asset") {
    return chalk.cyan(`reference ${asset.sourcePath ?? asset.path}`);
  }
  if (asset.reason === "invalid-reference") {
    return chalk.red(`invalid ref ${asset.sourcePath ?? asset.path}`);
  }
  if (asset.willGenerate) return chalk.yellow(`generate ${asset.provider}`);
  if (asset.willCopyFromCache) return chalk.cyan(`cache ${asset.cachePath ?? asset.path}`);
  if (asset.exists) return chalk.dim(`exists ${asset.path}`);
  if (asset.reason === "stage-skipped") return chalk.dim("skipped");
  return chalk.yellow("missing");
}

function buildFailureData(result: SceneBuildResult): Record<string, unknown> {
  const message = result.error ?? "Build failed";
  const retryWith = result.retryWith ?? [];
  return {
    ...result,
    code: result.code ?? (result.phase === "needs-author" ? "NEEDS_AUTHOR" : "BUILD_FAILED"),
    message,
    suggestion:
      result.suggestion ??
      (retryWith.length > 0 ? "Run one of retryWith to continue or repair the build." : undefined),
    retryWith,
    recoverable: result.recoverable ?? retryWith.length > 0,
  };
}

function buildPlanValidationFailureData(plan: BuildPlanResult): Record<string, unknown> {
  return {
    code: "STORYBOARD_VALIDATION_FAILED",
    message: `${plan.summary.validationErrors} storyboard validation error(s).`,
    suggestion:
      "Run storyboard validate, then fix STORYBOARD.md or use storyboard revise --dry-run.",
    retryWith: plan.retryWith,
    recoverable: true,
    validation: plan.validation,
    summary: plan.summary,
    nextCommands: plan.nextCommands,
  };
}

/**
 * Sum a conservative USD estimate for a build run. Returns `null` when
 * the storyboard isn't readable yet (e.g. fresh `vibe init` run); the
 * dry-run page just omits the section in that case.
 */
function estimateBuildCost(params: BuildDryRunParams): {
  beats: number;
  narrationUsd: number;
  backdropUsd: number;
  videoUsd: number;
  musicUsd: number;
  composeUsd: number;
  totalUsd: number;
} | null {
  const storyboardPath = join(params.projectDir, "STORYBOARD.md");
  if (!existsSync(storyboardPath)) return null;
  let beats = 0;
  try {
    const md = readFileSync(storyboardPath, "utf-8");
    beats = parseStoryboard(md).beats.length;
  } catch {
    return null;
  }
  if (beats === 0) return null;

  // Per-beat costs from the same TIER_USD_ESTIMATE we use for the
  // agent budget. Compose batch mode is cheaper than the tier table
  // suggests (~$0.058/beat measured) — use the empirical midpoint
  // rather than the high-tier ceiling.
  const TTS_PER_BEAT = 0.05;
  const IMAGE_PER_BEAT = 3;
  const VIDEO_PER_BEAT = 5;
  const MUSIC_PER_BEAT = 0.5;
  const COMPOSE_PER_BEAT_BATCH = 0.06;

  const narrationUsd = params.skipNarration ? 0 : beats * TTS_PER_BEAT;
  const backdropUsd = params.skipBackdrop ? 0 : beats * IMAGE_PER_BEAT;
  const videoUsd = params.skipVideo ? 0 : beats * VIDEO_PER_BEAT;
  const musicUsd = params.skipMusic ? 0 : beats * MUSIC_PER_BEAT;
  const composeUsd = params.mode === "agent" ? 0 : beats * COMPOSE_PER_BEAT_BATCH;
  return {
    beats,
    narrationUsd,
    backdropUsd,
    videoUsd,
    musicUsd,
    composeUsd,
    totalUsd: narrationUsd + backdropUsd + videoUsd + musicUsd + composeUsd,
  };
}

function printNeedsAuthor(result: SceneBuildResult): void {
  console.log(chalk.cyan("Agent authoring required"));
  console.log();
  console.log(chalk.bold.cyan("Missing compositions"));
  console.log(chalk.dim("-".repeat(60)));
  const missing = result.composePrompts?.beats.filter((beat) => !beat.exists) ?? [];
  if (missing.length === 0) {
    console.log(chalk.dim("  No missing files were reported. Re-run `vibe build` to continue."));
  } else {
    for (const beat of missing) {
      const dur = beat.duration !== undefined ? chalk.dim(` ${beat.duration}s`) : "";
      console.log(`  ${chalk.bold(beat.id)}${dur} -> ${beat.outputPath}`);
    }
  }
  console.log();
  console.log(chalk.bold.cyan("Next"));
  console.log(chalk.dim("-".repeat(60)));
  console.log("  Ask your coding agent to author the missing HTML files.");
  console.log("  Then run: vibe build");
  console.log(
    chalk.dim(
      "  Use `vibe build --composer template` for the deterministic no-model composer instead."
    )
  );
}

function printBuildResult(
  spinner: ReturnType<typeof ora> | null,
  result: SceneBuildResult,
  projectDirArg: string
): void {
  spinner?.succeed(
    chalk.green(
      result.phase === "pending-jobs"
        ? "Build paused for async jobs"
        : result.outputPath
          ? `Build complete: ${result.outputPath}`
          : "Build complete"
    )
  );
  console.log();
  console.log(chalk.bold.cyan("Beats"));
  console.log(chalk.dim("-".repeat(60)));
  for (const beat of result.beats) {
    const narration = formatPrimitiveStatus(beat.narrationStatus, beat.narrationPath);
    const backdrop = formatPrimitiveStatus(beat.backdropStatus, beat.backdropPath);
    const video = formatPrimitiveStatus(beat.videoStatus, beat.videoPath);
    const music = formatPrimitiveStatus(beat.musicStatus, beat.musicPath);
    console.log(
      `  ${chalk.bold(beat.beatId.padEnd(12))} narration: ${narration}   backdrop: ${backdrop}   video: ${video}   music: ${music}`
    );
    if (beat.narrationError) console.log(chalk.red(`    ! narration: ${beat.narrationError}`));
    if (beat.backdropError) console.log(chalk.red(`    ! backdrop: ${beat.backdropError}`));
    if (beat.videoError) console.log(chalk.red(`    ! video: ${beat.videoError}`));
    if (beat.musicError) console.log(chalk.red(`    ! music: ${beat.musicError}`));
    for (const issue of beat.videoCheck?.issues ?? []) {
      const paint = issue.severity === "error" ? chalk.red : chalk.yellow;
      console.log(paint(`    ! clip: ${issue.message}`));
    }
    if (beat.videoJobId)
      console.log(chalk.dim(`    video job: vibe status job ${beat.videoJobId} --json`));
    if (beat.musicJobId)
      console.log(chalk.dim(`    music job: vibe status job ${beat.musicJobId} --json`));
  }
  console.log();
  console.log(chalk.bold.cyan("Next"));
  console.log(chalk.dim("-".repeat(60)));
  for (const action of result.nextActions ?? []) {
    const how = action.command ?? action.agentPrompt ?? "";
    const ask = action.requiresConfirmation ? chalk.dim(" (paid; confirm first)") : "";
    console.log(`  ${action.label}${ask}: ${how}`);
  }
  if (result.outputPath) {
    console.log(`  Watch: ${result.outputPath}`);
  } else if (result.phase === "pending-jobs") {
    console.log(`  Poll: vibe status project ${projectDirArg} --refresh --json`);
    console.log(`  Resume: vibe build ${projectDirArg} --stage assets --json`);
  } else {
    console.log(`  Render: vibe render ${projectDirArg}`);
  }
  console.log(chalk.dim(`  Total: ${(result.totalLatencyMs / 1000).toFixed(1)}s`));
}

function formatPrimitiveStatus(status: string, path?: string): string {
  switch (status) {
    case "generated":
      return chalk.green(path ?? "generated");
    case "cached":
      return chalk.dim(path ?? "cached");
    case "referenced":
      return chalk.cyan(path ?? "referenced");
    case "pending":
      return chalk.yellow(path ? `pending -> ${path}` : "pending");
    case "skipped":
      return chalk.dim("skipped");
    case "missing":
      return chalk.yellow("missing cue");
    case "failed":
      return chalk.red("failed");
    default:
      return status;
  }
}

function parseOptionalProvider<T extends string>(
  value: unknown,
  valid: readonly T[],
  label: string
): T | undefined {
  if (value === undefined) return undefined;
  const provider = String(value).toLowerCase();
  if (valid.includes(provider as T)) return provider as T;
  exitWithError(
    usageError(
      `Invalid --${label}-provider: ${String(value)}`,
      `Must be one of: ${valid.join(", ")}`
    )
  );
}

function unique(items: string[]): string[] {
  return [...new Set(items.filter((item) => item.length > 0))];
}

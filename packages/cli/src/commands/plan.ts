import { Command } from "commander";
import chalk from "chalk";
import { resolve } from "node:path";

import {
  createBuildPlan,
  DETERMINISTIC_COMPOSERS,
  type BuildPlanResult,
  type BuildStage,
} from "./_shared/build-plan.js";
import { costCapError, exitWithError, isJsonMode, outputSuccess, usageError } from "./output.js";
import { costCapRetries, resolveCostCap } from "./_shared/build-budget.js";
import { BEAT_SELECTION_HELP } from "./_shared/beat-selection.js";
import { FORCE_HELP, parseForce } from "./_shared/build-force.js";
import { BUILD_VIDEO_PROVIDERS } from "./_shared/build-video-providers.js";
import { TTS_PROVIDER_NAMES } from "./_shared/tts-providers.js";

const VALID_STAGES: BuildStage[] = ["assets", "transcript", "compose", "sync", "render", "all"];
const VALID_MODES = ["agent", "batch", "auto"] as const;
const VALID_TTS_PROVIDERS = TTS_PROVIDER_NAMES;
const VALID_IMAGE_PROVIDERS = ["openai", "gemini", "grok"] as const;
const VALID_VIDEO_PROVIDERS = BUILD_VIDEO_PROVIDERS;
const VALID_MUSIC_PROVIDERS = ["elevenlabs", "replicate"] as const;
const VALID_IMAGE_QUALITIES = ["standard", "hd"] as const;

export const planCommand = new Command("plan")
  .description("Read STORYBOARD.md and show build plan, costs, missing cues, and provider needs")
  .argument("[project-dir]", "Video project directory", ".")
  .option("--stage <stage>", `Stage to plan: ${VALID_STAGES.join("|")}`, "all")
  .option("--beat <ids>", BEAT_SELECTION_HELP)
  .option("--mode <mode>", "Build mode: agent|batch|auto", "auto")
  .option("--skip-narration", "Don't include narration generation in the plan")
  .option("--skip-backdrop", "Don't include backdrop image generation in the plan")
  .option("--skip-video", "Don't include video generation in the plan")
  .option("--skip-music", "Don't include music generation in the plan")
  .option("--tts <provider>", `TTS provider: ${VALID_TTS_PROVIDERS.join("|")}`)
  .option("--voice <id>", "Voice id")
  .option("--image-provider <name>", `Image provider: ${VALID_IMAGE_PROVIDERS.join("|")}`)
  .option("--video-provider <name>", `Video provider: ${VALID_VIDEO_PROVIDERS.join("|")}`)
  .option("--tier <tier>", "Video tier from build.video in vibe.config.json: draft|final")
  .option("--video-model <model>", "Video model for every beat (catalog ID or alias, e.g. lite); a beat's videoModel cue wins")
  .option("--resolution <res>", "Video resolution for every beat (e.g. 480p, 720p); a beat's resolution cue wins")
  .option("--music-provider <name>", `Music provider: ${VALID_MUSIC_PROVIDERS.join("|")}`)
  .option("--quality <q>", "Image quality: standard|hd")
  .option("--image-size <s>", "Image size: 1024x1024|1536x1024|1024x1536")
  .option(
    "--composer <name>",
    `Deterministic composer the build will run: ${DETERMINISTIC_COMPOSERS.join("|")}. Omit it when your host agent authors each scene.`
  )
  .option("--force [assets]", FORCE_HELP)
  .option("--max-cost <usd>", "Fail if estimated cost exceeds this USD cap")
  .action(async (projectDirArg: string, options) => {
    const startedAt = Date.now();
    const stage = String(options.stage ?? "all") as BuildStage;
    if (!VALID_STAGES.includes(stage)) {
      exitWithError(
        usageError(`Invalid --stage: ${stage}`, `Must be one of: ${VALID_STAGES.join(", ")}`)
      );
    }
    const mode = String(options.mode ?? "auto");
    if (!VALID_MODES.includes(mode as (typeof VALID_MODES)[number])) {
      exitWithError(usageError(`Invalid --mode: ${mode}`, "Must be one of: agent, batch, auto"));
    }
    const ttsProvider = parseOptionalProvider(options.tts, VALID_TTS_PROVIDERS, "tts");
    const videoProvider = parseOptionalProvider(
      options.videoProvider,
      VALID_VIDEO_PROVIDERS,
      "video"
    );
    const musicProvider = parseOptionalProvider(
      options.musicProvider,
      VALID_MUSIC_PROVIDERS,
      "music"
    );
    const imageProvider = parseOptionalProvider(
      options.imageProvider,
      VALID_IMAGE_PROVIDERS,
      "image"
    );
    const composer = parseOptionalProvider(options.composer, DETERMINISTIC_COMPOSERS, "composer");
    const imageQuality = parseOptionalProvider(options.quality, VALID_IMAGE_QUALITIES, "quality");
    const maxCost =
      options.maxCost !== undefined ? Number.parseFloat(String(options.maxCost)) : undefined;
    if (maxCost !== undefined && (!Number.isFinite(maxCost) || maxCost < 0)) {
      exitWithError(
        usageError(
          `Invalid --max-cost: ${String(options.maxCost)}`,
          "Must be a non-negative USD amount."
        )
      );
    }

    const projectDir = resolve(projectDirArg);
    const plan = await createBuildPlan({
      projectDir,
      stage,
      beat: options.beat,
      mode: mode as "agent" | "batch" | "auto",
      skipNarration: options.skipNarration,
      skipBackdrop: options.skipBackdrop,
      skipVideo: options.skipVideo,
      skipMusic: options.skipMusic,
      ttsProvider,
      voice: options.voice,
      imageProvider,
      imageQuality,
      imageSize: options.imageSize,
      videoProvider,
      videoTier: options.tier,
      videoModel: options.videoModel,
      videoResolution: options.resolution,
      musicProvider,
      composer,
      force: (() => {
        try {
          return parseForce(options.force);
        } catch (error) {
          return exitWithError(usageError(`Invalid --force: ${String(options.force)}`, (error as Error).message));
        }
      })(),
    });

    if (!plan.validation.ok) {
      const data = validationFailureData(plan);
      if (isJsonMode()) {
        outputSuccess({
          command: "plan",
          startedAt,
          data,
          warnings: plan.warnings,
        });
        process.exitCode = 1;
        return;
      }
      printPlan(projectDirArg, stage, plan);
      process.exitCode = 1;
      return;
    }

    const costCap = resolveCostCap(maxCost, plan.config.config.build.maxCostUsd);
    if (costCap && plan.estimatedCostUsd > costCap.usd) {
      // One refusal contract regardless of output mode. This used to emit a
      // success envelope with exit 1 under --json but a USAGE_ERROR with exit
      // 2 without it, so the same condition reported two different codes and
      // two different exit codes depending on a formatting flag.
      exitWithError(
        costCapError({
          estimatedCostUsd: plan.estimatedCostUsd,
          maxCostUsd: costCap.usd,
          capSource: costCap.source,
          retryWith: [
            ...plan.retryWith,
            ...costCapRetries({
              command: "plan",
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
          ].filter((value, index, all) => value.length > 0 && all.indexOf(value) === index),
          data: { ...plan, costCapUsd: costCap.usd },
        })
      );
    }

    if (isJsonMode()) {
      outputSuccess({
        command: "plan",
        startedAt,
        data: { ...plan },
        costUsd: 0,
        warnings: plan.warnings,
      });
      return;
    }

    printPlan(projectDirArg, stage, plan);
  });

function validationFailureData(plan: BuildPlanResult): Record<string, unknown> {
  return {
    ...plan,
    code: "STORYBOARD_VALIDATION_FAILED",
    message: `${plan.summary.validationErrors} storyboard validation error(s).`,
    suggestion:
      "Run storyboard validate, then fix STORYBOARD.md or use storyboard revise --dry-run.",
    recoverable: true,
    retryWith: plan.retryWith,
  };
}

function printPlan(projectDirArg: string, stage: BuildStage, plan: BuildPlanResult): void {
  console.log();
  console.log(chalk.bold.cyan("VibeFrame Plan"));
  console.log(chalk.dim("-".repeat(60)));
  console.log(`  Project:       ${projectDirArg}`);
  console.log(`  Stage:         ${stage}`);
  console.log(
    `  Status:        ${plan.status === "invalid" ? chalk.red(plan.status) : chalk.green(plan.status)}`
  );
  console.log(`  Mode:          ${plan.mode}`);
  console.log(`  Beats:         ${plan.beats.length}${plan.beat ? ` (${plan.beat})` : ""}`);
  console.log(`  Missing:       ${plan.missing.length > 0 ? plan.missing.join(", ") : "none"}`);
  console.log(`  Providers:     ${plan.providers.length > 0 ? plan.providers.join(", ") : "none"}`);
  console.log(`  Est. cost:     $${plan.estimatedCostUsd.toFixed(2)}`);
  if (plan.providerResolution.length > 0) {
    const missingKeys = plan.providerResolution
      .filter((resolution) => resolution.requiresKey && !resolution.configured)
      .map((resolution) => `${resolution.kind}:${resolution.resolved}`);
    console.log(
      `  Provider keys: ${missingKeys.length > 0 ? chalk.yellow(`missing ${missingKeys.join(", ")}`) : "ready"}`
    );
  }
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
  if (plan.nextCommands.length > 0) {
    console.log();
    console.log(chalk.bold.cyan("Next"));
    console.log(chalk.dim("-".repeat(60)));
    for (const command of plan.nextCommands) console.log(`  ${command}`);
  }
}

function parseOptionalProvider<T extends string>(
  value: unknown,
  valid: readonly T[],
  flag: string
): T | undefined {
  if (value === undefined) return undefined;
  const provider = String(value).toLowerCase();
  if (valid.includes(provider as T)) return provider as T;
  exitWithError(
    usageError(`Invalid --${flag}: ${String(value)}`, `Must be one of: ${valid.join(", ")}`)
  );
}

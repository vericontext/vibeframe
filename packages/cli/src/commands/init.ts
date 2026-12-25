/**
 * @module commands/init
 *
 * `vibe init [project-dir]` — v0.61 C2 project-scope scaffolder.
 *
 * Pairs with v0.61 C1 `vibe setup` (user scope). Where setup writes
 * machine-wide config (`~/.vibeframe/config.yaml`), init writes
 * project-local files: `AGENTS.md` (cross-tool), `CLAUDE.md` (Claude
 * Code, imports `@AGENTS.md`), `.env.example`, `.gitignore` additions,
 * and `vibe.config.json` (the canonical project contract).
 *
 * Scaffolding decision tree:
 *   - Always: `.gitignore` additions, `.env.example`
 *   - If Claude Code detected (or `--agent claude|all`): `CLAUDE.md`
 *   - If any non-Claude host detected (or `--agent codex|cursor|all`): `AGENTS.md`
 *   - If neither detected: write `AGENTS.md` anyway (safe default; works
 *     for future-installed agents)
 *
 * **Idempotent by default**: existing files are skipped (the user's
 * customisations are sacred). `--force` overwrites them. `--dry-run`
 * prints the file list without writing.
 */

import { Command } from "commander";
import chalk from "chalk";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";

import { detectedAgentHosts, type AgentHostId } from "../utils/agent-host-detect.js";
import {
  describeSceneScaffold,
  isSceneScaffoldProfile,
  isSceneKind,
  scaffoldSceneProject,
  VALID_SCENE_KINDS,
  type SceneAspect,
} from "./_shared/scene-project.js";
import { getVisualStyle, visualStyleNames } from "./_shared/visual-styles.js";
import { draftStoryboardFromBrief } from "./_shared/storyboard-draft.js";
import { executeStoryboardRevision } from "./_shared/storyboard-revise.js";
import { resolveComposer } from "./_shared/composer-resolve.js";
import { rewriteBundleFromMarkdown } from "./_shared/storyboard-source.js";
import { projectConfigJson, VIBE_CONFIG_FILENAME } from "./_shared/project-config.js";
import {
  HYPERFRAMES_SKILL_INSTALL_COMMAND,
  hyperframesSkillAvailable,
  resolveSkillReference,
} from "./_shared/install-skill.js";
import { hostDefinitions, planHostSetup, type HostSetupId } from "./_shared/host-integration.js";
import {
  AGENTS_MD,
  CLAUDE_MD,
  GEMINI_MD,
  GITIGNORE_ADDITIONS,
  renderEnvExample,
} from "./_shared/init-templates.js";
import { exitWithError, isJsonMode, outputSuccess, usageError } from "./output.js";

type AgentSelection = AgentHostId | "all" | "auto";
type InitType = "agent" | "scene";

const VALID_AGENTS: readonly AgentSelection[] = [
  "claude-code",
  "codex",
  "cursor",
  "aider",
  "gemini-cli",
  "opencode",
  "all",
  "auto",
];

interface InitFileAction {
  path: string;
  status: "wrote" | "skipped-exists" | "merged" | "would-write";
  reason?: string;
}

export const initCommand = new Command("init")
  .description("Scaffold a VibeFrame project (video scene project or project-scope agent files)")
  .argument("[project-dir]", "Project directory (defaults to cwd)", ".")
  .option(
    "--type <type>",
    "Project type: scene (video project) | agent (agent files only)",
    "scene"
  )
  .option(
    "--profile <profile>",
    "Scene profile: minimal (storyboard/design only), agent (recommended), full (render scaffold upfront)",
    "agent"
  )
  .option(
    "--from <brief>",
    "Draft STORYBOARD.md and DESIGN.md from a brief string or text/markdown file. Uses the composer model when ANTHROPIC/GOOGLE/OPENAI_API_KEY is set (low cost); otherwise writes an offline skeleton"
  )
  .option("--offline", "With --from, write the offline skeleton only (no model call)")
  .option("-r, --ratio <ratio>", "Scene aspect ratio: 16:9, 9:16, 1:1, 4:5", "16:9")
  .option("-d, --duration <sec>", "Default scene/root duration in seconds", "10")
  .option("--visual-style <name>", "Seed scene DESIGN.md from a named style")
  .option(
    "--kind <kind>",
    "Project kind: cinema | story | aivideo | product | motion (drives pipeline stages + default composer)",
    "cinema"
  )
  .option("--agent <id>", `Agent target: ${VALID_AGENTS.join(" | ")}`, "auto")
  .option("--mcp", "Also write project-scoped MCP config for Codex/Claude Code/Cursor")
  .option("--force", "Overwrite existing files instead of skipping")
  .option("--dry-run", "Print the file list without writing anything")
  .action(async (projectDirArg: string, options) => {
    const startedAt = Date.now();
    const initType = String(options.type ?? "scene") as InitType;
    if (initType !== "scene" && initType !== "agent") {
      exitWithError(usageError(`Invalid --type: ${initType}`, "Must be one of: scene, agent"));
    }

    if (initType === "scene") {
      await runSceneInit(projectDirArg, options, startedAt);
      return;
    }

    const agent = options.agent as AgentSelection;
    if (!VALID_AGENTS.includes(agent)) {
      exitWithError(
        usageError(`Invalid --agent: ${agent}`, `Must be one of: ${VALID_AGENTS.join(", ")}`)
      );
    }

    const projectDir = resolve(projectDirArg);
    const projectName = basename(projectDir);

    // Resolve which agent hosts we're scaffolding for. "auto" = detect;
    // "all" = every host we know about; otherwise the explicit set.
    const targetHosts = resolveTargets(agent);
    const wantsClaude = targetHosts.includes("claude-code");
    const wantsGemini = targetHosts.includes("gemini-cli");
    const wantsCrossTool = targetHosts.some((h) => h !== "claude-code");

    const actions: InitFileAction[] = [];

    // Ensure project dir exists (writing into a fresh dir is a common case).
    if (!existsSync(projectDir)) {
      if (options.dryRun) {
        actions.push({
          path: projectDir,
          status: "would-write",
          reason: "(would create directory)",
        });
      } else {
        await mkdir(projectDir, { recursive: true });
      }
    }

    // ── AGENTS.md (cross-tool) ─────────────────────────────────────────
    // Always write AGENTS.md unless explicitly Claude-only — it's the
    // canonical agent guidance file and CLAUDE.md imports it.
    if (wantsCrossTool || !wantsClaude) {
      actions.push(
        await writeIfMissing(
          resolve(projectDir, "AGENTS.md"),
          AGENTS_MD,
          options.force,
          options.dryRun
        )
      );
    }

    // ── CLAUDE.md (Claude Code, imports @AGENTS.md) ────────────────────
    if (wantsClaude) {
      actions.push(
        await writeIfMissing(
          resolve(projectDir, "CLAUDE.md"),
          CLAUDE_MD,
          options.force,
          options.dryRun
        )
      );
    }

    // ── GEMINI.md (Gemini CLI, parallels CLAUDE.md) ────────────────────
    // Gemini CLI's primary context file is GEMINI.md (per
    // https://geminicli.com/docs/cli/gemini-md/). Same import-from-
    // AGENTS.md pattern as CLAUDE.md so the canonical guidance lives
    // in one place and host-specific overrides go in the wrapper.
    if (wantsGemini) {
      actions.push(
        await writeIfMissing(
          resolve(projectDir, "GEMINI.md"),
          GEMINI_MD,
          options.force,
          options.dryRun
        )
      );
    }

    // ── .env.example (always) ──────────────────────────────────────────
    actions.push(
      await writeIfMissing(
        resolve(projectDir, ".env.example"),
        renderEnvExample(),
        options.force,
        options.dryRun
      )
    );

    // ── .gitignore (merge — never overwrite) ───────────────────────────
    actions.push(
      await mergeGitignore(resolve(projectDir, ".gitignore"), GITIGNORE_ADDITIONS, options.dryRun)
    );

    // ── vibe.config.json (TO-BE project contract, only when missing) ───
    actions.push(
      await writeIfMissing(
        resolve(projectDir, VIBE_CONFIG_FILENAME),
        projectConfigJson({ name: projectName }),
        options.force,
        options.dryRun
      )
    );

    if (options.mcp === true) {
      actions.push(
        ...(await setupProjectMcpTargets(projectDir, targetHosts, {
          force: options.force === true,
          dryRun: options.dryRun === true,
        }))
      );
    }

    // ── Output ─────────────────────────────────────────────────────────
    if (isJsonMode()) {
      outputSuccess({
        command: "init",
        startedAt,
        ...(options.dryRun ? { dryRun: true } : {}),
        data: {
          projectDir,
          agent,
          targetHosts,
          actions,
        },
      });
      return;
    }

    console.log();
    console.log(chalk.bold.magenta("VibeFrame Init") + chalk.dim(" — project scope"));
    console.log(chalk.dim("─".repeat(50)));
    console.log(chalk.dim(`Project:  ${projectDir}`));
    console.log(
      chalk.dim(
        `Agent:    ${agent}${agent === "auto" ? ` (resolved → ${targetHosts.join(", ") || "fallback"})` : ""}`
      )
    );
    console.log();

    for (const a of actions) {
      const icon = formatStatusIcon(a.status);
      const rel = a.path.replace(projectDir + "/", "");
      const note = a.reason ? chalk.dim(` ${a.reason}`) : "";
      console.log(`  ${icon} ${rel}${note}`);
    }

    if (options.dryRun) {
      console.log();
      console.log(chalk.dim("Dry run — no files were written. Re-run without --dry-run to apply."));
      return;
    }

    console.log();
    console.log(chalk.bold("  Next steps:"));
    if (wantsClaude) {
      console.log(
        chalk.dim(
          "    bash <(curl -fsSL https://raw.githubusercontent.com/kiyeonjeon21/vibeframe/main/scripts/install-skills.sh)"
        )
      );
      console.log(
        chalk.dim("                                  Install /vibeframe + /vibe-* slash commands")
      );
    }
    console.log(chalk.dim("    cp .env.example .env          Add your API keys"));
    console.log(chalk.dim("    vibe doctor                   Check what's configured"));
    console.log(chalk.dim("    vibe init my-promo --type scene  Scaffold a starter video project"));
    console.log();
  });

// ── Helpers ──────────────────────────────────────────────────────────────

const VALID_SCENE_ASPECTS: SceneAspect[] = ["16:9", "9:16", "1:1", "4:5"];

async function runSceneInit(
  projectDirArg: string,
  options: Record<string, unknown>,
  startedAt: number
): Promise<void> {
  const profile = String(options.profile ?? "agent");
  if (!isSceneScaffoldProfile(profile)) {
    exitWithError(
      usageError(`Invalid --profile: ${profile}`, "Must be one of: minimal, agent, full")
    );
  }

  const aspect = String(options.ratio ?? "16:9") as SceneAspect;
  if (!VALID_SCENE_ASPECTS.includes(aspect)) {
    exitWithError(
      usageError(`Invalid --ratio: ${aspect}`, `Must be one of: ${VALID_SCENE_ASPECTS.join(", ")}`)
    );
  }

  const kind = String(options.kind ?? "cinema");
  if (!isSceneKind(kind)) {
    exitWithError(
      usageError(`Invalid --kind: ${kind}`, `Must be one of: ${VALID_SCENE_KINDS.join(", ")}`)
    );
    return;
  }

  const duration = Number.parseFloat(String(options.duration ?? "10"));
  if (!Number.isFinite(duration) || duration <= 0 || duration > 3600) {
    exitWithError(
      usageError(
        `Invalid --duration: ${String(options.duration)}`,
        "Duration must be a positive number of seconds (≤3600)"
      )
    );
  }

  const visualStyle = options.visualStyle ? getVisualStyle(String(options.visualStyle)) : undefined;
  if (options.visualStyle && !visualStyle) {
    exitWithError(
      usageError(
        `Unknown visual style: ${String(options.visualStyle)}`,
        `Valid: ${visualStyleNames()}. Browse with \`vibe scene list-styles\`.`
      )
    );
  }

  const projectDir = resolve(projectDirArg);
  const projectName = basename(projectDir);
  const groups = describeSceneScaffold({ dir: projectDir, profile, kind });
  const fromBrief =
    typeof options.from === "string" && options.from.trim()
      ? await readBriefOrLiteral(String(options.from), process.cwd())
      : null;

  if (options.dryRun) {
    if (!isJsonMode()) {
      printSceneInitPlan({
        projectDir,
        profile,
        aspect,
        duration,
        visualStyleName: visualStyle?.name ?? null,
        briefSummary: fromBrief ? summariseBrief(fromBrief) : null,
        groups,
        dryRun: true,
      });
      return;
    }
    outputSuccess({
      command: "init",
      startedAt,
      dryRun: true,
      data: {
        type: "scene",
        projectDir,
        name: projectName,
        profile,
        kind,
        aspect,
        duration,
        visualStyle: visualStyle?.name ?? null,
        from: fromBrief ? summariseBrief(fromBrief) : null,
        groups,
      },
    });
    return;
  }

  const result = await scaffoldSceneProject({
    dir: projectDir,
    name: projectName,
    aspect,
    duration,
    visualStyle,
    profile,
    kind,
  });
  const draftWarnings: string[] = [];
  let draftSource: { source: "composer" | "offline"; provider?: string } | null = null;
  if (fromBrief) {
    const draft = draftStoryboardFromBrief({
      name: projectName,
      brief: fromBrief,
      durationSec: duration,
      aspect,
      visualStyle,
    });
    const storyboardPath = resolve(projectDir, "STORYBOARD.md");
    const designPath = resolve(projectDir, "DESIGN.md");
    if (options.force || result.created.includes(storyboardPath) || !existsSync(storyboardPath)) {
      // The draft is generated as one document and split into scenes/ by the
      // same conversion `vibe storyboard migrate` runs. Rewrite semantics,
      // not write: the scaffold has already seeded starter scenes, and any
      // of them the draft does not name must be deleted, or they survive
      // beside the draft (a fresh `init --from` with a 4-beat draft used to
      // leave the starter's `03-close.md` next to `03-mechanism.md` - five
      // scenes, two of them numbered 03).
      const plan = await rewriteBundleFromMarkdown(projectDir, draft.storyboardMd);
      if (!result.created.includes(storyboardPath)) result.created.push(storyboardPath);
      const planScenePaths = new Set(plan.scenes.map((file) => resolve(projectDir, file.path)));
      const scenesDir = resolve(projectDir, "scenes") + sep;
      // Starter scenes the rewrite deleted must leave the created list too.
      result.created = result.created.filter(
        (path) => !path.startsWith(scenesDir) || planScenePaths.has(path)
      );
      for (const scenePath of planScenePaths) {
        if (!result.created.includes(scenePath)) result.created.push(scenePath);
      }
    }
    if (options.force || result.created.includes(designPath) || !existsSync(designPath)) {
      await writeFile(designPath, draft.designMd, "utf-8");
      if (!result.created.includes(designPath)) result.created.push(designPath);
    }
    const wroteStoryboard = options.force || result.created.includes(resolve(projectDir, "STORYBOARD.md"));
    draftSource = { source: "offline" };
    if (wroteStoryboard && options.offline !== true && composerAvailable()) {
      if (!isJsonMode()) console.error(chalk.dim("Drafting the storyboard from the brief with the composer model..."));
      const composed = await executeStoryboardRevision({
        projectDir,
        request: fromBrief,
        durationSec: duration,
        mode: "draft",
      });
      if (composed.success) {
        draftSource = { source: "composer", provider: composed.provider };
        // The draft names its own beats, so scenes/ now holds different files.
        const scenesDir = resolve(projectDir, "scenes");
        result.created = [
          ...result.created.filter((path) => !path.startsWith(scenesDir + sep)),
          ...(await readdir(scenesDir)).filter((file) => file.endsWith(".md")).sort().map((file) => resolve(scenesDir, file)),
        ];
        draftWarnings.push(...composed.warnings);
      } else {
        draftWarnings.push(
          `The composer could not draft the storyboard (${composed.message ?? composed.code}); kept the offline skeleton.`,
          ...draft.warnings
        );
      }
    } else {
      draftWarnings.push(...draft.warnings);
    }
  }
  const detectedIds = detectedAgentHosts().map((h) => h.id);
  // The composition rules come from upstream now, and fetching them is a
  // network call - too big a surprise for a scaffold that is otherwise
  // instant and offline. `init` reports whether they are already available
  // and hands over the one-line command; `vibe scene install-skill` runs it.
  const skillReference =
    profile === "agent" || profile === "full" ? resolveSkillReference(projectDir) : null;
  if ((profile === "agent" || profile === "full") && !hyperframesSkillAvailable(projectDir)) {
    draftWarnings.push(
      `Hyperframes composition rules are not installed here. Run \`${HYPERFRAMES_SKILL_INSTALL_COMMAND}\` (or \`vibe scene install-skill\`) so your agent can read them before authoring scenes.`
    );
  }
  const mcpActions =
    options.mcp === true
      ? await setupProjectMcpTargets(projectDir, detectedIds, {
          force: options.force === true,
          dryRun: false,
        })
      : [];

  if (isJsonMode()) {
    outputSuccess({
      command: "init",
      startedAt,
      data: {
        type: "scene",
        projectDir,
        name: projectName,
        profile,
        kind,
        aspect,
        duration,
        visualStyle: visualStyle?.name ?? null,
        from: fromBrief ? summariseBrief(fromBrief) : null,
        draft: draftSource,
        created: result.created,
        merged: result.merged,
        skipped: result.skipped,
        groups: result.groups,
        skillReference,
        mcpFiles: mcpActions,
        warnings: draftWarnings,
      },
    });
    return;
  }

  console.log();
  console.log(chalk.bold.magenta("VibeFrame Init") + chalk.dim(" — video project ready"));
  console.log(chalk.dim("─".repeat(60)));
  console.log(`${chalk.dim("Project")}  ${projectDir}`);
  console.log(`${chalk.dim("Profile")}  ${profile} ${chalk.dim(sceneProfileSummary(profile))}`);
  if (fromBrief) console.log(`${chalk.dim("Brief")}    ${summariseBrief(fromBrief)}`);
  if (draftSource) {
    console.log(
      `${chalk.dim("Draft")}    ${draftSource.source === "composer" ? `written by the composer (${draftSource.provider})` : "offline skeleton"}`
    );
  }
  for (const warning of draftWarnings) console.log(chalk.yellow(`Warning: ${warning}`));
  console.log();
  console.log(chalk.bold("Edit first"));
  console.log(
    `  ${chalk.cyan("STORYBOARD.md")}  ${chalk.dim("beats: narration, backdrop, minimum duration")}`
  );
  console.log(
    `  ${chalk.cyan("DESIGN.md")}      ${chalk.dim("palette, typography, motion rules")}`
  );
  console.log();
  console.log(chalk.bold("Then run"));
  console.log(
    `  ${chalk.cyan("vibe build")}   ${chalk.dim("build storyboard assets/compositions")}`
  );
  console.log(`  ${chalk.cyan("vibe render")}  ${chalk.dim("render final MP4")}`);
  console.log();
  console.log(chalk.bold("Files"));
  for (const p of result.created)
    console.log(chalk.green(`    + ${p.replace(projectDir + "/", "")}`));
  for (const p of result.merged)
    console.log(chalk.yellow(`    ~ ${p.replace(projectDir + "/", "")} (merged)`));
  for (const p of result.skipped)
    console.log(chalk.dim(`    · ${p.replace(projectDir + "/", "")} (kept existing)`));
  for (const f of mcpActions) {
    const icon = f.status === "wrote" || f.status === "merged" ? chalk.green("+") : chalk.dim("·");
    console.log(`${icon} ${f.path.replace(projectDir + "/", "")} ${chalk.dim(`(${f.status})`)}`);
  }
  console.log();
  console.log(chalk.dim(`Tip: cd ${projectDirArg} before running the next commands.`));
  console.log();
}

function sceneProfileSummary(profile: string): string {
  if (profile === "minimal") return "(storyboard/design only)";
  if (profile === "agent") return "(recommended: + local agent authoring rules)";
  return "(+ render scaffold upfront)";
}

function printSceneInitPlan(opts: {
  projectDir: string;
  profile: string;
  aspect: SceneAspect;
  duration: number;
  visualStyleName: string | null;
  briefSummary: string | null;
  groups: ReturnType<typeof describeSceneScaffold>;
  dryRun: boolean;
}): void {
  console.log();
  console.log(chalk.bold.magenta("VibeFrame Init") + chalk.dim(opts.dryRun ? " — dry run" : ""));
  console.log(chalk.dim("─".repeat(60)));
  console.log(`${chalk.dim("Project")}  ${opts.projectDir}`);
  console.log(
    `${chalk.dim("Profile")}  ${opts.profile} ${chalk.dim(sceneProfileSummary(opts.profile))}`
  );
  console.log(`${chalk.dim("Canvas")}   ${opts.aspect} · ${opts.duration}s default`);
  if (opts.briefSummary) console.log(`${chalk.dim("Brief")}    ${opts.briefSummary}`);
  if (opts.visualStyleName) console.log(`${chalk.dim("Style")}    ${opts.visualStyleName}`);
  console.log();
  console.log(chalk.bold("Edit first"));
  console.log(
    `  ${chalk.cyan("STORYBOARD.md")}  ${chalk.dim("beats: narration, backdrop, minimum duration")}`
  );
  console.log(
    `  ${chalk.cyan("DESIGN.md")}      ${chalk.dim("palette, typography, motion rules")}`
  );
  console.log();
  console.log(chalk.bold("Project contents"));
  printGroup("authoring", opts.groups.authoring, opts.projectDir);
  printGroup("agent", opts.groups.agent, opts.projectDir);
  printGroup("render", opts.groups.render, opts.projectDir);
  console.log();
  console.log(
    chalk.dim("Dry run — no files were written. Re-run without --dry-run to create the project.")
  );
  console.log();
}

function printGroup(label: string, files: string[], projectDir: string): void {
  if (files.length === 0) return;
  console.log(`  ${chalk.bold(label)}`);
  for (const file of files) {
    console.log(chalk.dim(`    ${file.replace(projectDir + "/", "")}`));
  }
}

async function readBriefOrLiteral(value: string, cwd: string): Promise<string> {
  const candidate = resolve(cwd, value);
  if (existsSync(candidate)) {
    return readFile(candidate, "utf-8");
  }
  return value;
}

function summariseBrief(value: string): string {
  const compact = value.trim().replace(/\s+/g, " ");
  return compact.length > 100 ? `${compact.slice(0, 97)}...` : compact;
}

function resolveTargets(agent: AgentSelection): AgentHostId[] {
  if (agent === "all") {
    return ["claude-code", "codex", "cursor", "aider", "gemini-cli", "opencode"];
  }
  if (agent === "auto") {
    const detected = detectedAgentHosts().map((h) => h.id);
    if (detected.length > 0) return detected;
    // No host detected — return empty so the renderer falls back to
    // writing AGENTS.md (the safe-default branch in the action loop).
    return [];
  }
  return [agent];
}

async function setupProjectMcpTargets(
  projectDir: string,
  targetHosts: AgentHostId[],
  opts: { force: boolean; dryRun: boolean }
): Promise<InitFileAction[]> {
  const ids = new Set<HostSetupId>();
  if (targetHosts.includes("codex")) ids.add("codex");
  if (targetHosts.includes("claude-code")) ids.add("claude-code");
  if (targetHosts.includes("cursor")) ids.add("cursor");
  if (targetHosts.length === 0) {
    ids.add("codex");
    ids.add("claude-code");
    ids.add("cursor");
  }

  const actions: InitFileAction[] = [];
  for (const host of hostDefinitions(projectDir).filter((h) => ids.has(h.id))) {
    const plan = await planHostSetup(host, projectDir, {
      write: true,
      dryRun: opts.dryRun,
      force: opts.force,
    });
    const configAction = plan.files.find((file) => file.path === plan.configPath);
    if (!configAction) continue;
    actions.push({
      path: configAction.path,
      status: normalizeHostAction(configAction.status),
      reason: configAction.reason,
    });
  }
  return actions;
}

function normalizeHostAction(status: string): InitFileAction["status"] {
  if (status === "merged") return "merged";
  if (status === "wrote") return "wrote";
  if (status === "skipped-exists") return "skipped-exists";
  return "would-write";
}

async function writeIfMissing(
  absPath: string,
  content: string,
  force: boolean | undefined,
  dryRun: boolean | undefined
): Promise<InitFileAction> {
  const exists = existsSync(absPath);
  if (exists && !force) {
    return { path: absPath, status: "skipped-exists", reason: "(use --force to overwrite)" };
  }
  if (dryRun) {
    return { path: absPath, status: "would-write" };
  }
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, content, "utf-8");
  return { path: absPath, status: "wrote" };
}

/**
 * .gitignore needs MERGE semantics, not overwrite — the user almost
 * certainly has lines we don't want to clobber. We append our block only
 * when our marker line isn't already present.
 */
async function mergeGitignore(
  absPath: string,
  additions: string,
  dryRun: boolean | undefined
): Promise<InitFileAction> {
  const marker = "# VibeFrame";
  if (!existsSync(absPath)) {
    if (dryRun) return { path: absPath, status: "would-write" };
    await writeFile(absPath, additions.trimStart(), "utf-8");
    return { path: absPath, status: "wrote" };
  }
  const existing = await readFile(absPath, "utf-8");
  if (existing.includes(marker)) {
    return { path: absPath, status: "skipped-exists", reason: "(already has VibeFrame block)" };
  }
  if (dryRun) return { path: absPath, status: "merged" };
  const trailing = existing.endsWith("\n") ? "" : "\n";
  await writeFile(absPath, existing + trailing + additions, "utf-8");
  return { path: absPath, status: "merged" };
}

function formatStatusIcon(status: InitFileAction["status"]): string {
  switch (status) {
    case "wrote":
      return chalk.green("✓");
    case "merged":
      return chalk.green("⊕");
    case "skipped-exists":
      return chalk.dim("○");
    case "would-write":
      return chalk.cyan("→");
    default:
      return "?";
  }
}

/** Whether any composer model key is configured; `init` stays offline without one. */
function composerAvailable(): boolean {
  try {
    resolveComposer();
    return true;
  } catch {
    return false;
  }
}

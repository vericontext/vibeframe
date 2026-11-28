/**
 * A contact sheet of a project's video takes: `vibe take sheet`.
 *
 * Drafting a film makes several takes per beat. Choosing which to finish
 * means looking at them side by side, so the sheet puts one take per row,
 * three frames each (at 10%, 50%, and 90% of the clip), beats in storyboard
 * order and each beat's takes oldest first. A row's border is green when its
 * take fills the beat's video slot now, grey otherwise.
 *
 * The image carries no text (ffmpeg's text filter is not in every build), so
 * the result names every row: take id, model, resolution, cost, whether it
 * is in the slot. A host agent reads both and runs `vibe take promote`.
 *
 * Frames come from the take's preserved copy in `.vibeframe/media/`, else
 * its output file while it still holds the take's bytes; a take with
 * neither gets a blank row. Free and local.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import { execSafe } from "../utils/exec-safe.js";
import { executorFailure, usageError, type ExecutorFailure } from "../commands/output.js";
import { selectBeats } from "../commands/_shared/beat-selection.js";
import { ffprobe } from "../commands/_shared/media-detect.js";
import { parseStoryboard } from "../commands/_shared/storyboard-parse.js";
import { loadStoryboardMarkdown } from "../commands/_shared/storyboard-source.js";
import { projectSlots } from "./slots.js";
import { findProject, hashFile, listTakes, projectTakeStore, takeMediaPath, type Take } from "./take.js";

export interface TakeSheetOptions {
  /** The directory the call runs from; the project is found around it. */
  cwd: string;
  /** The project, instead of the one around `cwd`. */
  projectDir?: string;
  /** Beats to show: ids and first..last ranges (see `selectBeats`). Default every beat. */
  beat?: string;
  /** The sheet image, a .png inside the project. Later pages get `-2`, `-3`, ... before the extension. Default `.vibeframe/sheets/takes.png`. */
  output?: string;
}

export interface TakeSheetRow {
  /** 1-based, top to bottom within its page. */
  row: number;
  beatId: string;
  takeId: string;
  /** True when this take fills the beat's video slot now. */
  inSlot: boolean;
  provider: string;
  model?: string;
  resolution?: string;
  costUsd: number;
  createdAt: string;
  /** Seconds into the clip the three frames were taken at. */
  frameAtSec: number[];
  /** True when neither the preserved copy nor the output file exists: a blank row. */
  missing?: boolean;
}

export interface TakeSheetPage {
  path: string;
  rows: TakeSheetRow[];
}

export interface TakeSheetResult {
  success: true;
  projectDir: string;
  pages: TakeSheetPage[];
  /** Each frame's size in the sheet, border included; a row is three of them side by side. */
  cell: { width: number; height: number };
  takes: number;
}

const FRAME_W = 320;
const FRAME_H = 180;
const BORDER = 4;
const ROWS_PER_PAGE = 20;
const FRAME_POINTS = [0.1, 0.5, 0.9];
const IN_SLOT = "0x2e9e4f";
const NOT_IN_SLOT = "0x555555";

export async function executeTakeSheet(options: TakeSheetOptions): Promise<TakeSheetResult | ExecutorFailure> {
  const projectDir = options.projectDir ? resolve(options.cwd, options.projectDir) : findProject(options.cwd);
  if (!projectDir || !existsSync(join(projectDir, "STORYBOARD.md"))) {
    return executorFailure(usageError("No VibeFrame project with a STORYBOARD.md here.", "Run inside a project, or pass --project <dir>."));
  }
  const storyboard = parseStoryboard(await loadStoryboardMarkdown(projectDir));
  const selection = selectBeats(storyboard.beats, options.beat);
  if (selection.error) return executorFailure(usageError(selection.error, `Run 'vibe storyboard list ${projectDir}'.`));

  const order = new Map(selection.beats.map((beat, i) => [beat.id, i]));
  const takes = (await listTakes(projectTakeStore(projectDir)))
    .filter((take) => take.kind === "video" && take.status === "completed" && take.origin.beatId !== undefined && order.has(take.origin.beatId))
    .sort((a, b) => order.get(a.origin.beatId!)! - order.get(b.origin.beatId!)! || a.createdAt.localeCompare(b.createdAt));
  const slots = projectSlots(projectDir);
  const output = resolve(projectDir, options.output ?? join(".vibeframe", "sheets", "takes.png"));
  // The sheet is a project file: never write (with ffmpeg -y) outside the project or to anything but a PNG.
  const inside = relative(projectDir, output);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || extname(output).toLowerCase() !== ".png") {
    return executorFailure(
      usageError(`Invalid sheet output "${options.output}": use a .png path inside the project.`, "For example: -o .vibeframe/sheets/b3.png")
    );
  }
  const cell = { width: FRAME_W + 2 * BORDER, height: FRAME_H + 2 * BORDER };
  if (takes.length === 0) return { success: true, projectDir, pages: [], cell, takes: 0 };

  const work = await mkdtemp(join(tmpdir(), "vibe-take-sheet-"));
  try {
    const pages: TakeSheetPage[] = [];
    for (let start = 0; start < takes.length; start += ROWS_PER_PAGE) {
      const pageTakes = takes.slice(start, start + ROWS_PER_PAGE);
      const pageDir = join(work, `page-${pages.length + 1}`);
      await mkdir(pageDir);
      const rows: TakeSheetRow[] = [];
      let frame = 0;
      for (const take of pageTakes) {
        const inSlot = slots.get(take.id)?.asset === "video";
        const source = await takeSource(projectDir, take);
        const color = inSlot ? IN_SLOT : NOT_IN_SLOT;
        const frameAtSec: number[] = [];
        if (source) {
          const duration = Number.parseFloat((await ffprobe(source)).format?.duration ?? "") || 0;
          for (const point of FRAME_POINTS) {
            const at = Number((duration * point).toFixed(2));
            frameAtSec.push(at);
            await grabFrame(source, at, color, join(pageDir, frameName(++frame)));
          }
        } else {
          for (let i = 0; i < FRAME_POINTS.length; i++) await blankFrame(color, join(pageDir, frameName(++frame)));
        }
        rows.push({
          row: rows.length + 1,
          beatId: take.origin.beatId!,
          takeId: take.id,
          inSlot,
          provider: take.provider,
          ...(take.model ? { model: take.model } : {}),
          ...(typeof take.params.resolution === "string" ? { resolution: take.params.resolution } : {}),
          costUsd: take.cost.usd,
          createdAt: take.createdAt,
          frameAtSec,
          ...(source ? {} : { missing: true }),
        });
      }
      const path = pages.length === 0 ? output : output.replace(/\.png$/i, `-${pages.length + 1}.png`);
      await mkdir(dirname(path), { recursive: true });
      await execSafe("ffmpeg", [
        "-v", "error", "-y",
        "-framerate", "1",
        "-i", join(pageDir, "frame-%05d.png"),
        "-vf", `tile=${FRAME_POINTS.length}x${rows.length}`,
        "-frames:v", "1",
        path,
      ]);
      pages.push({ path, rows });
    }
    return { success: true, projectDir, pages, cell, takes: takes.length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * The take's preserved copy, else its output file while that still holds the
 * take's bytes (a slot file is overwritten by the next take for its beat).
 */
async function takeSource(projectDir: string, take: Take): Promise<string | undefined> {
  const output = take.outputs[0];
  if (!output) return undefined;
  const copy = takeMediaPath(projectDir, output);
  if (existsSync(copy)) return copy;
  const file = resolve(projectDir, output.path);
  if (!existsSync(file)) return undefined;
  return (await hashFile(file)).sha256 === output.sha256 ? file : undefined;
}

function frameName(n: number): string {
  return `frame-${String(n).padStart(5, "0")}.png`;
}

const FIT =
  `scale=${FRAME_W}:${FRAME_H}:force_original_aspect_ratio=decrease,` +
  `pad=${FRAME_W}:${FRAME_H}:(ow-iw)/2:(oh-ih)/2:black`;

async function grabFrame(source: string, atSec: number, border: string, out: string): Promise<void> {
  await execSafe("ffmpeg", [
    "-v", "error", "-y",
    "-ss", String(atSec),
    "-i", source,
    "-frames:v", "1",
    "-vf", `${FIT},pad=${FRAME_W + 2 * BORDER}:${FRAME_H + 2 * BORDER}:${BORDER}:${BORDER}:${border}`,
    out,
  ]);
}

async function blankFrame(border: string, out: string): Promise<void> {
  await execSafe("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi",
    "-i", `color=c=0x222222:s=${FRAME_W}x${FRAME_H}`,
    "-frames:v", "1",
    "-vf", `pad=${FRAME_W + 2 * BORDER}:${FRAME_H + 2 * BORDER}:${BORDER}:${BORDER}:${border}`,
    out,
  ]);
}

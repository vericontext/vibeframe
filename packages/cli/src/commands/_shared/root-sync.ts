import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { getAudioDuration } from "../../utils/audio.js";
import { parseStoryboard } from "./storyboard-parse.js";
import { loadStoryboardMarkdown } from "./storyboard-source.js";
import type { ReviewIssue } from "./review-report.js";

export const ROOT_SYNC_FIX_CODES = {
  clipRefs: "root_clip_refs_synced",
  duration: "root_duration_synced",
  narrationAudio: "root_narration_audio_synced",
  musicAudio: "root_music_audio_synced",
} as const;

export interface RootSyncBeatInput {
  id: string;
  duration?: number;
  narrationPath?: string;
  musicPath?: string;
  sceneDurationSec?: number;
}

export interface RootSyncPlan {
  rootPath: string;
  rootRel: string;
  exists: boolean;
  changed: boolean;
  fixCodes: string[];
  issues: ReviewIssue[];
  nextHtml?: string;
  totalDurationSec?: number;
}

export interface ExpectedRootSync {
  block: string;
  totalDurationSec: number;
  audioRefs: Array<{
    beatId: string;
    kind: "narration" | "music";
    src: string;
    start: number;
    duration: number;
    trackIndex: number;
    volume?: number;
  }>;
}

interface BuildReportAsset {
  path?: unknown;
  sceneDurationSec?: unknown;
  durationSec?: unknown;
}

interface BuildReportBeat {
  id?: unknown;
  narrationPath?: unknown;
  musicPath?: unknown;
  sceneDurationSec?: unknown;
  narration?: BuildReportAsset;
  music?: BuildReportAsset;
}

export async function createRootSyncPlan(opts: {
  projectDir: string;
  beats: RootSyncBeatInput[];
  rootRel?: string;
}): Promise<RootSyncPlan> {
  const projectDir = resolve(opts.projectDir);
  const rootRel = opts.rootRel ?? "index.html";
  const rootPath = resolve(projectDir, rootRel);
  if (!existsSync(rootPath)) {
    return { rootPath, rootRel, exists: false, changed: false, fixCodes: [], issues: [] };
  }

  const html = await readFile(rootPath, "utf-8");
  if (opts.beats.length === 0) {
    return { rootPath, rootRel, exists: true, changed: false, fixCodes: [], issues: [] };
  }
  const expected = await expectedRootSync({ projectDir, beats: opts.beats });
  const canPatch = canPatchRootSync(html);
  if (!canPatch.ok) {
    return {
      rootPath,
      rootRel,
      exists: true,
      changed: false,
      fixCodes: [],
      issues: [
        {
          severity: "error",
          code: "ROOT_SHELL_UNREPAIRABLE",
          message: canPatch.reason,
          file: rootRel,
          fixOwner: "host-agent",
          suggestedFix: "Repair the root index.html shell, then rerun `vibe scene repair`.",
        },
      ],
      totalDurationSec: expected.totalDurationSec,
    };
  }

  const issueCodes = rootSyncIssueCodes(html, expected);
  const nextHtml = applyRootSyncHtml(html, expected);
  const fixCodes = issueCodes.map((code) => {
    if (code === "ROOT_CLIP_REFS_OUT_OF_SYNC") return ROOT_SYNC_FIX_CODES.clipRefs;
    if (code === "ROOT_DURATION_OUT_OF_SYNC") return ROOT_SYNC_FIX_CODES.duration;
    if (code === "ROOT_MUSIC_AUDIO_OUT_OF_SYNC") return ROOT_SYNC_FIX_CODES.musicAudio;
    return ROOT_SYNC_FIX_CODES.narrationAudio;
  });

  return {
    rootPath,
    rootRel,
    exists: true,
    changed: nextHtml !== html,
    fixCodes,
    issues: issueCodes.map((code) => rootSyncIssue(code, rootRel)),
    nextHtml: nextHtml !== html ? nextHtml : undefined,
    totalDurationSec: expected.totalDurationSec,
  };
}

export async function createProjectRootSyncPlan(opts: {
  projectDir: string;
  rootRel?: string;
}): Promise<RootSyncPlan> {
  return createRootSyncPlan({
    projectDir: opts.projectDir,
    rootRel: opts.rootRel,
    beats: await loadProjectRootSyncBeats(opts.projectDir),
  });
}

export async function syncRootComposition(opts: {
  projectDir: string;
  beats: RootSyncBeatInput[];
  rootRel?: string;
}): Promise<RootSyncPlan> {
  const plan = await createRootSyncPlan(opts);
  if (plan.nextHtml) await writeFile(plan.rootPath, plan.nextHtml, "utf-8");
  return plan;
}

export async function loadProjectRootSyncBeats(projectDir: string): Promise<RootSyncBeatInput[]> {
  const root = resolve(projectDir);
  const storyboardPath = join(root, "STORYBOARD.md");
  if (!existsSync(storyboardPath)) return [];

  const parsed = parseStoryboard(await loadStoryboardMarkdown(root));
  const reportBeats = await readBuildReportBeats(root);
  return parsed.beats.map((beat) => {
    const reportBeat = reportBeats.find((item) => item.id === beat.id);
    return {
      id: beat.id,
      duration: beat.duration,
      narrationPath:
        stringOrUndefined(reportBeat?.narration?.path) ??
        stringOrUndefined(reportBeat?.narrationPath) ??
        firstExisting(root, [`assets/narration-${beat.id}.mp3`, `assets/narration-${beat.id}.wav`]),
      musicPath:
        stringOrUndefined(reportBeat?.music?.path) ??
        stringOrUndefined(reportBeat?.musicPath) ??
        firstExisting(root, [`assets/music-${beat.id}.mp3`, `assets/music-${beat.id}.wav`]),
      sceneDurationSec:
        numberOrUndefined(reportBeat?.sceneDurationSec) ??
        numberOrUndefined(reportBeat?.narration?.sceneDurationSec),
    };
  });
}

async function expectedRootSync(opts: {
  projectDir: string;
  beats: RootSyncBeatInput[];
}): Promise<ExpectedRootSync> {
  let cursor = 0;
  const clipLines: string[] = [];
  const audioLines: string[] = [];
  const audioRefs: ExpectedRootSync["audioRefs"] = [];

  for (const beat of opts.beats) {
    const duration = await resolveSyncedBeatDuration({
      projectDir: opts.projectDir,
      beatDuration: beat.duration,
      narrationPath: beat.narrationPath,
      sceneDurationSec: beat.sceneDurationSec,
    });
    const compositionId = `scene-${beat.id}`;
    clipLines.push(
      `      <div class="clip" id="${compositionId}-clip" data-composition-id="${compositionId}" data-composition-src="compositions/${compositionId}.html" data-start="${cursor}" data-duration="${duration}" data-track-index="0"></div>`
    );
    if (beat.narrationPath) {
      audioRefs.push({
        beatId: beat.id,
        kind: "narration",
        src: beat.narrationPath,
        start: cursor,
        duration,
        trackIndex: 2,
      });
      audioLines.push(
        `      <audio id="narration-${beat.id}" src="${beat.narrationPath}" data-start="${cursor}" data-duration="${duration}" data-track-index="2"></audio>`
      );
    }
    if (beat.musicPath) {
      audioRefs.push({
        beatId: beat.id,
        kind: "music",
        src: beat.musicPath,
        start: cursor,
        duration,
        trackIndex: 1,
        volume: 0.22,
      });
      audioLines.push(
        `      <audio id="music-${beat.id}" src="${beat.musicPath}" data-start="${cursor}" data-duration="${duration}" data-track-index="1" data-volume="0.22"></audio>`
      );
    }
    cursor = Number((cursor + duration).toFixed(2));
  }

  const block =
    "      <!-- vibe-scene-build: clip refs (auto-generated; safe to re-run) -->\n" +
    clipLines.join("\n") +
    (audioLines.length > 0 ? "\n" + audioLines.join("\n") : "") +
    "\n      <!-- /vibe-scene-build -->";

  return { block, totalDurationSec: Number(cursor.toFixed(2)), audioRefs };
}

/**
 * Canonical FINAL beat duration: the storyboard duration acts as a minimum
 * that gets stretched to cover the generated narration audio (+0.5s pad).
 * This is the duration the root timeline allocates per beat — and therefore
 * the duration scenes must be composed at (data-duration + timeline anchors),
 * or they go dark for the stretched tail.
 */
export async function resolveSyncedBeatDuration(opts: {
  projectDir: string;
  beatDuration?: number;
  narrationPath?: string;
  sceneDurationSec?: number;
  /** Injectable for tests — defaults to the ffprobe-backed audio probe. */
  probeAudioDuration?: (absPath: string) => Promise<number>;
}): Promise<number> {
  const storyboardMin = opts.beatDuration ?? 3;
  const reported = opts.sceneDurationSec;
  if (!opts.narrationPath) return Number((reported ?? storyboardMin).toFixed(2));

  // The narration FILE is the ground truth, not build-report.json: a report
  // written while ffprobe was unavailable records the storyboard duration as
  // sceneDurationSec, and trusting it truncates audio at every clip
  // boundary. Probe fresh and let the largest honest value win — the
  // reported value still acts as a floor so compose-time padding survives.
  const probe = opts.probeAudioDuration ?? getAudioDuration;
  try {
    const audioDuration = await probe(join(opts.projectDir, opts.narrationPath));
    return Number(Math.max(storyboardMin, reported ?? 0, audioDuration + 0.5).toFixed(2));
  } catch {
    return Number(Math.max(storyboardMin, reported ?? 0).toFixed(2));
  }
}

/**
 * Final narration-synced duration per beat for a project on disk. Reads
 * STORYBOARD.md + build-report.json + narration asset fallbacks via
 * {@link loadProjectRootSyncBeats}.
 */
export async function resolveProjectBeatDurations(
  projectDir: string
): Promise<Map<string, number>> {
  const root = resolve(projectDir);
  const beats = await loadProjectRootSyncBeats(root);
  const durations = new Map<string, number>();
  for (const beat of beats) {
    durations.set(
      beat.id,
      await resolveSyncedBeatDuration({
        projectDir: root,
        beatDuration: beat.duration,
        narrationPath: beat.narrationPath,
        sceneDurationSec: beat.sceneDurationSec,
      })
    );
  }
  return durations;
}

function rootSyncIssueCodes(
  html: string,
  expected: ExpectedRootSync
): Array<
  | "ROOT_CLIP_REFS_OUT_OF_SYNC"
  | "ROOT_DURATION_OUT_OF_SYNC"
  | "ROOT_NARRATION_AUDIO_OUT_OF_SYNC"
  | "ROOT_MUSIC_AUDIO_OUT_OF_SYNC"
> {
  const codes: Array<
    | "ROOT_CLIP_REFS_OUT_OF_SYNC"
    | "ROOT_DURATION_OUT_OF_SYNC"
    | "ROOT_NARRATION_AUDIO_OUT_OF_SYNC"
    | "ROOT_MUSIC_AUDIO_OUT_OF_SYNC"
  > = [];
  const currentBlock = html.match(rootSyncMarkerRe())?.[0]?.trim();
  if (currentBlock !== expected.block.trim()) codes.push("ROOT_CLIP_REFS_OUT_OF_SYNC");

  const rootDuration = readRootDuration(html);
  if (rootDuration === undefined || Math.abs(rootDuration - expected.totalDurationSec) > 0.01) {
    codes.push("ROOT_DURATION_OUT_OF_SYNC");
  }

  if (
    expected.audioRefs.some((ref) => ref.kind === "narration" && !hasExpectedAudioRef(html, ref))
  ) {
    codes.push("ROOT_NARRATION_AUDIO_OUT_OF_SYNC");
  }
  if (expected.audioRefs.some((ref) => ref.kind === "music" && !hasExpectedAudioRef(html, ref))) {
    codes.push("ROOT_MUSIC_AUDIO_OUT_OF_SYNC");
  }

  return codes;
}

function rootSyncIssue(code: string, rootRel: string): ReviewIssue {
  if (code === "ROOT_DURATION_OUT_OF_SYNC") {
    return {
      severity: "warning",
      code,
      message: "Root composition duration does not match storyboard/build timing.",
      file: rootRel,
      fixOwner: "vibe",
      suggestedFix: "Run `vibe scene repair <project> --json`.",
    };
  }
  if (code === "ROOT_NARRATION_AUDIO_OUT_OF_SYNC") {
    return {
      severity: "warning",
      code,
      message: "Root composition is missing generated narration audio wiring.",
      file: rootRel,
      fixOwner: "vibe",
      suggestedFix: "Run `vibe scene repair <project> --json`.",
    };
  }
  if (code === "ROOT_MUSIC_AUDIO_OUT_OF_SYNC") {
    return {
      severity: "warning",
      code,
      message: "Root composition is missing generated music audio wiring.",
      file: rootRel,
      fixOwner: "vibe",
      suggestedFix: "Run `vibe scene repair <project> --json`.",
    };
  }
  return {
    severity: "warning",
    code,
    message: "Root composition clip references are out of sync with storyboard beats.",
    file: rootRel,
    fixOwner: "vibe",
    suggestedFix: "Run `vibe scene repair <project> --json`.",
  };
}

/** Stray managed-namespace refs (scene clip refs + narration/music audio) that
 * live OUTSIDE a managed block — the source of the doubled-narration /
 * duplicate-scene-ref bug class when index.html is hand-edited or a prior block
 * was reformatted so its marker no longer matches. */
const LOOSE_MANAGED_REF_RE =
  /<audio\b[^>]*\bid="(?:narration|music)-|<div\b[^>]*\bdata-composition-id="scene-/i;

function countManagedBlocks(html: string): number {
  return (html.match(/<!-- vibe-scene-build: clip refs/g) ?? []).length;
}

function stripManagedBlocks(html: string): string {
  // Global + dotall so EVERY block is removed (a non-greedy `.replace` left
  // accidental duplicates behind).
  return html.replace(/\n? *<!-- vibe-scene-build: clip refs[\s\S]*?<!-- \/vibe-scene-build -->/g, "");
}

function stripLooseManagedRefs(html: string): string {
  let out = html.replace(
    /[ \t]*<audio\b[^>]*\bid="(?:narration|music)-[^"]*"[^>]*>\s*<\/audio>[ \t]*\n?/gi,
    ""
  );
  out = out.replace(
    /[ \t]*<div\b[^>]*\bdata-composition-id="scene-[^"]*"[^>]*>\s*<\/div>[ \t]*\n?/gi,
    ""
  );
  return out;
}

function insertManagedBlock(html: string, block: string): string {
  const rootCloseRe = /(\n\s*<\/div>\s*\n\s*<script[^>]*>[\s\S]*window\.__timelines)/;
  if (rootCloseRe.test(html)) return html.replace(rootCloseRe, `\n${block}\n    $1`);
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${block}\n  </body>`);
  return `${html}\n${block}`;
}

/**
 * The managed `<!-- vibe-scene-build -->` block is the SINGLE source of scene
 * clip refs + narration/music audio. Custom elements (e.g. a `bg-video`,
 * overlay decorations) are left untouched.
 *
 * Fast path: one clean block and no stray managed refs → in-place replace (no
 * churn). Otherwise (zero/duplicate blocks, or stray `scene-*`/`narration-*`/
 * `music-*` refs from a hand-edited root) → strip every managed block AND every
 * stray managed ref, then insert exactly one block. This makes the sync
 * idempotent and structurally unable to double-wire narration audio.
 */
export function applyRootSyncHtml(html: string, expected: ExpectedRootSync): string {
  const withoutBlocks = stripManagedBlocks(html);
  const hasStray = LOOSE_MANAGED_REF_RE.test(withoutBlocks);

  let next: string;
  if (countManagedBlocks(html) === 1 && !hasStray) {
    next = html.replace(rootSyncMarkerRe(), "\n" + expected.block);
  } else {
    next = insertManagedBlock(stripLooseManagedRefs(withoutBlocks), expected.block);
  }
  return setRootDuration(next, expected.totalDurationSec);
}

function canPatchRootSync(html: string): { ok: true } | { ok: false; reason: string } {
  if (!rootOpenTagRe().test(html)) {
    return {
      ok: false,
      reason: 'Root index.html does not contain a repairable element with id="root".',
    };
  }
  if (
    !rootSyncMarkerRe().test(html) &&
    !/<\/body>/i.test(html) &&
    !/window\.__timelines/.test(html)
  ) {
    return {
      ok: false,
      reason: "Root index.html does not contain a safe insertion point for generated clip refs.",
    };
  }
  return { ok: true };
}

function setRootDuration(html: string, totalDuration: number): string {
  return html.replace(rootOpenTagRe(), (full, tag: string, attrs: string) => {
    if (/\sdata-duration="[^"]*"/.test(attrs)) {
      return `<${tag}${attrs.replace(/\sdata-duration="[^"]*"/, ` data-duration="${totalDuration}"`)}>`;
    }
    return `<${tag}${attrs} data-duration="${totalDuration}">`;
  });
}

function readRootDuration(html: string): number | undefined {
  const match = html.match(rootOpenTagRe());
  if (!match) return undefined;
  const attr = match[2].match(/\sdata-duration="([^"]*)"/);
  if (!attr) return undefined;
  const value = Number.parseFloat(attr[1]);
  return Number.isFinite(value) ? value : undefined;
}

function hasExpectedAudioRef(
  html: string,
  ref: {
    beatId: string;
    kind: "narration" | "music";
    src: string;
    start: number;
    duration: number;
    trackIndex: number;
    volume?: number;
  }
): boolean {
  const tag = html.match(
    new RegExp(`<audio\\b[^>]*id="${escapeRegExp(`${ref.kind}-${ref.beatId}`)}"[^>]*>`, "i")
  )?.[0];
  if (!tag) return false;
  const baseMatches =
    tag.includes(`src="${ref.src}"`) &&
    tag.includes(`data-start="${ref.start}"`) &&
    tag.includes(`data-duration="${ref.duration}"`) &&
    tag.includes(`data-track-index="${ref.trackIndex}"`);
  if (!baseMatches) return false;
  return ref.volume === undefined || tag.includes(`data-volume="${ref.volume}"`);
}

async function readBuildReportBeats(projectDir: string): Promise<BuildReportBeat[]> {
  const reportPath = join(projectDir, "build-report.json");
  if (!existsSync(reportPath)) return [];
  try {
    const report = JSON.parse(await readFile(reportPath, "utf-8")) as { beats?: BuildReportBeat[] };
    return Array.isArray(report.beats) ? report.beats : [];
  } catch {
    return [];
  }
}

function firstExisting(projectDir: string, rels: string[]): string | undefined {
  return rels.find((rel) => existsSync(join(projectDir, rel)));
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function rootSyncMarkerRe(): RegExp {
  return /\n? *<!-- vibe-scene-build: clip refs.*?<!-- \/vibe-scene-build -->/s;
}

function rootOpenTagRe(): RegExp {
  return /<([a-z][a-z0-9-]*)([^>]*\bid="root"[^>]*)>/i;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

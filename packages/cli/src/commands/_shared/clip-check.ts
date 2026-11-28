/**
 * @module _shared/clip-check
 *
 * A free check of one generated clip, run by the build the moment the clip
 * lands in its slot: can it be read, does it have a picture, is it about as
 * long as asked, and is it mostly black or barely moving. A long film has
 * dozens of clips; catching a dud here costs one ffmpeg pass instead of a
 * render and a review.
 *
 * The check never fails the build. Remaking a clip is a paid call, so the
 * build reports what it found (on the beat and as next actions) and leaves
 * the decision to whoever runs it.
 */

import {
  BLACK_FRAME_MIN_DURATION_SEC,
  STATIC_FRAME_MIN_DURATION_SEC,
  detectBlackFrames,
  detectStaticFrames,
  ffprobe,
  type TimeRange,
} from "./media-detect.js";

export type ClipIssueCode = "CLIP_UNREADABLE" | "CLIP_NO_VIDEO" | "CLIP_SHORT" | "CLIP_BLACK" | "CLIP_STATIC";

export interface ClipIssue {
  code: ClipIssueCode;
  severity: "error" | "warning";
  message: string;
  timeRange?: TimeRange;
}

export interface ClipCheck {
  /** ISO time of the check. */
  checkedAt: string;
  durationSec?: number;
  issues: ClipIssue[];
}

/** A clip mostly black, or mostly still, is an error; a shorter run is a warning. */
const MOSTLY_BLACK_RATIO = 0.5;
const MOSTLY_STATIC_RATIO = 0.8;
/** Shorter than asked by more than this many seconds and this share is reported. */
const SHORT_MIN_SEC = 1;
const SHORT_RATIO = 0.2;

export async function checkClip(
  path: string,
  opts: { expectedDurationSec?: number } = {},
  now: Date = new Date()
): Promise<ClipCheck> {
  const checkedAt = now.toISOString();
  let info;
  try {
    info = await ffprobe(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { checkedAt, issues: [{ code: "CLIP_UNREADABLE", severity: "error", message: `The clip cannot be read: ${reason}` }] };
  }
  if (!info.streams?.some((stream) => stream.codec_type === "video")) {
    return { checkedAt, issues: [{ code: "CLIP_NO_VIDEO", severity: "error", message: "The clip has no video stream." }] };
  }
  const parsed = Number.parseFloat(info.format?.duration ?? "");
  const durationSec = Number.isFinite(parsed) ? Number(parsed.toFixed(3)) : undefined;
  const issues: ClipIssue[] = [];

  const expected = opts.expectedDurationSec;
  if (durationSec !== undefined && expected !== undefined) {
    const shortBy = expected - durationSec;
    if (shortBy > SHORT_MIN_SEC && shortBy / expected > SHORT_RATIO) {
      issues.push({
        code: "CLIP_SHORT",
        severity: "warning",
        message: `The clip runs ${durationSec.toFixed(2)}s, ${shortBy.toFixed(2)}s short of the ${expected}s asked for; an assembly holds its last frame to fill the beat.`,
      });
    }
  }

  const black = await detectBlackFrames(path);
  for (const range of black) {
    const mostly = durationSec !== undefined && range.duration / durationSec >= MOSTLY_BLACK_RATIO;
    issues.push({
      code: "CLIP_BLACK",
      severity: mostly ? "error" : "warning",
      message: mostly
        ? `The clip is mostly black (${range.duration.toFixed(2)}s from ${range.start.toFixed(2)}s).`
        : `Black for ${range.duration.toFixed(2)}s from ${range.start.toFixed(2)}s (${BLACK_FRAME_MIN_DURATION_SEC}s or more is reported).`,
      timeRange: range,
    });
  }
  // A black run is also still; report it once, as black.
  const still = (await detectStaticFrames(path, durationSec)).filter(
    (range) => !black.some((dark) => overlap(range, dark) >= 0.8 * range.duration)
  );
  for (const range of still) {
    const mostly = durationSec !== undefined && range.duration / durationSec >= MOSTLY_STATIC_RATIO;
    issues.push({
      code: "CLIP_STATIC",
      severity: mostly ? "error" : "warning",
      message: mostly
        ? `The clip barely moves: still for ${range.duration.toFixed(2)}s of ${durationSec?.toFixed(2)}s.`
        : `Still for ${range.duration.toFixed(2)}s from ${range.start.toFixed(2)}s (${STATIC_FRAME_MIN_DURATION_SEC}s or more is reported).`,
      timeRange: range,
    });
  }
  return { checkedAt, ...(durationSec !== undefined ? { durationSec } : {}), issues };
}

function overlap(a: TimeRange, b: TimeRange): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

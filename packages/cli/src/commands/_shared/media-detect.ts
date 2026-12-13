/**
 * @module _shared/media-detect
 *
 * What ffprobe and ffmpeg's black, freeze, and silence detectors say about a
 * media file. Shared by the render review (`vibe inspect render`) and the
 * check a build runs on each clip it receives.
 */

import { execSafe } from "../../utils/exec-safe.js";

export interface TimeRange {
  start: number;
  end: number;
  duration: number;
}

export interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

export interface FfprobeInfo {
  streams?: FfprobeStream[];
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
  };
}

/**
 * How ffprobe and the decode pass open a file: input options placed before
 * the input (the execution contract passes SAFE_INPUT_ARGS, which limit the
 * protocols and demuxers a caller-supplied file may use) and a time limit.
 */
export interface ProbeOptions {
  inputArgs?: readonly string[];
  timeoutMs?: number;
}

/** A black run shorter than this is not reported. */
export const BLACK_FRAME_MIN_DURATION_SEC = 1;
/** A still run shorter than this is not reported. */
export const STATIC_FRAME_MIN_DURATION_SEC = 2;
/** A silence shorter than this is not reported. */
export const LONG_SILENCE_MIN_DURATION_SEC = 2;

export function parseBlackdetectOutput(output: string): TimeRange[] {
  const ranges: TimeRange[] = [];
  const regex =
    /black_start:(-?\d+(?:\.\d+)?)\s+black_end:(-?\d+(?:\.\d+)?)\s+black_duration:(-?\d+(?:\.\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    ranges.push({
      start: Number.parseFloat(match[1]),
      end: Number.parseFloat(match[2]),
      duration: Number.parseFloat(match[3]),
    });
  }
  return ranges;
}

export function parseSilencedetectOutput(output: string): TimeRange[] {
  const starts: number[] = [];
  const ranges: TimeRange[] = [];
  const startRegex = /silence_start:\s*(-?\d+(?:\.\d+)?)/g;
  const endRegex = /silence_end:\s*(-?\d+(?:\.\d+)?)\s+\|\s+silence_duration:\s*(-?\d+(?:\.\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = startRegex.exec(output)) !== null) {
    starts.push(Number.parseFloat(match[1]));
  }
  let index = 0;
  while ((match = endRegex.exec(output)) !== null) {
    if (index >= starts.length) continue;
    ranges.push({
      start: starts[index],
      end: Number.parseFloat(match[1]),
      duration: Number.parseFloat(match[2]),
    });
    index++;
  }
  return ranges;
}

/**
 * Freeze ranges from ffmpeg freezedetect output. A freeze still running at the
 * last frame is logged with a start and no end, so it is closed at
 * `videoDurationSec` when that is known.
 */
export function parseFreezedetectOutput(output: string, videoDurationSec?: number): TimeRange[] {
  const ranges: TimeRange[] = [];
  let start: number | undefined;
  let duration: number | undefined;
  const regex = /lavfi\.freezedetect\.freeze_(start|duration|end):\s*(-?\d+(?:\.\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const key = match[1];
    const value = Number.parseFloat(match[2]);
    if (key === "start") {
      start = value;
      duration = undefined;
      continue;
    }
    if (key === "duration") {
      duration = value;
      continue;
    }
    if (key === "end" && start !== undefined) {
      const end = value;
      ranges.push({
        start,
        end,
        duration: duration ?? Number((end - start).toFixed(3)),
      });
      start = undefined;
      duration = undefined;
    }
  }
  if (start !== undefined && videoDurationSec !== undefined && videoDurationSec > start) {
    ranges.push({ start, end: videoDurationSec, duration: Number((videoDurationSec - start).toFixed(3)) });
  }
  return ranges;
}

export async function ffprobe(videoPath: string, options: ProbeOptions = {}): Promise<FfprobeInfo> {
  const { stdout } = await execSafe(
    "ffprobe",
    [
      "-v",
      "error",
      ...(options.inputArgs ?? []),
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      videoPath,
    ],
    options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {},
  );
  return JSON.parse(stdout) as FfprobeInfo;
}

/**
 * Decode every stream of a file to nowhere and stop at the first error.
 * Returns undefined when it decodes, else FFmpeg's first error line: a
 * file whose container parses but whose streams do not decode fails here.
 */
export async function decodeError(path: string, options: ProbeOptions = {}): Promise<string | undefined> {
  try {
    const { stderr } = await execSafe(
      "ffmpeg",
      ["-hide_banner", "-nostdin", "-v", "error", "-xerror", ...(options.inputArgs ?? []), "-i", path, "-map", "0", "-f", "null", "-"],
      { maxBuffer: 10 * 1024 * 1024, ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}) },
    );
    const first = stderr.split("\n").find((line) => line.trim().length > 0);
    return first?.trim();
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const first = (err.stderr ?? "").split("\n").find((line) => line.trim().length > 0);
    return (first ?? err.message ?? "ffmpeg could not decode the file").trim();
  }
}

export async function detectBlackFrames(videoPath: string): Promise<TimeRange[]> {
  const output = await ffmpegNull(videoPath, [
    "-vf",
    `blackdetect=d=${BLACK_FRAME_MIN_DURATION_SEC}:pic_th=0.98`,
    "-an",
  ]);
  return parseBlackdetectOutput(output);
}

export async function detectLongSilences(videoPath: string): Promise<TimeRange[]> {
  const output = await ffmpegNull(videoPath, [
    "-af",
    `silencedetect=noise=-35dB:d=${LONG_SILENCE_MIN_DURATION_SEC}`,
  ]);
  return parseSilencedetectOutput(output);
}

export async function detectStaticFrames(videoPath: string, videoDurationSec?: number): Promise<TimeRange[]> {
  const output = await ffmpegNull(videoPath, [
    "-vf",
    `freezedetect=n=-60dB:d=${STATIC_FRAME_MIN_DURATION_SEC}`,
    "-an",
  ]);
  return parseFreezedetectOutput(output, videoDurationSec);
}

async function ffmpegNull(input: string, filterArgs: string[]): Promise<string> {
  const { stdout, stderr } = await execSafe(
    "ffmpeg",
    ["-hide_banner", "-i", input, ...filterArgs, "-f", "null", "-"],
    { maxBuffer: 50 * 1024 * 1024 }
  ).catch((err: NodeJS.ErrnoException & { stdout?: string; stderr?: string }) => {
    if (err.stdout !== undefined || err.stderr !== undefined) {
      return { stdout: err.stdout || "", stderr: err.stderr || "" };
    }
    throw err;
  });
  return stdout + stderr;
}

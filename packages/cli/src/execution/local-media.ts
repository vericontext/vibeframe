/**
 * The local media operations: FFmpeg and ffprobe, run with argument arrays
 * (never a shell string). Each throws when the tool fails; the execute path
 * turns that into a failed receipt.
 */

import { execSafe } from "../utils/exec-safe.js";

const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

/** True for outputs that hold one still frame. */
function isStill(mimeType: string | undefined): boolean {
  return Boolean(mimeType?.startsWith("image/"));
}

/** Scale `input` to exactly width x height. */
export async function resizeMedia(input: string, output: string, width: number, height: number, outputMime: string | undefined): Promise<void> {
  const args = ["-y", "-v", "error", "-i", input, "-vf", `scale=${width}:${height},setsar=1`];
  if (isStill(outputMime)) args.push("-frames:v", "1", "-update", "1");
  args.push(output);
  await execSafe("ffmpeg", args, { timeout: FFMPEG_TIMEOUT_MS });
}

/** One frame of `input`, scaled to cover width x height and center-cropped to it. */
export async function thumbnailMedia(input: string, output: string, width: number, height: number, time: number | undefined): Promise<void> {
  const args = ["-y", "-v", "error"];
  if (time !== undefined) args.push("-ss", String(time));
  args.push(
    "-i",
    input,
    "-vf",
    `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`,
    "-frames:v",
    "1",
    "-update",
    "1",
    output,
  );
  await execSafe("ffmpeg", args, { timeout: FFMPEG_TIMEOUT_MS });
}

/** ffprobe's streams and format for `input`. */
export async function probeMedia(input: string): Promise<Record<string, unknown>> {
  const { stdout } = await execSafe("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", input], { timeout: 60000 });
  return JSON.parse(stdout) as Record<string, unknown>;
}

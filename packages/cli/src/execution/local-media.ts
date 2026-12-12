/**
 * The local media operations: FFmpeg and ffprobe, run with argument arrays
 * (never a shell string). Each throws when the tool fails; the execute path
 * turns that into a failed receipt.
 *
 * Every call opens its input with SAFE_INPUT_ARGS: the file protocol only,
 * and only the demuxers for the media types the operations accept. Without
 * them a text file named `.png` can be opened as an HLS or concat playlist
 * that makes FFmpeg read other local files or URLs into the output. The
 * execute path also refuses inputs whose magic bytes are not a supported
 * type, so these flags are the second of two checks.
 * Outputs are written with `-n`: an operation never replaces a file.
 */

import { execSafe } from "../utils/exec-safe.js";

/** Demuxers for the input types detectMime recognizes (image2 is left out: it expands %d sequence patterns). */
const INPUT_FORMATS = ["mov", "mp4", "m4a", "3gp", "3g2", "mj2", "png_pipe", "jpeg_pipe", "webp_pipe", "gif", "matroska", "webm", "wav", "mp3", "aac", "ogg", "flac"];

/** Input options for every FFmpeg and ffprobe call on a caller-supplied file. */
export const SAFE_INPUT_ARGS: readonly string[] = ["-protocol_whitelist", "file", "-format_whitelist", INPUT_FORMATS.join(",")];

const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

/** True for outputs that hold one still frame. */
function isStill(mimeType: string | undefined): boolean {
  return Boolean(mimeType?.startsWith("image/"));
}

/** Scale `input` to exactly width x height. */
export async function resizeMedia(input: string, output: string, width: number, height: number, outputMime: string | undefined): Promise<void> {
  const args = ["-n", "-v", "error", ...SAFE_INPUT_ARGS, "-i", input, "-vf", `scale=${width}:${height},setsar=1`];
  if (isStill(outputMime)) args.push("-frames:v", "1", "-update", "1");
  args.push(output);
  await execSafe("ffmpeg", args, { timeout: FFMPEG_TIMEOUT_MS });
}

/** One frame of `input`, scaled to cover width x height and center-cropped to it. */
export async function thumbnailMedia(input: string, output: string, width: number, height: number, time: number | undefined): Promise<void> {
  const args = ["-n", "-v", "error"];
  if (time !== undefined) args.push("-ss", String(time));
  args.push(...SAFE_INPUT_ARGS);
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

/** Flags that keep an encode free of the encoder's version string and the source's metadata, so the same input gives the same bytes on one FFmpeg build. */
export const BITEXACT_ARGS: readonly string[] = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"];

/** The size an H.264/yuv420p encode of a `width` x `height` picture comes out at: each side rounded down to even, at least 2. */
export function evenSize(width: number, height: number): { width: number; height: number } {
  const even = (side: number) => Math.max(2, side - (side % 2));
  return { width: even(width), height: even(height) };
}

/** H.264 in yuv420p, which needs even dimensions; `scale` gives the size (default: the input's, rounded down to even). */
export function h264Args(scale = "trunc(iw/2)*2:trunc(ih/2)*2"): string[] {
  return ["-vf", `scale=${scale},setsar=1,format=yuv420p`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
}

/** Re-encode the video `input` to H.264 (and AAC, when it has audio) in the container of `output`'s extension. */
export async function transcodeMedia(input: string, output: string): Promise<void> {
  const args = ["-n", "-v", "error", ...SAFE_INPUT_ARGS, "-i", input, "-map", "0:v:0", "-map", "0:a:0?", ...h264Args(), "-c:a", "aac", ...BITEXACT_ARGS, output];
  await execSafe("ffmpeg", args, { timeout: FFMPEG_TIMEOUT_MS });
}

/** ffprobe's streams and format for `input`. */
export async function probeMedia(input: string): Promise<Record<string, unknown>> {
  const { stdout } = await execSafe("ffprobe", ["-v", "error", ...SAFE_INPUT_ARGS, "-show_format", "-show_streams", "-of", "json", input], { timeout: 60000 });
  return JSON.parse(stdout) as Record<string, unknown>;
}

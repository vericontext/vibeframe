/**
 * Write generated image bytes to the path the user or project asked for.
 *
 * Providers do not always return the format the file name implies: newer
 * Gemini image models answer with JPEG even when the caller saves to
 * `.png`. Writing those bytes as-is leaves a JPEG behind a `.png` name,
 * which upload hosts and downstream tools then mislabel. This helper
 * converts with FFmpeg (a required VibeFrame dependency) when the bytes
 * and the extension disagree.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { execSafe } from "./exec-safe.js";
import { confinedTarget, confirmLanded } from "./path-confine.js";

export type ImageFormat = "png" | "jpeg" | "webp";

const EXTENSION_FORMATS: Record<string, ImageFormat> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
};

/** Detect PNG, JPEG, or WebP from the file signature. */
export function detectImageFormat(buffer: Buffer): ImageFormat | undefined {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "webp";
  }
  return undefined;
}

const FORMAT_EXTENSIONS: Record<ImageFormat, string> = { png: ".png", jpeg: ".jpg", webp: ".webp" };

export interface WriteImageOptions {
  /** Create the file or fail with EEXIST: never replace a file or follow a symlink at `path`. */
  exclusive?: boolean;
  /** Refuse (PathEscapeError) unless `path`, symlinks followed, is inside this directory when written. */
  confineTo?: string;
}

/**
 * Convert `buffer` to `wanted` in a private temporary directory, so FFmpeg
 * never writes, or reads a pattern from, the caller's path.
 */
async function convertImage(buffer: Buffer, actual: ImageFormat, wanted: ImageFormat): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "vibe-image-"));
  try {
    const source = join(dir, `source${FORMAT_EXTENSIONS[actual]}`);
    const target = join(dir, `converted${FORMAT_EXTENSIONS[wanted]}`);
    await writeFile(source, buffer, { flag: "wx" });
    await execSafe("ffmpeg", ["-n", "-loglevel", "error", "-i", source, "-frames:v", "1", target]);
    return await readFile(target);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Write `buffer` to `path`, converting it first when its format does not
 * match the path's extension. Unknown formats or extensions are written
 * unchanged. Only the final write touches `path`.
 */
export async function writeImageFile(path: string, buffer: Buffer, options: WriteImageOptions = {}): Promise<void> {
  const wanted = EXTENSION_FORMATS[extname(path).toLowerCase()];
  const actual = detectImageFormat(buffer);
  const bytes = wanted && actual && wanted !== actual ? await convertImage(buffer, actual, wanted) : buffer;
  if (options.confineTo === undefined) {
    await writeFile(path, bytes, { flag: options.exclusive ? "wx" : "w" });
    return;
  }
  const target = confinedTarget(path, options.confineTo);
  await writeFile(target, bytes, { flag: options.exclusive ? "wx" : "w" });
  await confirmLanded(target, options.confineTo);
}

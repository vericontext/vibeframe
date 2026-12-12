/**
 * Artifact records and technical validation.
 *
 * An artifact is a file an execution read or wrote, by content hash (sha256,
 * the take record's algorithm, via hashFile). Its MIME type comes from the
 * file's magic bytes, never its name, so a JPEG saved as `.png` is caught.
 * Image dimensions come from the PNG, JPEG, or GIF header; other formats
 * and video are probed with ffprobe.
 */

import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";

import { hashFile } from "../takes/take.js";
import { commandExists, execSafe } from "../utils/exec-safe.js";
import type { Artifact, ArtifactMediaType, ValidationCheck } from "./contract.js";
import { SAFE_INPUT_ARGS } from "./local-media.js";

/** The MIME type each supported output extension promises. */
export const EXTENSION_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

export function mimeForExtension(path: string): string | undefined {
  return EXTENSION_MIME[extname(path).toLowerCase()];
}

const UNKNOWN_MIME = "application/octet-stream";

/** The MIME type a file's leading bytes identify, or application/octet-stream. */
export function detectMime(head: Buffer): string {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF") {
    const form = head.toString("ascii", 8, 12);
    if (form === "WEBP") return "image/webp";
    if (form === "WAVE") return "audio/wav";
  }
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString("ascii", 0, 6))) return "image/gif";
  if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") {
    const brand = head.toString("ascii", 8, 12);
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    return "video/mp4";
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video/x-matroska";
  if (head.length >= 4 && head.toString("ascii", 0, 4) === "OggS") return "audio/ogg";
  if (head.length >= 4 && head.toString("ascii", 0, 4) === "fLaC") return "audio/flac";
  if (head.length >= 3 && head.toString("ascii", 0, 3) === "ID3") return "audio/mpeg";
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return "audio/mpeg";
  return UNKNOWN_MIME;
}

export function mediaTypeOf(mime: string): ArtifactMediaType {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "other";
}

/** Width and height from a PNG, JPEG, or GIF header, or undefined. */
export function headerDimensions(bytes: Buffer, mime: string): { width: number; height: number } | undefined {
  if (mime === "image/png" && bytes.length >= 24 && bytes.toString("ascii", 12, 16) === "IHDR") {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === "image/gif" && bytes.length >= 10) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (mime === "image/jpeg") {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return undefined;
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      // SOF0..SOF15 carry the frame size; C4 (DHT), C8 (JPG), and CC (DAC) do not.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
      }
      offset += 2 + bytes.readUInt16BE(offset + 2);
    }
  }
  return undefined;
}

/** The first video stream's size per ffprobe, or undefined when it has none or ffprobe is missing. */
export async function probeDimensions(path: string): Promise<{ width: number; height: number } | undefined> {
  if (!commandExists("ffprobe")) return undefined;
  try {
    const { stdout } = await execSafe("ffprobe", ["-v", "error", ...SAFE_INPUT_ARGS, "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", path], { timeout: 30000 });
    const stream = (JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number }> }).streams?.[0];
    return stream?.width && stream.height ? { width: stream.width, height: stream.height } : undefined;
  } catch {
    return undefined;
  }
}

/** The leading bytes of a file, enough to identify it and read an image header. */
async function readHead(path: string, length = 64 * 1024): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The MIME type of a file on disk, by its magic bytes. */
export async function detectFileMime(path: string): Promise<string> {
  return detectMime(await readHead(path, 16));
}

/** The artifact record of a file: hash, size, detected type, and dimensions for images and video. */
export async function artifactFor(path: string, role: Artifact["role"]): Promise<Artifact> {
  const file = await hashFile(path);
  const head = await readHead(path);
  const mimeType = detectMime(head);
  const mediaType = mediaTypeOf(mimeType);
  let size: { width: number; height: number } | undefined;
  if (mediaType === "image") size = headerDimensions(head, mimeType) ?? (await probeDimensions(path));
  else if (mediaType === "video") size = await probeDimensions(path);
  return {
    role,
    path: file.path,
    hash: { algorithm: "sha256", value: file.sha256 },
    bytes: file.bytes,
    mediaType,
    mimeType,
    ...(size ? { width: size.width, height: size.height } : {}),
  };
}

export interface ExpectedOutput {
  path: string;
  /** The MIME type the output's extension or the operation promises. */
  mimeType?: string;
  width?: number;
  height?: number;
}

/**
 * Check one output: it exists, its bytes are the promised type, and its
 * size is the requested one. Returns the checks and, when the file exists,
 * its artifact record.
 */
export async function validateOutput(expected: ExpectedOutput): Promise<{ checks: ValidationCheck[]; artifact?: Artifact }> {
  if (!existsSync(expected.path)) {
    return { checks: [{ name: "exists", status: "failed", expected: expected.path }] };
  }
  const artifact = await artifactFor(expected.path, "output");
  const checks: ValidationCheck[] = [{ name: "exists", status: "passed" }];
  if (expected.mimeType) {
    checks.push({
      name: "mime",
      status: artifact.mimeType === expected.mimeType ? "passed" : "failed",
      expected: expected.mimeType,
      actual: artifact.mimeType,
    });
  }
  if (expected.width !== undefined && expected.height !== undefined) {
    const actual = artifact.width !== undefined && artifact.height !== undefined ? `${artifact.width}x${artifact.height}` : "unknown";
    const wanted = `${expected.width}x${expected.height}`;
    checks.push({ name: "dimensions", status: actual === wanted ? "passed" : "failed", expected: wanted, actual });
  }
  return { checks, artifact };
}

/**
 * The mock video provider of video.generate: a short clip of the request's
 * image held still, encoded locally with FFmpeg. It calls no provider,
 * needs no key, and costs nothing, so a workflow can run image-to-video
 * end to end offline. The prompt and seed are recorded on the receipt's
 * request but do not change the pixels: the clip is a function of the
 * image, its size, and the duration, and the encode carries no metadata or
 * encoder version, so the same request gives the same bytes on one FFmpeg
 * build.
 *
 * FFmpeg runs with an argument array (never a shell string), reads the
 * image through SAFE_INPUT_ARGS, and writes with `-n`: it never replaces a
 * file.
 */

import { execSafe } from "../utils/exec-safe.js";
import { BITEXACT_ARGS, SAFE_INPUT_ARGS, h264Args } from "./local-media.js";

/** The clip length when the request names none, in seconds: enough to be a video, short enough to stay cheap. */
export const MOCK_VIDEO_DEFAULT_DURATION_SEC = 2;
/** Frames per second of a mock clip. */
export const MOCK_VIDEO_FPS = 24;

export interface MockVideoRequest {
  /** Absolute path of the image to hold. */
  image: string;
  /** Absolute path of the clip to write (.mp4 or .mov); must not exist. */
  output: string;
  /** Seconds. */
  duration: number;
  /** The clip size (evenSize of the image's), when the image's size is known. */
  size?: { width: number; height: number };
}

/** Write a `duration`-second H.264/yuv420p clip of `image` held still. */
export async function renderMockVideo(request: MockVideoRequest): Promise<void> {
  const scale = request.size ? `${request.size.width}:${request.size.height}` : undefined;
  const args = [
    "-n",
    "-v",
    "error",
    ...SAFE_INPUT_ARGS,
    // The image's stored pixels, as its header sizes them: no EXIF rotation.
    "-noautorotate",
    "-loop",
    "1",
    "-i",
    request.image,
    "-t",
    String(request.duration),
    "-r",
    String(MOCK_VIDEO_FPS),
    ...h264Args(scale),
    ...BITEXACT_ARGS,
    request.output,
  ];
  await execSafe("ffmpeg", args, { timeout: 5 * 60 * 1000 });
}

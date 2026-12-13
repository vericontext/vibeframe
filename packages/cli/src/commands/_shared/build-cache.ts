import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type BuildAssetKind =
  | "narration"
  | "backdrop"
  | "character"
  | "keyframe"
  | "video"
  | "music";

export interface CacheAssetDescriptor {
  key: string;
  path: string;
  ext: string;
}

export function cacheAssetDescriptor(
  kind: BuildAssetKind,
  parts: Record<string, unknown>
): CacheAssetDescriptor {
  const ext = String(parts.ext ?? "bin");
  const key = createHash("sha256")
    .update(JSON.stringify({ kind, ...parts }))
    .digest("hex");
  return {
    key,
    ext,
    path: `.vibeframe/cache/assets/${kind}-${key}.${ext}`,
  };
}

export function narrationCacheDescriptor(opts: {
  beatId: string;
  cue: string;
  provider: string;
  voice?: unknown;
  ext: "mp3" | "wav";
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("narration", {
    beatId: opts.beatId,
    cue: opts.cue,
    provider: opts.provider,
    voice: opts.voice,
    ext: opts.ext,
  });
}

export function backdropCacheDescriptor(opts: {
  beatId: string;
  cue: string;
  provider: string;
  quality: "standard" | "hd";
  size: string;
  ratio?: string;
  /** Provider-specific image model override — switching models re-keys the asset. */
  model?: string;
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("backdrop", {
    beatId: opts.beatId,
    cue: opts.cue,
    provider: opts.provider,
    model: opts.model,
    quality: opts.quality,
    size: opts.size,
    ratio: opts.ratio,
    ext: "png",
  });
}

export function characterCacheDescriptor(opts: {
  name: string;
  cue: string;
  provider: string;
  quality: "standard" | "hd";
  size: string;
  /** Provider-specific image model override — switching models re-keys the asset. */
  model?: string;
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("character", {
    name: opts.name,
    cue: opts.cue,
    provider: opts.provider,
    model: opts.model,
    quality: opts.quality,
    size: opts.size,
    ext: "png",
  });
}

export function keyframeCacheDescriptor(opts: {
  beatId: string;
  cue: string;
  provider: string;
  quality: "standard" | "hd";
  size: string;
  ratio?: string;
  /** Character sheet paths used as edit references — changing them re-keys the keyframe. */
  characters?: string[];
  /** Provider-specific image model override — switching models re-keys the asset. */
  model?: string;
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("keyframe", {
    beatId: opts.beatId,
    cue: opts.cue,
    model: opts.model,
    provider: opts.provider,
    quality: opts.quality,
    size: opts.size,
    ratio: opts.ratio,
    characters: opts.characters && opts.characters.length > 0 ? opts.characters : undefined,
    ext: "png",
  });
}

export function imageRatioForSize(size: string | undefined): string {
  switch (size) {
    case "1024x1024":
      return "1:1";
    case "1024x1536":
      return "2:3";
    case "1536x1024":
      return "3:2";
    default:
      return "16:9";
  }
}

export function videoCacheDescriptor(opts: {
  beatId: string;
  cue: string;
  provider: string;
  duration: number | undefined;
  /** Character reference image paths — changing them must invalidate the clip. */
  characters?: string[];
  /**
   * Keyframe prompt for image-to-video mode — changing the keyframe must
   * invalidate the clip. Omitted for text/reference-to-video clips.
   */
  keyframe?: string;
  /**
   * The keyframe still's content hash: a different still with the same
   * prompt (a promoted take, a regenerated image) is a different clip.
   */
  keyframeSha256?: string;
  /** The clip's aspect ratio. Default 16:9. */
  ratio?: VideoAspectRatio;
  /** A model other than the provider's default (catalog ID). */
  model?: string;
  /** A resolution asked for (`480p`); none means the provider's default. */
  resolution?: string;
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("video", {
    beatId: opts.beatId,
    cue: opts.cue,
    provider: opts.provider,
    duration: normalizeVideoDuration(opts.duration),
    ratio: opts.ratio ?? "16:9",
    // Omit when empty so existing (character-less) clips keep their cache key.
    characters: opts.characters && opts.characters.length > 0 ? opts.characters : undefined,
    // Omit when absent so existing (non-keyframe) clips keep their cache key.
    keyframe: opts.keyframe || undefined,
    keyframeSha256: opts.keyframeSha256,
    model: opts.model,
    resolution: opts.resolution,
    ext: "mp4",
  });
}

/**
 * A keyframe's cache key, and the key a build wrote when keyframes were asked
 * for the ratio of the still size (3:2 for 1536x1024) instead of the clip's.
 * A slot whose metadata has that older key is kept, so its clip is not paid
 * for again; `--force keyframe` makes it at the clip's ratio.
 */
export function keyframeCacheKeys(
  opts: Parameters<typeof keyframeCacheDescriptor>[0] & { ratio: string }
): { descriptor: CacheAssetDescriptor; legacyKey?: string } {
  const descriptor = keyframeCacheDescriptor(opts);
  const sizeRatio = imageRatioForSize(opts.size);
  if (sizeRatio === opts.ratio) return { descriptor };
  return { descriptor, legacyKey: keyframeCacheDescriptor({ ...opts, ratio: sizeRatio }).key };
}

/**
 * A keyframe clip's cache key, and the key a build wrote before clips were
 * tied to their keyframe's bytes (prompt only). A slot whose metadata has
 * that older key is kept: it was made from whatever still was there then.
 */
export function videoCacheKeys(
  opts: Parameters<typeof videoCacheDescriptor>[0]
): { descriptor: CacheAssetDescriptor; legacyKey?: string } {
  const descriptor = videoCacheDescriptor(opts);
  if (!opts.keyframeSha256) return { descriptor };
  return { descriptor, legacyKey: videoCacheDescriptor({ ...opts, keyframeSha256: undefined }).key };
}

/** The ratios every build video provider accepts. */
export type VideoAspectRatio = "16:9" | "9:16" | "1:1";

/**
 * The clip ratio for a project aspect. 4:5 has no provider-wide ratio, so it
 * is generated 9:16 (the portrait ratio every provider takes) and cropped.
 */
export function videoAspectRatio(aspect: string | undefined): VideoAspectRatio {
  if (aspect === "9:16" || aspect === "4:5") return "9:16";
  if (aspect === "1:1") return "1:1";
  return "16:9";
}

/** The still size that matches a project aspect. */
export function defaultImageSize(aspect: string | undefined): "1024x1024" | "1536x1024" | "1024x1536" {
  if (aspect === "9:16" || aspect === "4:5") return "1024x1536";
  if (aspect === "1:1") return "1024x1024";
  return "1536x1024";
}

/** The content hash of a beat's keyframe still, when it is on disk. */
export function keyframeSha256(projectDir: string, beatId: string): string | undefined {
  const path = join(projectDir, `assets/keyframe-${beatId}.png`);
  if (!existsSync(path)) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function musicCacheDescriptor(opts: {
  beatId: string;
  cue: string;
  provider: string;
  duration: number | undefined;
}): CacheAssetDescriptor {
  return cacheAssetDescriptor("music", {
    beatId: opts.beatId,
    cue: opts.cue,
    provider: opts.provider,
    duration: normalizeMusicDuration(opts.duration),
    ext: "mp3",
  });
}

export function normalizeVideoDuration(duration: number | undefined): number {
  if (!duration || !Number.isFinite(duration)) return 5;
  return Math.max(1, Math.min(15, Math.round(duration)));
}

export function normalizeMusicDuration(duration: number | undefined): number {
  if (!duration || !Number.isFinite(duration)) return 8;
  return Math.max(1, Math.min(600, Math.round(duration)));
}

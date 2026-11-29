/**
 * @module _shared/build-force
 *
 * What `--force` remakes. Bare, it remakes every asset of the selected
 * beats. With a list it remakes only those kinds: `--force video` makes a
 * new take of each clip from the keyframe already in its slot, without
 * paying for new narration, stills, or music, and without changing the
 * keyframe the clip is keyed to.
 */

export const FORCEABLE_ASSETS = ["narration", "backdrop", "keyframe", "video", "music", "character"] as const;
export type ForceableAsset = (typeof FORCEABLE_ASSETS)[number];

/** `true` remakes everything; a list remakes those kinds. */
export type BuildForce = boolean | readonly ForceableAsset[];

/** Whether `force` remakes `kind`. */
export function forces(force: BuildForce | undefined, kind: ForceableAsset): boolean {
  return force === true || (Array.isArray(force) && force.includes(kind));
}

/**
 * A `--force` value from the command line: `true` (bare flag) or a
 * comma-separated list of asset kinds. Throws on an unknown kind.
 */
export function parseForce(value: unknown): BuildForce {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  const kinds = String(value)
    .split(",")
    .map((kind) => kind.trim().toLowerCase())
    .filter(Boolean);
  const unknown = kinds.filter((kind) => !(FORCEABLE_ASSETS as readonly string[]).includes(kind));
  if (unknown.length > 0) {
    throw new Error(`Unknown asset for --force: ${unknown.join(", ")}. Use ${FORCEABLE_ASSETS.join(", ")}, or --force alone for all.`);
  }
  return kinds.length === 0 ? true : (kinds as ForceableAsset[]);
}

export const FORCE_HELP =
  "Remake assets that already exist: alone for all of them, or a list such as video or keyframe,video";

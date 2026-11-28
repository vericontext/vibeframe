/**
 * @module _shared/beat-selection
 *
 * Which beats a `--beat` value names. A long film is built and upgraded a
 * few beats at a time, so the value is a list: beat ids separated by
 * commas, each one an id or a range `first..last` in storyboard order (an
 * open end runs to the start or the end of the storyboard).
 *
 *     hook               one beat
 *     hook,close         two beats
 *     b3..b10            b3 through b10
 *     b40..              b40 to the last beat
 *     hook,b3..b5,close  any mix
 *
 * The selected beats come back in storyboard order, each once.
 */

export interface BeatSelection<T> {
  beats: T[];
  /** Set when the value names a beat that does not exist or a backwards range. */
  error?: string;
}

/** The beats `selection` names; every beat when it is undefined or blank. */
export function selectBeats<T extends { id: string }>(beats: readonly T[], selection: string | undefined): BeatSelection<T> {
  const value = selection?.trim();
  if (!value) return { beats: [...beats] };

  const index = new Map(beats.map((beat, i) => [beat.id, i]));
  const available = `Available: ${beats.map((beat) => beat.id).join(", ")}`;
  const position = (id: string): number | string =>
    index.get(id) ?? `Beat "${id}" not found. ${available}`;

  const chosen = new Set<number>();
  for (const part of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const range = part.split("..");
    if (range.length > 2) return { beats: [], error: `Invalid beat range "${part}". Use first..last.` };
    if (range.length === 1) {
      const at = position(part);
      if (typeof at === "string") return { beats: [], error: at };
      chosen.add(at);
      continue;
    }
    const [from, to] = range.map((end) => end.trim());
    const start = from ? position(from) : 0;
    const end = to ? position(to) : beats.length - 1;
    if (typeof start === "string") return { beats: [], error: start };
    if (typeof end === "string") return { beats: [], error: end };
    if (start > end) return { beats: [], error: `Beat range "${part}" runs backwards: ${from} comes after ${to} in the storyboard.` };
    for (let i = start; i <= end; i++) chosen.add(i);
  }
  return { beats: [...chosen].sort((a, b) => a - b).map((i) => beats[i]) };
}

/** The help text for a `--beat` option that takes a selection. */
export const BEAT_SELECTION_HELP =
  "Beats to work on: ids separated by commas, or a range first..last in storyboard order (e.g. hook,b3..b5)";

import { Film, LayoutGrid, PlayCircle } from "lucide-react";

/**
 * Served from this site, not from a GitHub release: GitHub sends release
 * assets as `application/octet-stream` with `Content-Disposition:
 * attachment`, and Safari refuses to play that in a <video> element. Vercel
 * serves `public/` as `video/mp4` with range requests.
 *
 * The film is the 1080p cut re-encoded for the web; its clips are 784p, so
 * 720p loses nothing:
 *   ffmpeg -i paper-boat-final.mp4 -vf scale=1280:720:flags=lanczos -c:v libx264 \
 *     -preset slow -crf 25 -pix_fmt yuv420p -movflags +faststart -c:a copy \
 *     apps/web/public/media/vibeframe-paper-boat.mp4
 * The project that made it is in docs/examples/paper-boat.
 */
export const FLAGSHIP_VIDEO = "/media/vibeframe-paper-boat.mp4";

/** Frame at t=24.5s, in the harbor. The cut opens on a fade from black, so the card needs a poster. */
const FLAGSHIP_POSTER = "/paper-boat-poster.jpg";

/**
 * `vibe take sheet --beat swell` for the same film: one row per take, three
 * frames each, the take in the slot outlined in green.
 */
const SWELL_SHEET = "/paper-boat-swell-takes.jpg";

const SWELL_TAKES = [
  { take: "Draft", settings: "Grok 1.5 Lite, 480p", cost: "$0.11", note: "first try" },
  { take: "Draft", settings: "Grok 1.5 Lite, 480p", cost: "$0.11", note: "second try, same keyframe" },
  { take: "Final", settings: "Grok 1.5, 720p", cost: "$0.71", note: "the boat leaps out of the water; not used" },
  { take: "Final", settings: "Grok 1.5, 720p", cost: "$0.71", note: "cue revised to stay on the swell; in the film" },
];

/** The finished film, and how one of its shots was chosen. */
export function DemoShowcase() {
  return (
    <div className="grid gap-6">
      <FlagshipCard />
      <TakeSheetCard />
    </div>
  );
}

function FlagshipCard() {
  return (
    <article className="overflow-hidden rounded-xl border border-border/60 bg-secondary/35 shadow-xl">
      <div className="relative bg-black">
        <video
          src={FLAGSHIP_VIDEO}
          poster={FLAGSHIP_POSTER}
          controls
          playsInline
          preload="metadata"
          className="aspect-video w-full bg-black object-contain"
        />
        <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2 rounded-full border border-white/15 bg-black/55 px-3 py-1 text-xs font-medium text-white/85 backdrop-blur">
          <Film className="w-3.5 h-3.5" />
          Generated film, with sound
        </div>
      </div>
      <div className="p-5">
        <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-primary/25 bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
          <PlayCircle className="w-4 h-4" />
          Eight shots, one paper boat
        </div>
        <h3 className="text-xl font-semibold text-foreground">The Paper Boat</h3>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          A paper boat leaves a rainy window sill and rides the water to the open sea at dawn. A
          character sheet keeps the boat the same in all eight stills. Every shot was drafted twice
          at Grok&apos;s cheapest tier, then made once at the final tier, and one was made again after
          review. <code>vibe assemble</code> cut the clips over two narrated lines and a generated
          score.
        </p>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          It cost $8.57 by the take record: $6.39 for the final clips, $1.76 for sixteen drafts,
          $0.31 for the stills, $0.11 for the score, and half a cent for the narration.
        </p>
      </div>
    </article>
  );
}

function TakeSheetCard() {
  return (
    <article className="overflow-hidden rounded-xl border border-border/60 bg-secondary/35 shadow-xl md:grid md:grid-cols-[1fr_1fr]">
      <div className="bg-black p-3 flex items-center justify-center">
        <img
          src={SWELL_SHEET}
          width={984}
          height={752}
          alt="Four takes of the swell shot, three frames each: two drafts, a final where the boat leaps out of the water, and the final used in the film, outlined in green"
          className="h-auto w-full"
          loading="lazy"
        />
      </div>
      <div className="p-5">
        <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-primary/25 bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
          <LayoutGrid className="w-4 h-4" />
          One shot, four takes
        </div>
        <h3 className="text-xl font-semibold text-foreground">Draft cheap, look, then finish</h3>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          <code>vibe take sheet</code> lays every take of a shot side by side. These are the takes of
          the seventh shot, top to bottom:
        </p>
        <ol className="mt-3 space-y-1.5 text-sm text-muted-foreground">
          {SWELL_TAKES.map((row, i) => (
            <li key={i} className="flex gap-2">
              <span className="w-4 shrink-0 text-right font-mono text-xs leading-6 text-foreground/70">{i + 1}</span>
              <span className="leading-6">
                <span className="text-foreground">{row.take}</span>, {row.settings}, {row.cost}: {row.note}
              </span>
            </li>
          ))}
        </ol>
        <pre className="mt-4 overflow-x-auto rounded-lg border border-border/50 bg-background/60 p-3 text-xs text-muted-foreground">
          <code>
            {"vibe build film --tier draft\n"}
            {"vibe take sheet --beat swell\n"}
            {"vibe build film --tier final --max-cost 7.5"}
          </code>
        </pre>
      </div>
    </article>
  );
}

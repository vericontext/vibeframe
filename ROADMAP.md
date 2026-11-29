# VibeFrame Roadmap

This is a short public roadmap, not a release log.
Shipped work is in [CHANGELOG.md](CHANGELOG.md); bugs and feature requests belong in GitHub Issues.

## Now: longer films within a budget

- Continuity across many shots: one look every shot shares, and characters that stay the same from the first scene to the last.
- A finished cut from `vibe assemble`: loudness brought to a delivery target, with the music, narration, and clip sound mixed in one step.
- Stills made at the project's aspect ratio, so 16:9 clips are not cropped from 3:2 frames.
- A five-minute short made end to end with the CLI, to test all of the above.

## Next

- Clearer render diagnostics for Chrome, FFmpeg, and Hyperframes failures.
- More local, free fallbacks where a provider is optional.
- Public extension points for third-party providers.

## Later

- Server-side rendering for large jobs.

## Recently shipped

- A record of every paid generation (`vibe take`), with spend totals, promotion of an earlier take, and extend and edit through the provider session.
- Draft and final video tiers, so every shot can be drafted cheaply and only the chosen ones finished.
- `--beat` lists and ranges, contact sheets of takes (`vibe take sheet`), and a free check of every clip a build receives.
- A running cost cap for builds, and `--video-wait 0` to submit every clip and collect them on a later run without paying again.
- Narration timing passed into scene composition, from a word-level transcript of each beat.

## Not Planned

- A separate chat UI as the primary product.
  VibeFrame stays CLI-first and agent-friendly.
- Replacing Hyperframes as the browser scene renderer.
  VibeFrame builds around that layer instead of competing with it.

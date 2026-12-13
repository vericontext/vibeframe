# The Paper Boat

An earlier showcase: a 36-second film made with the CLI ([watch it](https://vibeframe.ai/media/vibeframe-paper-boat.mp4)).
A paper boat leaves a rainy window sill and rides the water to the open sea at dawn, in eight five-second shots with two narrated lines and a generated score.

It needs `XAI_API_KEY` (clips), `GOOGLE_API_KEY` (stills), and `ELEVENLABS_API_KEY` (narration and score).
Generated clips differ from run to run, so a rebuild gives a film like this one, not the same frames.

## Files

- `STORYBOARD.md` holds the providers, the boat's character sheet prompt, and the look every shot shares.
- `scenes/01-fold.md` to `scenes/08-sea.md` hold one shot each: a `keyframe` still prompt, a `video` motion prompt, and `characters: [boat]`.
  The first and last scenes also carry a `narration` line.
- `vibe.config.json` sets the stills to Gemini, the draft tier to Grok 1.5 Lite at 480p, the final tier to Grok 1.5 at 720p, and a $20 cost cap.

To use them, make a project with `vibe init paper-boat --ratio 16:9`, delete its starter scenes, and copy these files over it.

## How it was made

Every paid step was priced with `--dry-run` first.
The costs are what `vibe take log` recorded for each step.

```bash
# Stills: the boat's character sheet and a keyframe per shot, each edited from the sheet. $0.31
vibe build paper-boat --stage assets --skip-video --skip-narration --skip-music --max-cost 1

# Drafts: every shot at the draft tier, twice, from the same keyframes. $0.88 + $0.88
vibe build paper-boat --stage assets --tier draft --skip-narration --skip-music --max-cost 2
vibe build paper-boat --stage assets --tier draft --skip-narration --skip-music --force video --max-cost 1.2
vibe take sheet --project paper-boat

# Final: every shot at the final tier, and the two narrated lines. $5.69
vibe build paper-boat --stage assets --tier final --skip-music --max-cost 7.5
```

All eight final clips passed the build's clip check, but in one of them (`swell`) the boat leaped out of the water.
Its `video` cue was revised to keep the boat on the swell, which remade only that clip at the final tier:

```bash
vibe build paper-boat --stage assets --tier final --skip-music --beat swell --max-cost 1   # $0.71
```

The score is one 44-second track, made outside the build so it runs under the whole film:

```bash
vibe generate music "Gentle, hopeful solo piano with soft warm strings, slow tempo, sparse and cinematic, a quiet beginning that opens up gradually and resolves softly at the end, no drums, no vocals" \
  -d 44 -o paper-boat/assets/music.mp3   # $0.11
```

The cut is free and local:

```bash
vibe assemble paper-boat --footage --finish --transition 0.6 --fade 0.8 --music-volume 0.5 -o renders/paper-boat.mp4
vibe inspect render paper-boat --video paper-boat/renders/paper-boat.mp4 --cheap
```

`--finish` adds a vignette and film grain.
The published file was then brought to -16 LUFS with FFmpeg's two-pass `loudnorm` and encoded at 720p, since the clips are 784 pixels tall.

Total: $8.57, of which $6.39 is the final clips, $1.76 the sixteen drafts, $0.31 the stills, $0.11 the score, and $0.005 the narration.

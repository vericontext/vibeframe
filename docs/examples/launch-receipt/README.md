# The Receipt

The project behind the 34-second launch film on [vibeframe.ai](https://vibeframe.ai) and at the top of the README.
An agent is told to make a short launch film under `--max-cost 5`; Pip, a small tin robot director, shoots four shots on a miniature set, each labeled with its model, take, and price, while a budget bar fills toward the ceiling; the film ends on the receipt `vibe take log` printed.

[Watch it with sound](https://vibeframe.ai/media/vibeframe-receipt.mp4).

It needs `GOOGLE_API_KEY` (stills), `XAI_API_KEY` (clips), and `ELEVENLABS_API_KEY` (music).
Generated clips differ from run to run, so a rebuild gives a film like this one, not the same frames.

## Files

- `STORYBOARD.md` holds the providers, Pip's character sheet prompt, and the look every shot shares.
- `scenes/01-ask.md` to `scenes/07-receipt.md` hold one beat each: three text beats (the ask, the price, the receipt) and four generated shots with a `keyframe` still prompt and a `video` motion prompt.
- `vibe.config.json` sets stills to Gemini, the draft tier to Grok 1.5 Lite at 480p, the final tier to Grok 1.5 at 720p, and a $5 cost cap.
- [`DESIGN.md`](DESIGN.md) is the palette, type, and motion contract the scenes follow.
- `film-data.json` holds every number shown on screen, taken from the saved dry runs and from `vibe take list --json` and `vibe take log --json`.
- `make-scenes.py` writes `compositions/scene-*.html` from `film-data.json`, so no figure in the film is typed by hand; `compositions/` is its output.

To use them, make a project with `vibe init launch --ratio 16:9`, delete its starter scenes, and copy these files over it.

## How it was made

Every paid step was priced with `--dry-run` first, and every cost below is what `vibe take log` recorded.

```bash
# The price, before anything is spent. The first is refused; it is the film's second beat.
vibe build launch --stage assets --video-provider seedance --dry-run --max-cost 5 --json   # $6.21: COST_CAP_EXCEEDED
vibe build launch --stage assets --tier draft --dry-run --max-cost 5 --json                # $0.57

# Stills: Pip's character sheet and a keyframe per shot, each edited from the sheet. $0.17
vibe build launch --stage assets --skip-video --skip-narration --skip-music --max-cost 1
# Two stills made again after review (garbled shop signs; Pip facing the camera). $0.068
vibe build launch --stage assets --skip-video --skip-narration --skip-music --beat slate,premiere --max-cost 1

# Drafts: every shot at the draft tier, twice, from the same keyframes. $0.44 + $0.44
vibe build launch --stage assets --tier draft --skip-narration --skip-music --max-cost 1
vibe build launch --stage assets --tier draft --skip-narration --skip-music --force video --max-cost 1
vibe take sheet --project launch

# Finals: every shot at the final tier. $2.84
vibe build launch --stage assets --tier final --skip-narration --skip-music --max-cost 3.2

# Music, made inside the project so its take is recorded there. $0.085
vibe generate music "Warm, playful, slightly whimsical instrumental: plucked strings, soft marimba, brushed snare, a light clockwork rhythm like a tiny film set coming to life; builds gently, resolves with a soft final chord at the end. No vocals." \
  -d 34 -o assets/music.mp3
```

The scenes and the render are free and local:

```bash
python3 make-scenes.py                         # compositions/ from film-data.json
vibe build launch --stage sync --json          # root index.html; fails on any lint error
vibe scene lint launch
vibe render launch -o renders/receipt-silent.mp4
vibe inspect render launch --video launch/renders/receipt.mp4 --cheap   # pass, after the music below
```

The split screen in the third shot plays the two drafts of that shot next to its final; their files were copied from the take store (`.vibeframe/media/<sha256>.mp4`, found with `vibe take show <take id>`) to `media/takes-draft-1.mp4`, `media/takes-draft-2.mp4`, and `media/takes-final.mp4`.

A scene project's `music:` cue belongs to one beat, so the score was laid under the whole film with FFmpeg instead, faded and brought to -16 LUFS:

```bash
ffmpeg -i renders/receipt-silent.mp4 -i assets/music.mp3 \
  -filter_complex "[1:a]atrim=0:34,afade=t=in:d=0.5,afade=t=out:st=32:d=2,loudnorm=I=-16:TP=-1.5:LRA=11[a]" \
  -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -shortest renders/receipt.mp4
```

Total: $4.043 against the $5.00 ceiling: $2.840 for the four final clips, $0.880 for eight drafts, $0.238 for seven stills, and $0.085 for the music.

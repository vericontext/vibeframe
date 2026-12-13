---
type: Design
name: The Receipt
colors:
  primary: "#F3ECE2"
  ground: "#0D0B09"
  accent: "#F0A04B"
---

# The Receipt - Design

## Style

**Mood:** a quiet, exact production log laid over a warm handmade film set. The footage is the warmth; the overlays are cool, precise, and small.

## Palette

- `#0D0B09` - ground (warm black) for text-only scenes and overlay panels at 72% opacity
- `#F3ECE2` - primary text (paper)
- `#9C9389` - secondary text and labels
- `#F0A04B` - accent: the ceiling flag, the budget bar fill
- `#F0524F` - refusal (`COST_CAP_EXCEEDED`) only
- `#4CC38A` - under the ceiling, the chosen take

## Typography

Inter for words (600 for headlines, 400 for labels). A monospace stack (`ui-monospace, "SF Mono", Menlo, monospace`) for commands, take ids, and money. Money always has a `$` and the precision the record has.

## Composition

Generated shots fill the frame. Overlays sit in the lower third: a shot label at bottom left and a full-width budget bar along the bottom edge, with the $5.00 ceiling marked at its right end. Text-only scenes center one card on the ground color.

## Motion

Precise, not bouncy: `power2.out` for entries of 0.4-0.6 s, values count up, the bar fills over about 1 s. Text enters and then holds still; only media layers drift.

## Transition

Hard cuts between shots, so the cost of each shot reads as a separate event.

## What NOT to do

- No numbers that are not in the take record or the saved dry runs.
- No glow, gradients on text, or stock "tech" ornaments.
- No overlay covering Pip's face.

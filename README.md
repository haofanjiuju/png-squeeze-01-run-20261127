[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/haofanjiuju/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/haofanjiuju/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — squeeze screenshots into the smallest PNG

One program, `main.ts` (Node 22, no dependencies beyond the standard
library), that rewrites each 1280×720 RGBA screenshot of a set as a
lossless PNG in as few bytes as it can. Run it as the kit runs an entry:

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
for every instance in the set, deterministically — two runs write
identical bytes.

## How it squeezes

1. **Colour-type reduction.** Each image is analysed once: distinct
   colours (a palette, type 3, when there are at most 256), greyness
   (type 0 or 4), opacity, and whether a single fully-transparent colour
   can replace the alpha channel through a tRNS key (type 0 or 2).
   Palette entries are tried in frequency order and in luminance order.
2. **Per-row filter choice.** Every candidate form is weighed by a real
   zlib run over the five fixed filters, the minimum-sum heuristic and
   the fewest-distinct-pairs heuristic; the leading form's rows are then
   re-filtered by brute force — each filter compressed on its own at
   level 6 against the 32 KiB before the row, smallest kept. The
   runner-up form is carried as a candidate too, and every candidate is
   judged by its final stream (counting its PLTE / tRNS bytes), not by
   its screening level.
3. **Deflate.** The winning filtered stream is written several ways and
   the smallest kept: zlib level 9, level 6, level 9 with the filtered
   strategy, and as one zlib stream fed chunk by chunk with
   `Z_SYNC_FLUSH` between chunks (128 KiB, 256 KiB and 512 KiB chunks,
   plus a filtered-strategy 256 KiB variant), so every chunk gets
   Huffman tables fitted to its own neighbourhood while the 32 KiB
   window stays continuous across the boundary.

Only the chunks the contest reads are written: IHDR, PLTE, tRNS, IDAT,
IEND; bit depth 8, no interlace. A fully transparent pixel's colour is
preserved exactly, like every other pixel.

## Licence

MIT — see `LICENSE`.

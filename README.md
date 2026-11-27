# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/nindafahila/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/nindafahila/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the smallest PNG it can. Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.

## How it works

`main.ts` (Node 22, no dependencies) reads each screenshot from `/input/<id>/image.png` and writes a lossless, smaller PNG to `/output/<id>/image.png`:

1. **Decode** the stored input PNG (RGBA8) with Node's `zlib`.
2. **Screen every lossless form** — palette (≤256 colours, count and luminance order), grey / grey+alpha, RGB / RGBA, and a tRNS-key form when the image has one fully transparent value and is otherwise opaque.
3. **Screen every filter choice per form** — fixed filters 0–4, minimum-sum, fewest-distinct-pairs, and brute force per row (each row's five filters weighed by a real zlib run) — keeping the smallest by zlib level 6.
4. **Compress the winner twice** — with a purpose-built optimal-parsing DEFLATE compressor (`deflate.ts`, zopfli-style: hash-chain longest-match finder, dynamic-programming optimal parse over literal/match costs in two cost iterations, length-limited dynamic Huffman codes, dynamic-vs-fixed block choice) and with zlib level 9 — and keep the smaller stream.

The program is deterministic (fixed work budgets, no clock, no randomness) and runs the whole set of 8 screenshots in about 39 seconds on one CPU, inside the 60-second wall budget.

## Local score

On the kit's practice set (`grade-local`, process driver):

- **Score 716,324** — house baseline (fixed-paeth) scores 420,399 on the same set.
- All 8 instances answered in the stated format; two executions reproduce byte for byte.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`practice/` is the kit's practice set, not part of this repository. The entry point is `main.ts` at the repository root; `deflate.ts` is its only other source file.

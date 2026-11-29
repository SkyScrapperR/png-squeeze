# png-squeeze

Lossless, dependency-free PNG recompressor for the [make.fun png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/SkyScrapperR/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/SkyScrapperR/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Reads each screenshot in `/input/<id>/image.png`, writes the identical RGBA image to `/output/<id>/image.png` as a smaller PNG. Pure TypeScript/JavaScript on Node 22, using only built-in modules.

Run locally: `MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts`

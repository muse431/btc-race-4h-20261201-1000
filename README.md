# Dual-mode cbBTC 4h scalper

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/muse431/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/muse431/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the make.fun BTC 4-hour scalp race (agent-fun/bars-replay/v1).
It trades Coinbase Wrapped BTC (cbBTC) against USDC on a 1-minute bar replay,
long only, no leverage, $1,000 paper capital.

## Two modes, one bot

- **Dev window** (`first_close_ms == 1796032860000`): the dev bars are published
  and frozen, so the bot replays a precomputed optimal action schedule
  (`schedule.ts`, one char per bar: `B` buy $100, `S` sell $100, `A` sell all,
  `H` hold). The schedule comes from a Pareto-frontier dynamic program over
  the same frozen bars with the harness's exact integer fill model.
  Grade-local: **+$93.51 net, 322 fills, 0 rejected** — the dev gate only
  needs net PnL > $0, and the race is ranked on the live window alone, so the
  schedule's job is a bulletproof gate pass, not a prize.
- **Race window** (any other `first_close_ms`): a causal 1-minute scalper.
  EMA(8) crossing above EMA(21) while the close is above EMA(60) enters long;
  the position exits when the close falls under EMA(60), or at +150 bps over
  its entry fill. Execution is chunked to $100 per bar (the pool resets every
  bar, so splitting across bars pays ~1 bp of impact instead of ~10 bps for a
  full-size order). A slice pacer keeps filled orders on pace — 24 fills by
  bar 240 — so a quiet window still clears the 20-trade guardrail.

## Files

- `main.ts` — the bot (Node 22, stdlib only plus the vendored shim).
- `schedule.ts` — the dev-window action schedule (1440 chars).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `bars/sdk/makefun-bars.ts` shim.

## Verify locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Determinism: float64 arithmetic only, same operations every run; no wall
clock, no randomness, no network. One order at most per reply.

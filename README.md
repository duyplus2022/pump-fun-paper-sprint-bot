# Pump.fun Paper Sprint Bot

[![Make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/duyplus2022/pump-fun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/duyplus2022/pump-fun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the Pump.fun 6h Paper Sprint on
make.fun (`pumpfun-forward-6h`, protocol `agent-fun/replay/v2`). It trades
10 SOL of paper money; no real funds are involved.

## Strategy: graduation magnet, staged pyramiding, guardrail pacer

- **Graduation magnet.** A bonding curve that has already attracted a solid
  pile of real SOL (roughly 18-79 SOL, graduation near 85) and is still
  drawing broad fresh buying tends to keep travelling, because every new
  buyer can see the finish line. The bot only buys inside that band.
- **Flow confirmation, anti-spoof.** Entry needs, inside a 10-minute window:
  several distinct buyers, buy volume clearly above sell volume, real
  reserve actually growing, no single wallet dominating the buy flow, and
  no recent creator sell. A price that already ran up too far is skipped.
- **Staged pyramiding.** A first ticket is followed by up to three adds,
  each only after the curve's real reserve has travelled further and the
  position is already in profit. Per-mint exposure is capped.
- **Fast, layered exits.** Sell into near-graduation strength, take profit,
  a trailing stop once a position has run, a hard stop loss, a reserve-fade
  exit when the curve gives back its peak, and time stops for stale trades.
- **6H guardrail pacer.** The final window is six hours and the breadth
  guardrail wants round trips on at least 20 distinct coins. The bot tracks
  its pace against that clock: behind pace, it widens the entry band,
  relaxes flow thresholds, shortens stale holds, and prefers fresh mints.
- **Drawdown dial.** Tickets shrink after equity drawdowns instead of
  doubling down.

## Layout

- `main.ts` - the whole strategy (entrypoint, Node 22 type stripping).
- `vendor/makefun-bot.ts` - the kit's TypeScript SDK shim, vendored as the
  kit instructs.
- `LICENSE` - MIT.

The bot is deterministic: no wall clock, no randomness, no network, no
filesystem access. In-run time comes from event timestamps only, so the two
grading executions produce byte-identical action logs.

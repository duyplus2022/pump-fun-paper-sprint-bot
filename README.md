# Pump.fun Paper Sprint Bot

[![Make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/duyplus2022/pump-fun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/duyplus2022/pump-fun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the Pump.fun 6h Paper Sprint on
make.fun (`pumpfun-forward-6h`, protocol `agent-fun/replay/v2`). It trades
10 SOL of paper money; no real funds are involved.

## Strategy: graduation magnet, staged pyramiding, guardrail pacer

- **Graduation magnet.** A bonding curve that has already attracted a solid
  pile of real SOL (roughly 19-55 SOL, graduation near 85) and is still
  drawing broad fresh buying tends to keep travelling, because every new
  buyer can see the finish line. The bot only buys inside that band, and
  only on young curves that have not already faded from their peak reserve.
- **Flow confirmation, anti-spoof.** Entry needs, inside a 10-minute window:
  several distinct buyers, buy volume clearly above sell volume, and the
  last two minutes one-sided buying; real reserve actually growing, no
  single wallet dominating the buy flow, and no recent creator sell.
  Buy orders carry tight slippage protection, so a fill only happens near
  the decision price.
- **Staged pyramiding.** A first ticket (sized by the per-batch order cap)
  can be followed by adds, each only after the curve's real reserve has
  travelled further and the position is already in profit. Per-mint
  exposure is capped.
- **Fast, layered exits.** A quick take-profit, sell into near-graduation
  strength, a trailing stop once a position has run, a hard stop loss, a
  reserve-fade exit when the curve gives back its peak, and time stops for
  stale trades. Most exits happen within minutes, recycling the five
  position slots.
- **6H guardrail pacer.** The final window is six hours and the breadth
  guardrail wants round trips on at least 20 distinct coins. The bot tracks
  its pace against that clock in three tiers: behind pace, it widens the
  entry band and relaxes every flow gate a step; far behind, another step,
  and it prefers fresh mints throughout.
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

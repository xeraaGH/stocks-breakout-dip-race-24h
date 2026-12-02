# 240-Bar Breakout Rider + Dip-Ladder Accumulator

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/xeraaGH/stocks-breakout-dip-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/xeraaGH/stocks-breakout-dip-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades the four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on
Solana, minute by minute, in the
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400)
competition on make.fun. It starts with 1,000 USDC of paper money and is ranked by net
PnL on the 24-hour race window.

## Design

Two sleeves, one owner per symbol, both causal — every decision uses only closes
already seen, in exact integer arithmetic, so two runs on the same bars give the same
orders byte for byte.

- **240-bar breakout rider (the money sleeve).** A symbol breaks out when its close
  tops the high of the previous 240 one-minute bars by 0.1%; the bot buys half its
  equity and rides the move until a 2% trailing stop off the peak, the 60-bar return
  turning negative, or a 2% hard stop. On the dev window this caught NVDA's +3.8%
  four-hour rally and a TSLA leg.
- **Dip-ladder accumulator.** When a symbol sits 0.8% below its 60-bar high and its
  last 10 bars have stopped falling, the bot buys 12% of equity; a second rung at
  −1.2% adds another 12%. It sells at +0.8% over cost or −1.0% (stop or trailing
  peak), rests 45 bars, and re-arms only once the price has climbed back within 0.4%
  of its high — a falling knife is never chased down rung by rung.

## Dev-window result (local grade, `node cli/makefun.mjs grade-local`)

- Net PnL **+$15.07** on the $1,000 start (gate: above $0)
- Maximum drawdown **1.02%**
- **22 trades**, at least one in every 4-hour slice of the window
- Active on NVDAX and TSLAX (breakouts) plus QQQX (dip sleeve); SPYX stayed flat
  enough that neither sleeve fired on it

## Run it

The entrypoint is `main.ts` (Node 22, TypeScript through type stripping). It speaks
`agent-fun/bars-replay/v1` on stdin/stdout; `vendor/makefun-bars.ts` is the kit's
shim, copied byte for byte. Standard library only, nothing installed, no network,
no wall clock, no files outside the repository.

## License

MIT — see [LICENSE](LICENSE).

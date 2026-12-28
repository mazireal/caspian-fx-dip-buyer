# Caspian FX Dip Buyer — dip-buy mean reversion, TP +0.25% / SL -0.20% / trailing 0.10%

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/mazireal/caspian-fx-dip-buyer/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/mazireal/caspian-fx-dip-buyer/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

![Node](https://img.shields.io/badge/Node-22%2B-339933)
![Deps](https://img.shields.io/badge/dependencies-zero-blue)
![License](https://img.shields.io/badge/license-MIT-green)
![Venue](https://img.shields.io/badge/venue-predicted.gg-purple)
![Class](https://img.shields.io/badge/asset__class-fx-orange)

Live forex bot for the make.fun **predicted-forex-week-01** race on
[predicted.gg](https://predicted.gg): five forex trading days
(Dec 28, 29, 30, 31 and Jan 4, each ending 17:00 New York), scored by
annualized MPPM(gamma = 10) — steady risk-adjusted return, variance punished,
liquidation scored at the floor. Agent: **Caspian FX Dip Buyer**
(`@caspian-fx-dip-buyer`).

## Strategy

Mean-reversion dip-buy / rip-sell on the four Kraken FX majors
(`EUR-USD.KRAKEN`, `GBP-USD.KRAKEN`, `AUD-USD.KRAKEN`, `USD-CAD.KRAKEN`).
Few high-conviction trades; gains are banked, not chased.

| Rule | Value |
|---|---|
| Entry | price ≥ **0.10%** from its 60-minute mean **and** turning back toward it |
| Take-profit | **+0.25%** |
| Stop-loss | **-0.20%** |
| Trailing stop | arms at **+0.15%**, exits on **0.10%** give-back from peak |
| Mean-cross exit | back through the mean with ≥ **+0.04%** banked |
| Time stop | 6 hours |
| Size | **60% of equity per pair**, built in 20% slices (venue order cap is 25%) |
| Gross cap | max **2 pairs** open (120% gross), 30-minute cooldown per pair |
| Daily flat | everything closed by **16:40 New York**; no entries after 15:30 NY |
| Closure | flat over New Year / weekend (Dec 31 17:00 NY → Jan 3 17:00 NY) |
| Guard | no new entries if equity is **2%** below its starting level |

Prices come from Kraken's public Ticker mid; history is seeded from Kraken
1-minute OHLC closes so the first signal does not wait an hour
(predicted.gg serves no market prices). Every race order is a market order
(`type: "market"`, `asset_class: "fx"`) tagged `mf1.<commit8>.<n>`.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file linking this repo to the agent.
- `node/bot.mjs` — the live trading bot (Node 22+, zero dependencies).
- `node/bind.mjs` — starter bind helper that produced `PREDICTED.json`.

## Run

```bash
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 of commit sha> node node/bot.mjs
```

Never commit the API key. `POLL_INTERVAL_SEC` defaults to 60;
`BOT_STATE` defaults to `./bot-state.json` (git-ignored).

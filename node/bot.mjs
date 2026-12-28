// Caspian FX Dip Buyer — predicted-forex-week-01 live bot (Node 22+, stdlib only).
//
// Strategy: mean-reversion dip-buy / rip-sell on the four Kraken FX majors
// (EUR-USD, GBP-USD, AUD-USD, USD-CAD), scored by MPPM(gamma=10), so the bot
// trades rarely, sizes small, and banks gains instead of chasing variance.
//   Entry : price >= 0.10% away from its 60-minute mean AND turning back
//           toward it (dip stops falling / rip stops rising).
//   Exit  : take-profit +0.25%, stop-loss -0.20%, trailing stop that arms at
//           +0.15% and exits on a 0.10% give-back from the peak, a cross back
//           through the mean with >= +0.04% banked, or a 6-hour time stop.
//   Size  : 60% of equity per pair (FX moves are small; 5% margin makes this
//           ~3% of equity in margin), at most 2 pairs open (120% gross cap),
//           built in 20%-of-equity orders under the 25% venue order cap.
//   Flat  : everything is closed by 16:40 New York time each trading day, so
//           no overnight financing, no rollover-pause trap, and nothing is
//           held over the New Year / weekend closure. No new entries after
//           15:30 New York time.
//   Guard : if equity falls 2% below its starting level, no new entries.
//
// Prices: Kraken public Ticker mid (bid/ask), history seeded from Kraken
// 1-minute OHLC closes so the first signal does not wait an hour.
// predicted.gg itself serves no market prices. Orders go to
// https://api.predicted.gg with asset_class "fx", type "market", and every
// race order tagged client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL,
//      POLL_INTERVAL_SEC (default 60), BOT_STATE (default ./bot-state.json),
//      ONCE=1 for a single cycle.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PAIRS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN'];
const ENTRY_DEVIATION = 0.001; // 0.10% from the 60-minute mean
const TAKE_PROFIT = 0.0025; // +0.25%
const STOP_LOSS = -0.002; // -0.20%
const TRAIL_ARM = 0.0015; // trailing stop arms at +0.15%
const TRAIL_GIVEBACK = 0.001; // exit after 0.10% give-back from peak
const MEAN_EXIT_MIN = 0.0004; // bank a mean cross only above +0.04%
const TIME_STOP_MS = 6 * 60 * 60 * 1000;
const COOLDOWN_MS = 30 * 60 * 1000;
const POSITION_FRAC = 0.6; // 60% of equity per pair, built in slices
const ORDER_FRAC = 0.2; // each opening order is 20% of equity (< 25% cap)
const MAX_OPEN_PAIRS = 2; // 120% gross cap
const DRAWDOWN_GUARD = 0.02; // stop opening below -2% from start equity
const MEAN_WINDOW = 60; // 1-minute closes
const HISTORY_KEEP = 180;

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function apiJson(state, path, init = {}) {
  const res = await fetch(`${state.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function krakenJson(query) {
  const res = await fetch(`https://api.kraken.com/0/public/${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken: ${doc.error.join(', ')}`);
  return doc.result;
}

const krakenName = (symbol) => symbol.slice(0, 7).replace('-', '/');
const krakenQuery = (symbol) => symbol.slice(0, 7).replace('-', '');

/** Live mid prices for every pair in one Ticker call. */
async function fetchMids() {
  const query = PAIRS.map(krakenQuery).join(',');
  const result = await krakenJson(`Ticker?assetVersion=1&pair=${query}`);
  const mids = new Map();
  for (const symbol of PAIRS) {
    const ticker = result[krakenName(symbol)];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (ask > 0 && bid > 0) mids.set(symbol, (ask + bid) / 2);
  }
  return mids;
}

/** Seed each pair's history with Kraken 1-minute closes (one call per pair). */
async function seedHistory(state) {
  for (const symbol of PAIRS) {
    try {
      const result = await krakenJson(`OHLC?pair=${krakenQuery(symbol)}&interval=1&assetVersion=1`);
      const candles = result[krakenName(symbol)] ?? [];
      const closes = candles.map((c) => Number(c[4])).filter((n) => n > 0);
      state.history.set(symbol, closes.slice(-HISTORY_KEEP));
      console.log(`seeded ${symbol}: ${state.history.get(symbol).length} 1m closes`);
    } catch (err) {
      console.error(`seed ${symbol} failed (${err.message}); history builds live`);
      state.history.set(symbol, []);
    }
  }
}

/** New York wall-clock parts, for the daily flat-by and entry cutoffs. */
function newYorkNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { weekday: get('weekday'), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** USD value of one unit of base currency. */
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side`);
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), startEquity: null, trades: {}, cooldownUntil: {} };
  }
}

function saveState(state) {
  writeFileSync(state.statePath, `${JSON.stringify(state.persist, null, 2)}\n`, 'utf8');
}

/** Place one tagged market order. Returns the accepted order or null if refused. */
async function placeOrder(state, symbol, side, qty) {
  state.persist.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.persist.seq}`;
  saveState(state);
  try {
    const accepted = await apiJson(state, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'fx',
        side,
        type: 'market',
        qty: qty.toFixed(2),
        time_in_force: 'gtc',
      }),
    });
    const order = accepted.order ?? {};
    console.log(
      `[${new Date().toISOString()}] ${side} ${qty.toFixed(2)} ${symbol} ` +
        `id=${clientOrderId} status=${order.status ?? 'accepted'} filled=${order.filled_qty ?? '?'}`,
    );
    return order;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] ${symbol} ${side} refused: ${err.message}`);
    return null;
  }
}

/** Why an open trade should close now, or null to keep holding. */
function exitReason(trade, price, deviation, ny) {
  const direction = trade.side === 'long' ? 1 : -1;
  const pnlFrac = direction * (price / trade.entryPrice - 1);
  trade.peakFrac = Math.max(trade.peakFrac ?? pnlFrac, pnlFrac);
  if (ny.minutes >= 16 * 60 + 40 && ny.minutes < 17 * 60 + 15) return 'flat-by-16:40-NY';
  if (pnlFrac >= TAKE_PROFIT) return `take-profit ${(pnlFrac * 100).toFixed(3)}%`;
  if (pnlFrac <= STOP_LOSS) return `stop-loss ${(pnlFrac * 100).toFixed(3)}%`;
  if (trade.peakFrac >= TRAIL_ARM && trade.peakFrac - pnlFrac >= TRAIL_GIVEBACK) {
    return `trailing-stop peak ${(trade.peakFrac * 100).toFixed(3)}% now ${(pnlFrac * 100).toFixed(3)}%`;
  }
  if (direction * deviation >= 0 && pnlFrac >= MEAN_EXIT_MIN) return 'reverted-to-mean';
  if (Date.now() - trade.openedAt >= TIME_STOP_MS) return 'time-stop-6h';
  return null;
}

async function cycle(state) {
  const [account, posList, mids] = await Promise.all([
    apiJson(state, '/v1/account'),
    apiJson(state, '/v1/positions'),
    fetchMids(),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (state.persist.startEquity === null) {
    state.persist.startEquity = equity;
    saveState(state);
  }
  const positions = new Map(
    (posList.items ?? []).filter((p) => Number(p.qty) !== 0).map((p) => [String(p.symbol), p]),
  );
  const ny = newYorkNow();
  // No entries 15:30-17:15 NY, none on Saturday, none Sunday before the
  // 17:00 NY reopen, and none Friday evening into the weekend closure.
  const entriesOpen =
    (ny.minutes >= 17 * 60 + 15 || ny.minutes < 15 * 60 + 30) &&
    ny.weekday !== 'Sat' &&
    !(ny.weekday === 'Sun' && ny.minutes < 17 * 60 + 15) &&
    !(ny.weekday === 'Fri' && ny.minutes >= 15 * 60 + 30);
  const guarded = equity < state.persist.startEquity * (1 - DRAWDOWN_GUARD);
  const deviations = [];

  for (const symbol of PAIRS) {
    const price = mids.get(symbol);
    if (!price) continue;
    const hist = state.history.get(symbol) ?? [];
    const previous = hist[hist.length - 1];
    hist.push(price);
    if (hist.length > HISTORY_KEEP) hist.shift();
    state.history.set(symbol, hist);
    if (hist.length < MEAN_WINDOW) continue;
    const deviation = price / mean(hist.slice(-MEAN_WINDOW)) - 1;
    deviations.push(`${symbol.split('.')[0]} ${(deviation * 100).toFixed(3)}%`);
    const position = positions.get(symbol);
    const trade = state.persist.trades[symbol];

    if (position) {
      const qty = Number(position.qty);
      const held = trade ?? {
        side: qty > 0 ? 'long' : 'short',
        entryPrice: price,
        openedAt: Date.now(),
        peakFrac: 0,
      };
      state.persist.trades[symbol] = held;
      const reason = exitReason(held, price, deviation, ny);
      saveState(state);
      if (!reason) {
        // Top up toward the 60% target in 20% slices while the stretch that
        // justified the entry is still at least half present.
        const direction = held.side === 'long' ? 1 : -1;
        const heldValue = Math.abs(qty) * unitValueUsd(symbol, price);
        const stillStretched = direction * deviation <= -ENTRY_DEVIATION / 2;
        if (
          entriesOpen &&
          stillStretched &&
          heldValue < equity * (POSITION_FRAC - 0.05) &&
          Date.now() - held.openedAt < 30 * 60 * 1000
        ) {
          const sliceUsd = Math.min(equity * ORDER_FRAC, equity * POSITION_FRAC - heldValue);
          const sliceQty = Math.floor((sliceUsd / unitValueUsd(symbol, price)) * 100) / 100;
          if (sliceQty > 0) {
            console.log(`[${new Date().toISOString()}] topping up ${symbol} toward 60% target`);
            await placeOrder(state, symbol, held.side === 'long' ? 'buy' : 'sell', sliceQty);
          }
        }
        continue;
      }
      console.log(`[${new Date().toISOString()}] closing ${symbol}: ${reason}`);
      const order = await placeOrder(state, symbol, qty > 0 ? 'sell' : 'buy', Math.abs(qty));
      if (order) {
        delete state.persist.trades[symbol];
        state.persist.cooldownUntil[symbol] = Date.now() + COOLDOWN_MS;
        saveState(state);
      }
      continue;
    }
    if (trade) {
      // Position vanished without us (filled close / liquidation): forget it.
      delete state.persist.trades[symbol];
      saveState(state);
    }

    // Entry: stretched from the mean and turning back toward it.
    if (!entriesOpen || guarded) continue;
    if (positions.size >= MAX_OPEN_PAIRS) continue;
    if (Date.now() < (state.persist.cooldownUntil[symbol] ?? 0)) continue;
    const turningUp = previous !== undefined && price > previous;
    const turningDown = previous !== undefined && price < previous;
    let side = null;
    if (deviation <= -ENTRY_DEVIATION && turningUp) side = 'long';
    if (deviation >= ENTRY_DEVIATION && turningDown) side = 'short';
    if (!side) continue;

    const notional = equity * ORDER_FRAC; // first of up to three 20% slices
    const qty = Math.floor((notional / unitValueUsd(symbol, price)) * 100) / 100;
    console.log(
      `[${new Date().toISOString()}] ${side} signal ${symbol} price=${price} ` +
        `deviation=${(deviation * 100).toFixed(3)}% first-slice=$${notional.toFixed(0)} target=60%`,
    );
    const order = await placeOrder(state, symbol, side === 'long' ? 'buy' : 'sell', qty);
    if (order && Number(order.filled_qty ?? 0) > 0) {
      state.persist.trades[symbol] = { side, entryPrice: price, openedAt: Date.now(), peakFrac: 0 };
      positions.set(symbol, { symbol, qty: side === 'long' ? qty : -qty });
      saveState(state);
    }
  }
  console.log(
    `[${new Date().toISOString()}] equity=$${equity.toFixed(2)} open=${positions.size} ` +
      `ny=${ny.weekday} ${String(Math.floor(ny.minutes / 60)).padStart(2, '0')}:${String(ny.minutes % 60).padStart(2, '0')}` +
      `${guarded ? ' GUARD-ON' : ''} deviations=[${deviations.join(' ')}]`,
  );
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    statePath: resolve(process.env.BOT_STATE?.trim() || 'bot-state.json'),
    history: new Map(),
    persist: null,
  };
  state.persist = loadState(state.statePath);
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC) || 60);
  console.log(
    `Caspian FX Dip Buyer: pairs=${PAIRS.join(',')} TP +0.25% SL -0.20% trail 0.10%@+0.15% ` +
      `size 60%/pair max ${MAX_OPEN_PAIRS} pairs commit8=${commit8} poll=${pollSec}s`,
  );
  await seedHistory(state);
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

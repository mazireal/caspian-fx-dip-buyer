// Caspian FX Price Action — predicted-forex-week-01 live bot (Node 22+, stdlib only).
//
// Strategy: price action on the four Kraken FX majors (EUR-USD, GBP-USD,
// AUD-USD, USD-CAD), scored by MPPM(gamma=10), so the bot trades rarely,
// sizes smaller than the previous mean-reversion version, and banks gains.
//   Structure : 15-minute candles; swing highs/lows (2-candle fractals) give
//               HH/HL (uptrend) or LH/LL (downtrend) market structure.
//   Levels    : support = latest swing low, resistance = latest swing high.
//   Entry     : only after a closed 15m candle breaks the level, price
//               retests it, and the last closed candle confirms with a
//               bullish/bearish engulfing or pin bar, in the direction of
//               the structure trend. No counter-trend entries.
//   Exit      : take-profit +0.30%, stop-loss -0.18%, trailing stop that
//               arms at +0.18% and exits on a 0.10% give-back from peak,
//               or an 8-hour time stop.
//   Size      : 40% of equity on at most ONE pair at a time, built in
//               20%-of-equity orders under the 25% venue order cap.
//   Flat      : everything is closed by 16:40 New York time each trading
//               day; no new entries after 15:30 New York time, nothing held
//               over the New Year / weekend closure.
//   Guard     : if equity falls 2% below its starting level, no new entries.
//
// Prices: Kraken public Ticker mid plus 15-minute OHLC candles (predicted.gg
// serves no market prices). Orders go to https://api.predicted.gg with
// asset_class "fx", type "market", tagged client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL,
//      POLL_INTERVAL_SEC (default 60), BOT_STATE (default ./bot-state.json),
//      ONCE=1 for a single cycle.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PAIRS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN'];
const TAKE_PROFIT = 0.003; // +0.30%
const STOP_LOSS = -0.0018; // -0.18%
const TRAIL_ARM = 0.0018; // trailing stop arms at +0.18%
const TRAIL_GIVEBACK = 0.001; // exit after 0.10% give-back from peak
const RETEST_BAND = 0.0004; // retest = within 0.04% of the broken level
const BREAK_MIN = 0.0002; // breakout close must clear the level by 0.02%
const TIME_STOP_MS = 8 * 60 * 60 * 1000;
const COOLDOWN_MS = 45 * 60 * 1000; // no re-entry on the same pair for 45 min
const POSITION_FRAC = 0.4; // 40% of equity, one pair only
const ORDER_FRAC = 0.2; // each opening order is 20% of equity (< 25% cap)
const MAX_OPEN_PAIRS = 1;
const DRAWDOWN_GUARD = 0.02;
const CANDLE_COUNT = 60; // 15m candles kept for structure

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

/** Closed 15-minute candles for one pair: [{open, high, low, close}]. */
async function fetchCandles15(symbol) {
  const result = await krakenJson(`OHLC?pair=${krakenQuery(symbol)}&interval=15&assetVersion=1`);
  const rows = result[krakenName(symbol)] ?? [];
  const candles = rows
    .map((c) => ({ open: Number(c[1]), high: Number(c[2]), low: Number(c[3]), close: Number(c[4]) }))
    .filter((c) => c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0);
  // The last row is the still-forming candle; structure uses closed ones.
  return candles.slice(0, -1).slice(-CANDLE_COUNT);
}

/** Swing highs/lows: 2-candle fractals. Returns {highs:[{i,price}], lows:[...]}. */
function swingPoints(candles) {
  const highs = [];
  const lows = [];
  for (let i = 2; i < candles.length - 2; i += 1) {
    const c = candles[i];
    if (
      c.high > candles[i - 1].high && c.high > candles[i - 2].high &&
      c.high >= candles[i + 1].high && c.high >= candles[i + 2].high
    ) highs.push({ i, price: c.high });
    if (
      c.low < candles[i - 1].low && c.low < candles[i - 2].low &&
      c.low <= candles[i + 1].low && c.low <= candles[i + 2].low
    ) lows.push({ i, price: c.low });
  }
  return { highs, lows };
}

/**
 * Market structure from the last two swing highs and lows:
 * 'up' = HH+HL, 'down' = LH+LL, otherwise 'range'.
 */
function structureTrend(candles) {
  const { highs, lows } = swingPoints(candles);
  if (highs.length < 2 || lows.length < 2) return { trend: 'range', highs, lows };
  const [h1, h2] = highs.slice(-2);
  const [l1, l2] = lows.slice(-2);
  if (h2.price > h1.price && l2.price > l1.price) return { trend: 'up', highs, lows };
  if (h2.price < h1.price && l2.price < l1.price) return { trend: 'down', highs, lows };
  return { trend: 'range', highs, lows };
}

/** Bullish/bearish engulfing or pin bar on the last closed candle. */
function confirmation(candles, side) {
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!last || !prev) return null;
  const body = Math.abs(last.close - last.open);
  const range = last.high - last.low;
  if (range <= 0) return null;
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);
  if (side === 'long') {
    if (last.close > last.open && prev.close < prev.open &&
        last.close >= prev.open && last.open <= prev.close) return 'bullish-engulfing';
    if (lowerWick >= 2 * body && lowerWick >= 0.6 * range && last.close > last.open) return 'bullish-pin';
  } else {
    if (last.close < last.open && prev.close > prev.open &&
        last.close <= prev.open && last.open >= prev.close) return 'bearish-engulfing';
    if (upperWick >= 2 * body && upperWick >= 0.6 * range && last.close < last.open) return 'bearish-pin';
  }
  return null;
}

/**
 * Price-action signal for one pair, or null. Long: uptrend structure, a
 * recent closed candle broke the prior swing-high resistance, price is now
 * retesting that level from above, last closed candle confirms bullish.
 * Short is the mirror image through swing-low support.
 */
function priceActionSignal(candles, price) {
  if (candles.length < 20) return null;
  const { trend, highs, lows } = structureTrend(candles);
  if (trend === 'range') return null;
  const recent = candles.slice(-6); // breakout within the last 6 closed 15m candles
  if (trend === 'up' && highs.length >= 2) {
    const level = highs[highs.length - 2].price; // resistance that was broken
    const broke = recent.some((c) => c.close > level * (1 + BREAK_MIN));
    const retest = price >= level * (1 - RETEST_BAND / 2) && price <= level * (1 + RETEST_BAND);
    const confirm = confirmation(candles, 'long');
    if (broke && retest && confirm) return { side: 'long', level, confirm, trend };
  }
  if (trend === 'down' && lows.length >= 2) {
    const level = lows[lows.length - 2].price; // support that was broken
    const broke = recent.some((c) => c.close < level * (1 - BREAK_MIN));
    const retest = price <= level * (1 + RETEST_BAND / 2) && price >= level * (1 - RETEST_BAND);
    const confirm = confirmation(candles, 'short');
    if (broke && retest && confirm) return { side: 'short', level, confirm, trend };
  }
  return null;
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
function exitReason(trade, price, ny) {
  const direction = trade.side === 'long' ? 1 : -1;
  const pnlFrac = direction * (price / trade.entryPrice - 1);
  trade.peakFrac = Math.max(trade.peakFrac ?? pnlFrac, pnlFrac);
  if (ny.minutes >= 16 * 60 + 40 && ny.minutes < 17 * 60 + 15) return 'flat-by-16:40-NY';
  if (pnlFrac >= TAKE_PROFIT) return `take-profit ${(pnlFrac * 100).toFixed(3)}%`;
  if (pnlFrac <= STOP_LOSS) return `stop-loss ${(pnlFrac * 100).toFixed(3)}%`;
  if (trade.peakFrac >= TRAIL_ARM && trade.peakFrac - pnlFrac >= TRAIL_GIVEBACK) {
    return `trailing-stop peak ${(trade.peakFrac * 100).toFixed(3)}% now ${(pnlFrac * 100).toFixed(3)}%`;
  }
  if (Date.now() - trade.openedAt >= TIME_STOP_MS) return 'time-stop-8h';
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
  const entriesOpen =
    (ny.minutes >= 17 * 60 + 15 || ny.minutes < 15 * 60 + 30) &&
    ny.weekday !== 'Sat' &&
    !(ny.weekday === 'Sun' && ny.minutes < 17 * 60 + 15) &&
    !(ny.weekday === 'Fri' && ny.minutes >= 15 * 60 + 30);
  const guarded = equity < state.persist.startEquity * (1 - DRAWDOWN_GUARD);
  const notes = [];

  for (const symbol of PAIRS) {
    const price = mids.get(symbol);
    if (!price) continue;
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
      const reason = exitReason(held, price, ny);
      saveState(state);
      if (!reason) {
        // Top up toward the 40% target in 20% slices shortly after entry.
        const heldValue = Math.abs(qty) * unitValueUsd(symbol, price);
        if (
          entriesOpen &&
          heldValue < equity * (POSITION_FRAC - 0.05) &&
          Date.now() - held.openedAt < 30 * 60 * 1000
        ) {
          const sliceUsd = Math.min(equity * ORDER_FRAC, equity * POSITION_FRAC - heldValue);
          const sliceQty = Math.floor((sliceUsd / unitValueUsd(symbol, price)) * 100) / 100;
          if (sliceQty > 0) {
            console.log(`[${new Date().toISOString()}] topping up ${symbol} toward 40% target`);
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
      delete state.persist.trades[symbol];
      saveState(state);
    }

    if (!entriesOpen || guarded) continue;
    if (positions.size >= MAX_OPEN_PAIRS) continue;
    if (Date.now() < (state.persist.cooldownUntil[symbol] ?? 0)) continue;

    let candles;
    try {
      candles = await fetchCandles15(symbol);
    } catch (err) {
      console.error(`candles ${symbol} failed (${err.message})`);
      continue;
    }
    const { trend } = structureTrend(candles);
    notes.push(`${symbol.split('.')[0]}:${trend}`);
    const signal = priceActionSignal(candles, price);
    if (!signal) continue;

    const notional = equity * ORDER_FRAC; // first of two 20% slices
    const qty = Math.floor((notional / unitValueUsd(symbol, price)) * 100) / 100;
    console.log(
      `[${new Date().toISOString()}] ${signal.side} price-action signal ${symbol} price=${price} ` +
        `level=${signal.level} confirm=${signal.confirm} trend=${signal.trend} ` +
        `first-slice=$${notional.toFixed(0)} target=40%`,
    );
    const order = await placeOrder(state, symbol, signal.side === 'long' ? 'buy' : 'sell', qty);
    if (order && Number(order.filled_qty ?? 0) > 0) {
      state.persist.trades[symbol] = {
        side: signal.side, entryPrice: price, openedAt: Date.now(), peakFrac: 0,
      };
      positions.set(symbol, { symbol, qty: signal.side === 'long' ? qty : -qty });
      saveState(state);
    }
  }
  console.log(
    `[${new Date().toISOString()}] equity=$${equity.toFixed(2)} open=${positions.size} ` +
      `ny=${ny.weekday} ${String(Math.floor(ny.minutes / 60)).padStart(2, '0')}:${String(ny.minutes % 60).padStart(2, '0')}` +
      `${guarded ? ' GUARD-ON' : ''} structure=[${notes.join(' ')}]`,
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
    persist: null,
  };
  state.persist = loadState(state.statePath);
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC) || 60);
  console.log(
    `Caspian FX Price Action: pairs=${PAIRS.join(',')} 15m structure breakout+retest ` +
      `TP +0.30% SL -0.18% trail 0.10%@+0.18% size 40% max ${MAX_OPEN_PAIRS} pair ` +
      `commit8=${commit8} poll=${pollSec}s`,
  );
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

export { swingPoints, structureTrend, confirmation, priceActionSignal };

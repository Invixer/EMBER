// ════════════════════════════════════════════════════════════════════════════
//  EMBER  —  "Spark" Server  v1.0
//  A compliance-first, small-account SWING-trading engine for US equities.
//
//  WHY EMBER IS NOT JUST A SMALLER ATLAS
//  ─────────────────────────────────────
//  A $1,000 account is legally NOT allowed to day-trade freely. FINRA's
//  Pattern Day Trader (PDT) rule flags any MARGIN account that makes 4+ day
//  trades in 5 business days and forces it to hold >= $25,000 or be frozen.
//  ATLAS is an unrestricted *intraday* engine — perfect once you're past $25k,
//  but a fast way to get a small margin account locked.
//
//  EMBER is built the other way around: it is a SWING trader that holds
//  positions across days, models a CASH account by default (PDT does not apply
//  to cash accounts), and only deploys SETTLED cash (so it can never commit a
//  good-faith / freeriding violation). It still runs a full EMA/RSI strategy
//  with ATR risk management — it is just structured to stay inside the law
//  while a small account compounds.
//
//  DEFAULT MODE IS A PAPER SIMULATOR. It marks positions to live market prices
//  and models slippage + commissions, but places NO real orders unless you set
//  LIVE_TRADING=true AND BROKER=alpaca with real keys.
//
//  ── THE ANALYSIS ENGINE (internalized strategy brief) ──────────────────────
//  "Expert quantitative trader. Strategy for liquid US equities using an
//   EMA(9/21) crossover + RSI(14) momentum filter on the 1-hour timeframe, with
//   a daily-trend confirmation. Explicit entry/exit, ATR stop-loss / take-profit,
//   and percent-risk position sizing, in a step-by-step algorithmic form."
//  The formal spec is codified in the STRATEGY block + evaluateLongSignal().
// ════════════════════════════════════════════════════════════════════════════
'use strict';

const express   = require('express');
const path      = require('path');
const https     = require('https');
const fs        = require('fs');
const WebSocket = require('ws');
const { createBroker } = require('./broker');

const app  = express();
const PORT = process.env.PORT || 3100;
const FINNHUB_KEY = process.env.FINNHUB_KEY;

// ── CORE CONFIG ────────────────────────────────────────────────────────────
const START_CAPITAL = Number(process.env.START_CAPITAL || 1000);
const GOAL           = Number(process.env.GOAL || 25000);
const BACKUP_FILE    = './ember-state.json';

// ACCOUNT model: 'cash' (default, PDT-immune) or 'margin' (enforces PDT cap).
const ACCOUNT = (process.env.ACCOUNT || 'cash').toLowerCase();
// STYLE: 'swing' (default — holds overnight, avoids day trades) or 'active'.
const STYLE   = (process.env.STYLE || 'swing').toLowerCase();
// Settlement period for proceeds in a cash account (US equities = T+1 since 2024).
const SETTLE_DAYS = Number(process.env.SETTLE_DAYS || 1);
// FINRA PDT cap for margin accounts: at most 3 day trades / rolling 5 business days.
const MAX_DAY_TRADES = 3;

// Execution mode
const LIVE_TRADING = (process.env.LIVE_TRADING || 'false').toLowerCase() === 'true';
const broker = createBroker();

// Strategy / risk knobs (env-overridable)
const RISK_PER_TRADE   = clampNum(process.env.RISK_PER_TRADE, 0.02, 0.005, 0.05); // 2% default
const MAX_POSITIONS    = Math.round(clampNum(process.env.MAX_POSITIONS, 4, 1, 8));
const MAX_POSITION_PCT = clampNum(process.env.MAX_POSITION_PCT, 0.34, 0.10, 0.50);
const DAILY_LOSS_LIMIT = clampNum(process.env.DAILY_LOSS_LIMIT, 0.04, 0.01, 0.10);  // 4% of equity
const MAX_DRAWDOWN     = clampNum(process.env.MAX_DRAWDOWN, 0.20, 0.05, 0.40);
const FRACTIONAL       = (process.env.FRACTIONAL || 'false').toLowerCase() === 'true';

function clampNum(v, def, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}

if (!FINNHUB_KEY) {
  console.error('[FATAL] FINNHUB_KEY env var not set. Get a free key at finnhub.io.');
  process.exit(1);
}

app.use(express.json());
app.use(express.static(path.join(__dirname)));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));

// ── MARKET HOURS (Eastern) ───────────────────────────────────────────────
const MARKET = { start: 9.5, end: 16 };

// ── WATCHLIST ──────────────────────────────────────────────────────────────
// Liquid, swing-friendly names, deliberately skewed to lower share prices so a
// risk-sized trade is actually fillable with ~$1k of whole shares. Keep it small
// and focused — a small account does not need 20 symbols.
const WATCHLIST = ['F', 'SOFI', 'PLTR', 'HOOD', 'BAC', 'NIO', 'T', 'PFE', 'INTC', 'CSCO'];

// ── FORMAL STRATEGY SPEC ─────────────────────────────────────────────────
//  Timeframe: 1-hour bars (swing). Daily bars used only for trend confirmation.
//
//  LONG ENTRY — ALL must hold:
//    1. Uptrend:        EMA(9) > EMA(21) on the hourly close series
//    2. Fresh trigger:  the EMA(9)/EMA(21) cross-up happened within the last
//                       CROSS_LOOKBACK hourly bars (don't chase stale trends)
//    3. Momentum:       RSI(14) in [RSI_MIN, RSI_MAX]  (confirmed, not overbought)
//    4. Structure:      price >= EMA(21)  (trading above the slow line)
//    5. Higher TF:      daily close > daily EMA(50)  (or "degraded-allow" if the
//                       daily series isn't available on a free data plan)
//
//  EXITS (per open position, checked every cycle):
//    • Hard stop:   entry − STOP_ATR_MULT × ATR(entry)
//    • Take profit: entry + TP_ATR_MULT  × ATR(entry)   (≈ TP/SL reward:risk)
//    • Trailing:    once +1R is reached, trail a stop at price − STOP_ATR_MULT×ATR
//    • Trend exit:  EMA(9) crosses back below EMA(21)
//    • Time stop:   held > MAX_HOLD_BARS hours with < +0.3R progress → exit
//
//  RISK / SIZING:
//    • Percent-risk model: qty = floor( equity × RISK_PER_TRADE / (entry − stop) )
//    • Notional capped at MAX_POSITION_PCT of equity and by SETTLED cash
//    • Daily realized-loss limit and max-drawdown safe mode halt new entries
//
//  COMPLIANCE (the part that matters for a sub-$25k account):
//    • Cash account (default): only settled cash is deployable; proceeds settle
//      T+SETTLE_DAYS → never freerides, PDT rule does not apply.
//    • Margin account: a hard cap of 3 day trades / rolling 5 business days; the
//      swing style avoids same-day exits except protective stops.
// ════════════════════════════════════════════════════════════════════════════
const STRATEGY = {
  EMA_FAST: 9,
  EMA_SLOW: 21,
  RSI_PERIOD: 14,
  RSI_MIN: 50,
  RSI_MAX: 68,
  CROSS_LOOKBACK: 3,          // entry only if the cross is this fresh (hourly bars)
  STOP_ATR_MULT: 1.5,         // hard stop = entry − 1.5×ATR
  TP_ATR_MULT: 2.5,           // take profit = entry + 2.5×ATR  (1.67 : 1 reward:risk)
  MAX_HOLD_BARS: 30,          // ~time stop in hourly bars (about a week of sessions)
  DAILY_TREND_EMA: 50,
};
const STRATEGY_GATE = (process.env.STRATEGY_GATE || 'on').toLowerCase() !== 'off';

// Realistic frictions for the simulator
const SLIPPAGE = 0.0010;      // 0.10% each side
const SPREAD   = 0.0008;      // 0.08% each side
const FRICTION = SLIPPAGE + SPREAD;
const STALE_MS = 120000;      // a price older than this is "stale"

// ════════════════════════════════════════════════════════════════════════════
//  STATE
// ════════════════════════════════════════════════════════════════════════════
let wsConnected = false;

// Live tick data + self-built bars
// marketData[sym] = { price, prevClose, lastUpdate }
let marketData = {};
// bars[sym] = { hourly:[{t,o,h,l,c}], daily:[{t,o,h,l,c}], _hourKey, _forming }
let bars = {};

// Portfolio. In CASH mode we track settled vs pending cash explicitly.
let portfolio = {
  cash: START_CAPITAL,                 // total cash (settled + pending)
  settledCash: START_CAPITAL,          // cash that is free to deploy right now
  pending: [],                         // [{ amount, settleDate:'YYYY-MM-DD' }]
  positions: {},                       // { SYM: { qty, entry, stop, target, atrEntry, peak, openedAt, openDate, trail } }
  closed: [],                          // closed-trade journal (last 200)
};

let risk = {
  peakEquity: START_CAPITAL,
  drawdown: 0,
  dailyRealizedPnL: 0,
  dailyResetDate: null,
  consecutiveLosses: 0,
  maxConsecutiveLosses: 4,
  safeMode: false,
  halted: false,
};

// Compliance tracker
let compliance = {
  account: ACCOUNT,
  style: STYLE,
  dayTrades: [],          // [{ symbol, date:'YYYY-MM-DD', ts }]
  goodFaithBlocks: 0,     // times we deferred a buy because cash wasn't settled
  pdtBlocks: 0,           // times we deferred a same-day exit to stay under PDT cap
};

let logBuffer = [];
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  logBuffer.push(line);
  if (logBuffer.length > 300) logBuffer = logBuffer.slice(-300);
  console.log(msg);
}

// ════════════════════════════════════════════════════════════════════════════
//  TIME HELPERS (Eastern)
// ════════════════════════════════════════════════════════════════════════════
function etParts() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour12: false,
  }).formatToParts(new Date());
  let hour = 0, minute = 0, weekday = '', y = '', m = '', d = '';
  parts.forEach(p => {
    if (p.type === 'hour') hour = parseInt(p.value, 10);
    if (p.type === 'minute') minute = parseInt(p.value, 10);
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'year') y = p.value;
    if (p.type === 'month') m = p.value;
    if (p.type === 'day') d = p.value;
  });
  if (hour === 24) hour = 0;
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { hours: hour + minute / 60, day: dayMap[weekday] ?? 0, dateStr: `${y}-${m}-${d}`, minute };
}
function marketOpen() {
  const { hours, day } = etParts();
  if (day === 0 || day === 6) return false;
  return hours >= MARKET.start && hours < MARKET.end;
}
function nearClose() {           // last 15 min of the session
  const { hours } = etParts();
  return hours >= (MARKET.end - 0.25) && hours < MARKET.end;
}
// add N business days to a YYYY-MM-DD date string (N may be negative)
function addBusinessDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  const dir = n >= 0 ? 1 : -1;
  let added = 0;
  while (added < Math.abs(n)) {
    d.setUTCDate(d.getUTCDate() + dir);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d.toISOString().slice(0, 10);
}

// ════════════════════════════════════════════════════════════════════════════
//  TECHNICAL INDICATORS
// ════════════════════════════════════════════════════════════════════════════
function ema(values, period) {
  if (!values || values.length === 0) return null;
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
function rsi(values, period = 14) {
  if (!values || values.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}
// ATR from OHLC bars
function atr(ohlc, period = 14) {
  if (!ohlc || ohlc.length < 2) return null;
  const look = Math.min(period, ohlc.length - 1);
  let sum = 0;
  for (let i = ohlc.length - look; i < ohlc.length; i++) {
    const h = ohlc[i].h, l = ohlc[i].l, pc = ohlc[i - 1].c;
    sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  const a = sum / look;
  return Number.isFinite(a) && a > 0 ? a : null;
}

// ════════════════════════════════════════════════════════════════════════════
//  DATA LAYER — Finnhub WS (live) + REST candle seed + self-built hourly bars
// ════════════════════════════════════════════════════════════════════════════
function ensureBar(sym) {
  if (!bars[sym]) bars[sym] = { hourly: [], daily: [], _hourKey: null, _forming: null };
  return bars[sym];
}
function ingestTick(sym, price) {
  const b = ensureBar(sym);
  const hourKey = Math.floor(Date.now() / 3600000);
  if (b._hourKey === null) { b._hourKey = hourKey; b._forming = { t: hourKey * 3600, o: price, h: price, l: price, c: price }; return; }
  if (hourKey !== b._hourKey) {
    if (b._forming) { b.hourly.push(b._forming); if (b.hourly.length > 400) b.hourly.shift(); }
    b._hourKey = hourKey;
    b._forming = { t: hourKey * 3600, o: price, h: price, l: price, c: price };
  } else {
    const f = b._forming;
    f.h = Math.max(f.h, price); f.l = Math.min(f.l, price); f.c = price;
  }
}
// merged hourly closes (settled bars + the forming bar) for live signal calc
function hourlyCloses(sym) {
  const b = bars[sym]; if (!b) return [];
  const arr = b.hourly.map(x => x.c);
  if (b._forming) arr.push(b._forming.c);
  return arr;
}
function hourlyOHLC(sym) {
  const b = bars[sym]; if (!b) return [];
  return b._forming ? [...b.hourly, b._forming] : b.hourly.slice();
}
function dailyCloses(sym) {
  const b = bars[sym]; if (!b || !b.daily.length) return [];
  return b.daily.map(x => x.c);
}

let finnhubWs = null, wsGen = 0, wsRetry = 5000, wsReconnectTimer = null;
function connectWs() {
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (finnhubWs) { try { finnhubWs.removeAllListeners(); finnhubWs.terminate(); } catch (e) {} }
  const gen = ++wsGen;
  log('[WS] connecting to Finnhub...');
  finnhubWs = new WebSocket(`wss://ws.finnhub.io?token=${FINNHUB_KEY}`);

  finnhubWs.on('open', () => {
    if (gen !== wsGen) return;
    wsConnected = true; wsRetry = 5000;
    log('[WS] connected');
    WATCHLIST.forEach((s, i) => setTimeout(() => {
      if (gen !== wsGen) return;
      try { finnhubWs.send(JSON.stringify({ type: 'subscribe', symbol: s })); } catch (e) {}
    }, i * 60));
  });
  finnhubWs.on('message', raw => {
    if (gen !== wsGen) return;
    try {
      const msg = JSON.parse(raw);
      if (msg.type !== 'trade' || !msg.data) return;
      msg.data.forEach(t => {
        const sym = t.s, price = t.p;
        if (!sym || !Number.isFinite(price) || price <= 0) return;
        const ex = marketData[sym] || (marketData[sym] = { price, prevClose: price, lastUpdate: 0 });
        ex.price = price; ex.lastUpdate = Date.now();
        ingestTick(sym, price);
      });
    } catch (e) {}
  });
  finnhubWs.on('close', () => { if (gen !== wsGen) return; wsConnected = false; scheduleReconnect(gen); });
  finnhubWs.on('error', e => { if (gen !== wsGen) return; wsConnected = false; log('[WS] error: ' + e.message); scheduleReconnect(gen); });
}
function scheduleReconnect(gen) {
  if (gen !== wsGen) return;
  if (wsReconnectTimer) return;                 // already scheduled — close+error can both fire
  const delay = wsRetry;
  wsRetry = Math.min(wsRetry * 2, 60000);       // back off once per disconnect, not twice
  log(`[WS] reconnecting in ${Math.round(delay / 1000)}s`);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    if (gen === wsGen) connectWs();
  }, delay);
}

function httpsGetJson(url, timeoutMs = 8000) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; clearTimeout(th); resolve(v); };
    const req = https.get(url, res => {
      let data = '';
      res.on('data', d => (data += d));
      res.on('end', () => { try { finish(JSON.parse(data)); } catch { finish(null); } });
    });
    req.on('error', () => finish(null));
    // Hard timeout — if Finnhub stalls mid-response the request is destroyed and
    // resolves null, so seedQuotes/seedCandles can never block connectWs() forever.
    const th = setTimeout(() => { if (!done) { req.destroy(); finish(null); } }, timeoutMs);
  });
}
// Seed prevClose for daily-move context
async function seedQuotes() {
  for (const sym of WATCHLIST) {
    const q = await httpsGetJson(`https://finnhub.io/api/v1/quote?symbol=${sym}&token=${FINNHUB_KEY}`);
    if (q && Number.isFinite(q.c) && q.c > 0) {
      marketData[sym] = marketData[sym] || { price: q.c, prevClose: q.pc || q.c, lastUpdate: Date.now() };
      marketData[sym].prevClose = q.pc || q.c;
      if (!marketData[sym].price) marketData[sym].price = q.c;
    }
    await sleep(400);
  }
  log('[DATA] quotes seeded');
}
// Seed hourly + daily candles for warm-start indicators (premium on some Finnhub
// plans — degrades gracefully: the bot then builds hourly bars live from the WS).
async function seedCandles() {
  const now = Math.floor(Date.now() / 1000);
  let hourlyOk = 0, dailyOk = 0;
  // Finnhub free tier allows ~60 calls/min. This is TWO calls per symbol, so we
  // space EACH call ~1.2s apart (~50 calls/min worst case). 10 symbols × 2 × 1.2s
  // ≈ 24s to fully seed — slow but it never trips a 429 and leaves the strategy
  // stuck in "warming-up".
  for (const sym of WATCHLIST) {
    const b = ensureBar(sym);
    await sleep(1200);
    // 60-min candles, ~60 days
    const h = await httpsGetJson(`https://finnhub.io/api/v1/stock/candle?symbol=${sym}&resolution=60&from=${now - 60 * 86400}&to=${now}&token=${FINNHUB_KEY}`);
    if (h && h.s === 'ok' && Array.isArray(h.c)) {
      b.hourly = h.c.map((c, i) => ({ t: h.t[i], o: h.o[i], h: h.h[i], l: h.l[i], c })).slice(-400);
      hourlyOk++;
    }
    await sleep(1200);
    // daily candles, ~200 days, for the EMA(50) trend filter
    const d = await httpsGetJson(`https://finnhub.io/api/v1/stock/candle?symbol=${sym}&resolution=D&from=${now - 200 * 86400}&to=${now}&token=${FINNHUB_KEY}`);
    if (d && d.s === 'ok' && Array.isArray(d.c)) {
      b.daily = d.c.map((c, i) => ({ t: d.t[i], o: d.o[i], h: d.h[i], l: d.l[i], c })).slice(-160);
      dailyOk++;
    }
  }
  log(`[DATA] candle seed — hourly:${hourlyOk}/${WATCHLIST.length} daily:${dailyOk}/${WATCHLIST.length}` +
      (dailyOk === 0 ? '  (daily filter degraded — your Finnhub plan may gate /stock/candle; bot will build hourly bars live)' : ''));
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ════════════════════════════════════════════════════════════════════════════
//  STRATEGY — the analysis engine (long-only)
// ════════════════════════════════════════════════════════════════════════════
function crossUpAgeBars(closes) {
  // returns how many bars ago EMA9 crossed above EMA21 (0 = this bar), or -1 if
  // it isn't currently above, or Infinity if above but no recent cross found.
  const fast = STRATEGY.EMA_FAST, slow = STRATEGY.EMA_SLOW;
  if (closes.length < slow + 2) return -1;
  const fNow = ema(closes, fast), sNow = ema(closes, slow);
  if (fNow === null || sNow === null || fNow <= sNow) return -1;
  for (let back = 1; back <= STRATEGY.CROSS_LOOKBACK + 1; back++) {
    const sub = closes.slice(0, closes.length - back);
    const f = ema(sub, fast), s = ema(sub, slow);
    if (f === null || s === null) break;
    if (f <= s) return back - 1;   // crossed up `back-1` bars ago relative to now
  }
  return Infinity;                 // above but cross is older than lookback (stale)
}
function dailyTrendUp(sym) {
  const dc = dailyCloses(sym);
  if (dc.length < STRATEGY.DAILY_TREND_EMA + 1) return { ok: true, degraded: true }; // allow, flag
  const e = ema(dc, STRATEGY.DAILY_TREND_EMA);
  if (e === null) return { ok: true, degraded: true };
  return { ok: dc[dc.length - 1] > e, degraded: false };
}
function evaluateLongSignal(sym) {
  if (!STRATEGY_GATE) return { long: true, detail: 'gate-off', a: atr(hourlyOHLC(sym)) };
  const closes = hourlyCloses(sym);
  if (closes.length < STRATEGY.EMA_SLOW + 2) return { long: false, detail: 'warming-up', a: null };

  const fast = ema(closes, STRATEGY.EMA_FAST);
  const slow = ema(closes, STRATEGY.EMA_SLOW);
  const r    = rsi(closes, STRATEGY.RSI_PERIOD);
  const a    = atr(hourlyOHLC(sym));
  const price = marketData[sym]?.price ?? closes[closes.length - 1];
  const age  = crossUpAgeBars(closes);
  const daily = dailyTrendUp(sym);

  const trendUp   = fast !== null && slow !== null && fast > slow;
  const freshCross = age >= 0 && age <= STRATEGY.CROSS_LOOKBACK;
  const momentumOk = r >= STRATEGY.RSI_MIN && r <= STRATEGY.RSI_MAX;
  const structureOk = slow !== null && price >= slow;

  const long = trendUp && freshCross && momentumOk && daily.ok && structureOk && a !== null && a > 0;
  return {
    long, a, rsi: r,
    detail: `EMA${trendUp ? '↑' : '↓'} cross${age === Infinity ? '·stale' : '@' + age} RSI${r.toFixed(0)} ` +
            `daily${daily.ok ? (daily.degraded ? '·n/a' : '↑') : '↓'}`,
  };
}

// ════════════════════════════════════════════════════════════════════════════
//  COMPLIANCE
// ════════════════════════════════════════════════════════════════════════════
// settle pending cash whose settleDate has arrived (called on date roll + startup)
function settleCash() {
  const today = etParts().dateStr;
  const stillPending = [];
  let settledNow = 0;
  for (const p of portfolio.pending) {
    if (p.settleDate <= today) { portfolio.settledCash += p.amount; settledNow += p.amount; }
    else stillPending.push(p);
  }
  portfolio.pending = stillPending;
  if (settledNow > 0) log(`[SETTLE] $${settledNow.toFixed(2)} settled and available`);
}
function dayTradesInWindow() {
  // count day trades within the rolling last 5 business days
  const today = etParts().dateStr;
  const windowStart = addBusinessDays(today, -5 + 1); // inclusive 5-day window
  return compliance.dayTrades.filter(dt => dt.date >= windowStart).length;
}
function recordDayTradeIfNeeded(sym, openDate) {
  const today = etParts().dateStr;
  if (openDate === today) {
    compliance.dayTrades.push({ symbol: sym, date: today, ts: Date.now() });
    if (compliance.dayTrades.length > 200) compliance.dayTrades = compliance.dayTrades.slice(-200);
  }
}
// May we OPEN a new position right now? (cash availability + compliance)
// Both modes gate on settledCash, the true spendable balance: in cash mode it
// excludes unsettled proceeds (no freeriding); in margin mode it equals cash.
function canOpen(costEstimate) {
  if (costEstimate > portfolio.settledCash + 1e-6) {
    if (ACCOUNT === 'cash') { compliance.goodFaithBlocks++; return { ok: false, reason: 'unsettled-cash' }; }
    return { ok: false, reason: 'insufficient-cash' };
  }
  return { ok: true };
}
// May we voluntarily CLOSE this position right now without breaking the PDT cap?
// (protective hard stops are always allowed — capital protection comes first.)
function canVoluntarilyClose(pos) {
  if (ACCOUNT === 'cash') return { ok: true };           // PDT does not apply to cash accounts
  const today = etParts().dateStr;
  if (pos.openDate !== today) return { ok: true };        // not a day trade
  if (STYLE === 'swing') { compliance.pdtBlocks++; return { ok: false, reason: 'swing-no-same-day' }; }
  if (dayTradesInWindow() < MAX_DAY_TRADES) return { ok: true };
  compliance.pdtBlocks++;
  return { ok: false, reason: 'pdt-cap' };
}

// ════════════════════════════════════════════════════════════════════════════
//  RISK / SIZING
// ════════════════════════════════════════════════════════════════════════════
function equity() {
  let v = portfolio.cash;
  for (const [sym, p] of Object.entries(portfolio.positions)) {
    const price = marketData[sym]?.price || p.entry;
    v += price * p.qty;
  }
  // pending (unsettled) cash is already inside portfolio.cash; don't double count
  return v;
}
function sizePosition(sym, entry, stop) {
  const eq = equity();
  const perShareRisk = entry - stop;
  if (perShareRisk <= 0) return 0;
  let dollarRisk = eq * RISK_PER_TRADE;
  if (risk.safeMode) dollarRisk *= 0.5;
  // loss-streak de-risking
  dollarRisk *= Math.max(0.5, 1 - risk.consecutiveLosses * 0.15);

  let qty = dollarRisk / perShareRisk;
  // notional cap
  const maxNotional = eq * MAX_POSITION_PCT;
  if (qty * entry > maxNotional) qty = maxNotional / entry;
  // cash cap — settledCash is the true spendable balance in BOTH modes
  // (openLong deducts it for both; margin keeps it equal to cash, cash keeps it
  // below cash by the unsettled amount). Keeps sizing consistent with canOpen().
  const cashAvail = portfolio.settledCash;
  if (qty * entry > cashAvail) qty = cashAvail / entry;

  if (FRACTIONAL) return Math.max(0, Math.floor(qty * 1000) / 1000);  // 0.001-share resolution
  return Math.max(0, Math.floor(qty));
}
function killSwitch() {
  if (!wsConnected) return 'WS disconnected';
  const now = Date.now();
  let stale = 0;
  WATCHLIST.forEach(s => { const d = marketData[s]; if (d && now - d.lastUpdate > STALE_MS) stale++; });
  if (stale > WATCHLIST.length / 2) return `${stale}/${WATCHLIST.length} prices stale`;
  if (risk.consecutiveLosses >= risk.maxConsecutiveLosses) return `${risk.consecutiveLosses} losses — cooling off`;
  return null;
}

// ════════════════════════════════════════════════════════════════════════════
//  EXECUTION
// ════════════════════════════════════════════════════════════════════════════
const liveOrders = [];
function routeBroker(sym, side, qty) {
  if (!LIVE_TRADING || !qty) return;
  broker.submitOrder({ symbol: sym, side, qty: FRACTIONAL ? qty : Math.round(qty), type: 'market', tif: 'day' })
    .then(r => {
      liveOrders.push({ ts: new Date().toISOString(), sym, side, qty, ok: r.ok, status: r.status || null, error: r.error || null });
      if (liveOrders.length > 100) liveOrders.shift();
      log(r.ok ? `[BROKER] ${side} ${sym} ×${qty} → ${r.status}` : `[BROKER] ${side} ${sym} FAILED: ${r.error}`);
    });
}
function buyFill(price) { return price * (1 + FRICTION); }
function sellFill(price) { return price * (1 - FRICTION); }

function openLong(sym, sig) {
  if (portfolio.positions[sym]) return false;          // one position per symbol
  if (Object.keys(portfolio.positions).length >= MAX_POSITIONS) return false;
  const px = marketData[sym]?.price;
  if (!Number.isFinite(px) || px <= 0 || !sig.a) return false;

  const entry = buyFill(px);
  const stop  = entry - STRATEGY.STOP_ATR_MULT * sig.a;
  const target = entry + STRATEGY.TP_ATR_MULT * sig.a;
  const qty = sizePosition(sym, entry, stop);
  if (qty <= 0) return false;

  const cost = entry * qty;
  const gate = canOpen(cost);
  if (!gate.ok) { log(`[SKIP] ${sym} open blocked (${gate.reason})`); return false; }

  // Deduct cash on open. settledCash mirrors spendable capital for BOTH modes so
  // it never drifts: cash mode credits proceeds back via the settlement queue,
  // margin mode credits them back immediately on close (see closeLong).
  portfolio.cash -= cost;
  portfolio.settledCash -= cost;

  portfolio.positions[sym] = {
    qty, entry, stop, target, atrEntry: sig.a, peak: entry, trail: stop,
    openedAt: Date.now(), openDate: etParts().dateStr,
  };
  routeBroker(sym, 'buy', qty);
  log(`[OPEN] ${sym} ×${qty} @ $${entry.toFixed(2)} stop $${stop.toFixed(2)} tgt $${target.toFixed(2)} | ${sig.detail}`);
  queueSave();
  return true;
}

function closeLong(sym, reason) {
  const p = portfolio.positions[sym];
  if (!p) return;
  const px = marketData[sym]?.price || p.entry;
  const exit = sellFill(px);
  const proceeds = exit * p.qty;
  const pnl = (exit - p.entry) * p.qty;

  // cash accounting + settlement
  portfolio.cash += proceeds;
  if (ACCOUNT === 'cash') {
    // Cash account: proceeds are unsettled until T+SETTLE_DAYS. settledCash is
    // NOT credited here — settleCash() moves it over once the date arrives.
    const settleDate = addBusinessDays(etParts().dateStr, SETTLE_DAYS);
    portfolio.pending.push({ amount: proceeds, settleDate });
  } else {
    // Margin account: no settlement wait — proceeds are spendable immediately.
    portfolio.settledCash += proceeds;
  }

  recordDayTradeIfNeeded(sym, p.openDate);

  risk.dailyRealizedPnL += pnl;
  if (pnl < 0) { risk.consecutiveLosses++; } else { risk.consecutiveLosses = 0; }

  portfolio.closed.push({
    symbol: sym, qty: p.qty, entry: +p.entry.toFixed(4), exit: +exit.toFixed(4),
    pnl: +pnl.toFixed(2), pnlPct: +(((exit - p.entry) / p.entry) * 100).toFixed(2),
    reason, openDate: p.openDate, closeDate: etParts().dateStr,
    heldHours: +((Date.now() - p.openedAt) / 3600000).toFixed(1),
  });
  if (portfolio.closed.length > 200) portfolio.closed = portfolio.closed.slice(-200);

  delete portfolio.positions[sym];
  routeBroker(sym, 'sell', p.qty);
  log(`[CLOSE] ${sym} @ $${exit.toFixed(2)} P&L $${pnl.toFixed(2)} (${reason})`);
  queueSave();
}

// ════════════════════════════════════════════════════════════════════════════
//  POSITION MANAGEMENT — exits
// ════════════════════════════════════════════════════════════════════════════
function manageOpen() {
  for (const sym of Object.keys(portfolio.positions)) {
    const p = portfolio.positions[sym];
    const px = marketData[sym]?.price;
    if (!Number.isFinite(px)) continue;

    p.peak = Math.max(p.peak, px);
    const R = p.entry - p.stop;                       // 1R in $/share
    const a = atr(hourlyOHLC(sym)) || p.atrEntry;

    // trailing stop arms after +1R of progress
    if (px - p.entry >= R) {
      const newTrail = px - STRATEGY.STOP_ATR_MULT * a;
      if (newTrail > p.trail) p.trail = newTrail;
    }

    // --- protective exits (always allowed, even if same-day) ---
    if (px <= p.stop)  { closeLong(sym, 'stop'); continue; }
    if (px <= p.trail && p.trail > p.entry) { closeLong(sym, 'trail'); continue; }

    // --- discretionary exits (respect PDT/swing rules) ---
    const closes = hourlyCloses(sym);
    const fast = ema(closes, STRATEGY.EMA_FAST), slow = ema(closes, STRATEGY.EMA_SLOW);
    const heldBars = (Date.now() - p.openedAt) / 3600000;
    const trendExit = fast !== null && slow !== null && fast < slow;
    const tpHit     = px >= p.target;
    const timeStop  = heldBars > STRATEGY.MAX_HOLD_BARS && (px - p.entry) < 0.3 * R;

    if (tpHit || trendExit || timeStop) {
      const gate = canVoluntarilyClose(p);
      if (gate.ok) {
        closeLong(sym, tpHit ? 'take-profit' : trendExit ? 'trend-exit' : 'time-stop');
      } else {
        // we want to exit but doing so today would be a day trade we can't make —
        // tighten the protective stop to just under price and wait for tomorrow.
        p.trail = Math.max(p.trail, px - 0.5 * STRATEGY.STOP_ATR_MULT * a);
      }
    }
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  MAIN EVALUATION
// ════════════════════════════════════════════════════════════════════════════
function evaluate() {
  // date roll → reset daily counters + settle cash
  const today = etParts().dateStr;
  if (risk.dailyResetDate !== today) {
    risk.dailyResetDate = today;
    risk.dailyRealizedPnL = 0;
    settleCash();
  }

  // risk gates (run even when closed so drawdown/safe-mode stay current)
  const eq = equity();
  risk.peakEquity = Math.max(risk.peakEquity, eq);
  risk.drawdown = risk.peakEquity > 0 ? Math.max(0, (risk.peakEquity - eq) / risk.peakEquity) : 0;
  risk.safeMode = risk.drawdown >= MAX_DRAWDOWN * 0.5;
  risk.halted   = risk.drawdown >= MAX_DRAWDOWN;

  if (!marketOpen()) return;

  // manage exits first
  manageOpen();

  // entry gates
  if (risk.halted) return;
  if (risk.dailyRealizedPnL <= -DAILY_LOSS_LIMIT * equity()) return;  // daily loss limit (% of equity)
  const kill = killSwitch();
  if (kill) { if (Date.now() - (evaluate._lastKill || 0) > 60000) { evaluate._lastKill = Date.now(); log('[KILL] entries paused: ' + kill); } return; }
  if (nearClose()) return;                       // don't initiate in the last 15 min
  if (Object.keys(portfolio.positions).length >= MAX_POSITIONS) return;

  // rank candidates by RSI strength within band, take the best that pass
  const candidates = [];
  for (const sym of WATCHLIST) {
    if (portfolio.positions[sym]) continue;
    const sig = evaluateLongSignal(sym);
    if (sig.long) candidates.push({ sym, sig });
  }
  candidates.sort((a, b) => (b.sig.rsi || 0) - (a.sig.rsi || 0));
  for (const c of candidates) {
    if (Object.keys(portfolio.positions).length >= MAX_POSITIONS) break;
    openLong(c.sym, c.sig);
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  GOAL TRACKER + HONEST PROJECTION
// ════════════════════════════════════════════════════════════════════════════
function goalStatus() {
  const eq = equity();
  const progress = (eq - START_CAPITAL) / (GOAL - START_CAPITAL);
  const totalReturnNeeded = GOAL / START_CAPITAL;            // 25x
  // realized stats
  const wins = portfolio.closed.filter(t => t.pnl > 0).length;
  const losses = portfolio.closed.filter(t => t.pnl <= 0).length;
  const n = wins + losses;
  const winRate = n > 0 ? wins / n : null;

  // ACTUAL average gain per closed trade, taken from the trade record (not a guess)
  const actualAvgEdge = n > 0
    ? portfolio.closed.reduce((s, t) => s + (t.pnlPct || 0) / 100, 0) / n
    : null;
  // Trades-to-25x: use the real measured edge once it's positive; otherwise fall
  // back to an explicitly-labelled illustrative 1% so the field is never blank.
  const usableEdge = (actualAvgEdge !== null && actualAvgEdge > 0) ? actualAvgEdge : 0.01;
  const tradesTo25x = Math.ceil(Math.log(totalReturnNeeded) / Math.log(1 + usableEdge));

  return {
    startCapital: START_CAPITAL, goal: GOAL, equity: +eq.toFixed(2),
    progressPct: +(progress * 100).toFixed(1),
    multipleNeeded: +totalReturnNeeded.toFixed(1),
    realized: {
      wins, losses, closedTrades: n,
      winRate: winRate === null ? null : +(winRate * 100).toFixed(1),
      avgEdgePct: actualAvgEdge === null ? null : +(actualAvgEdge * 100).toFixed(2),
    },
    projectedTradesTo25x: tradesTo25x,
    projectionBasis: (actualAvgEdge !== null && actualAvgEdge > 0)
      ? `measured edge (${(actualAvgEdge * 100).toFixed(2)}%/trade over ${n} trades)`
      : 'illustrative 1%/trade (no positive track record yet)',
    realityCheck:
      'A 25× goal is extraordinary. No strategy can promise it, and chasing it ' +
      'with leverage or oversized bets is the fastest way to lose the $1,000. ' +
      'EMBER optimizes for survival + disciplined compounding, not a guaranteed number.',
  };
}

// ════════════════════════════════════════════════════════════════════════════
//  PERSISTENCE
// ════════════════════════════════════════════════════════════════════════════
let _saveT = null;
function queueSave() { if (_saveT) return; _saveT = setTimeout(() => { _saveT = null; saveState(); }, 1500); }
function saveState() {
  try {
    fs.writeFileSync(BACKUP_FILE, JSON.stringify({ portfolio, risk, compliance, ts: Date.now() }, null, 2));
  } catch (e) { log('[SAVE] failed: ' + e.message); }
}
function loadState() {
  try {
    if (!fs.existsSync(BACKUP_FILE)) return;
    const s = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
    if (s.portfolio) portfolio = s.portfolio;
    if (s.risk) risk = { ...risk, ...s.risk };
    if (s.compliance) compliance = { ...compliance, ...s.compliance, account: ACCOUNT, style: STYLE };
    log('[STATE] restored from disk');
  } catch (e) { log('[STATE] load failed: ' + e.message); }
}

// ════════════════════════════════════════════════════════════════════════════
//  HTTP API
// ════════════════════════════════════════════════════════════════════════════
app.get('/api/state', (req, res) => {
  const positions = Object.entries(portfolio.positions).map(([sym, p]) => {
    const px = marketData[sym]?.price || p.entry;
    return {
      symbol: sym, qty: p.qty, entry: +p.entry.toFixed(2), price: +px.toFixed(2),
      stop: +p.stop.toFixed(2), trail: +p.trail.toFixed(2), target: +p.target.toFixed(2),
      pnl: +(((px - p.entry) * p.qty)).toFixed(2),
      pnlPct: +(((px - p.entry) / p.entry) * 100).toFixed(2),
      openDate: p.openDate, heldHours: +((Date.now() - p.openedAt) / 3600000).toFixed(1),
    };
  });
  res.json({
    mode: LIVE_TRADING ? `LIVE (${broker.name})` : 'SIM',
    account: ACCOUNT, style: STYLE, marketOpen: marketOpen(),
    equity: +equity().toFixed(2), cash: +portfolio.cash.toFixed(2),
    settledCash: +portfolio.settledCash.toFixed(2),
    pendingSettlement: +portfolio.pending.reduce((s, p) => s + p.amount, 0).toFixed(2),
    pending: portfolio.pending,
    risk: { drawdownPct: +(risk.drawdown * 100).toFixed(1), safeMode: risk.safeMode, halted: risk.halted,
            dailyRealizedPnL: +risk.dailyRealizedPnL.toFixed(2), consecutiveLosses: risk.consecutiveLosses },
    compliance: {
      account: ACCOUNT, style: STYLE,
      dayTradesLast5BizDays: dayTradesInWindow(), pdtCap: ACCOUNT === 'margin' ? MAX_DAY_TRADES : 'n/a (cash)',
      goodFaithBlocks: compliance.goodFaithBlocks, pdtBlocks: compliance.pdtBlocks,
    },
    positions, closed: portfolio.closed.slice(-30).reverse(),
    goal: goalStatus(),
    strategy: { ...STRATEGY, gate: STRATEGY_GATE, riskPerTrade: RISK_PER_TRADE, maxPositions: MAX_POSITIONS },
  });
});
app.get('/api/logs', (req, res) => res.json({ logs: logBuffer.slice(-150) }));
app.get('/api/health', (req, res) => res.json({ ok: true, ws: wsConnected, mode: LIVE_TRADING ? 'live' : 'sim', version: '1.0' }));
app.get('/api/broker', async (req, res) => {
  const acct = LIVE_TRADING ? await broker.getAccount() : { ok: true, note: 'sim mode' };
  res.json({ broker: broker.name, isLive: broker.isLive, account: acct, recentOrders: liveOrders.slice(-20) });
});
app.post('/api/halt', (req, res) => { risk.halted = String(req.query.stop) !== 'false'; log(`[CONTROL] halt=${risk.halted}`); res.json({ halted: risk.halted }); });

// ════════════════════════════════════════════════════════════════════════════
//  STARTUP
// ════════════════════════════════════════════════════════════════════════════
function start() {
  app.listen(PORT, async () => {
    console.log(`\n🔥 EMBER — Spark v1.0 on port ${PORT}`);
  console.log(`[MODE] ${LIVE_TRADING ? `🔴 LIVE via ${broker.name}` : '🟢 SIM (no real orders)'} | account=${ACCOUNT} | style=${STYLE}`);
  console.log(`[STRATEGY] EMA(${STRATEGY.EMA_FAST}/${STRATEGY.EMA_SLOW}) + RSI(${STRATEGY.RSI_PERIOD}) on 1h, daily EMA(${STRATEGY.DAILY_TREND_EMA}) filter`);
  console.log(`[RISK] ${(RISK_PER_TRADE * 100).toFixed(1)}%/trade · max ${MAX_POSITIONS} positions · daily loss ${(DAILY_LOSS_LIMIT * 100).toFixed(0)}% · max DD ${(MAX_DRAWDOWN * 100).toFixed(0)}%`);
  if (ACCOUNT === 'cash') console.log(`[COMPLIANCE] cash account — only settled cash is deployable (T+${SETTLE_DAYS}); PDT rule does not apply.`);
  else console.log(`[COMPLIANCE] margin account — capped at ${MAX_DAY_TRADES} day trades / 5 business days (PDT).`);

  loadState();
  settleCash();
  await seedQuotes();
  await seedCandles();
  connectWs();

  setInterval(evaluate, 15000);           // main loop every 15s
  setInterval(saveState, 300000);         // periodic save
    console.log('[STARTUP] EMBER online — paper by default. Review EMBER_GUIDE.md before going live.\n');
  });
}

// Run the server only when executed directly; export internals for testing.
if (require.main === module) {
  start();
}
module.exports = {
  ema, rsi, atr, crossUpAgeBars, addBusinessDays, evaluateLongSignal,
  openLong, closeLong, manageOpen, sizePosition, settleCash, equity,
  dayTradesInWindow, canVoluntarilyClose, canOpen, goalStatus,
  _state: () => ({ portfolio, risk, compliance, marketData, bars }),
  _inject: (md, b) => { marketData = md; bars = b; },
  _reset: () => {
    portfolio = { cash: START_CAPITAL, settledCash: START_CAPITAL, pending: [], positions: {}, closed: [] };
    risk = { peakEquity: START_CAPITAL, drawdown: 0, dailyRealizedPnL: 0, dailyResetDate: null,
             consecutiveLosses: 0, maxConsecutiveLosses: 4, safeMode: false, halted: false };
    compliance = { account: ACCOUNT, style: STYLE, dayTrades: [], goodFaithBlocks: 0, pdtBlocks: 0 };
    marketData = {};   // clear injected prices so scenarios can't share stale data
    bars = {};         // clear injected bars (e.g. a prior scenario's bearish daily series)
  },
  STRATEGY,
};

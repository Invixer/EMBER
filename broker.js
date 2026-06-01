// ════════════════════════════════════════════════════════════════════════════
//  EMBER — Broker Adapter  (broker.js)
//  Zero-dependency execution bridge. Routes EMBER orders to a real brokerage
//  ONLY after EMBER's own risk + compliance pipeline has approved them.
//
//  Brokers (set with the BROKER env var):
//    • "paper"  — internal acknowledger. No external account. Lets you test the
//                 full pipeline end-to-end with NO brokerage account. (default)
//    • "alpaca" — Alpaca Markets REST. Same code for Alpaca PAPER and LIVE
//                 (different base URL + keys).
//
//  Credentials come ONLY from environment variables — never hard-code keys.
//    APCA_API_KEY_ID       Alpaca key id
//    APCA_API_SECRET_KEY   Alpaca secret
//    ALPACA_PAPER          "true" (default) → paper-api.alpaca.markets
//                          "false"          → api.alpaca.markets (REAL MONEY)
//
//  IMPORTANT: open a CASH account at the broker for a sub-$25k balance if you
//  want to side-step the Pattern Day Trader rule entirely. EMBER models a cash
//  account by default (see server.js ACCOUNT=cash). Picking the account type at
//  the brokerage is something YOU do when you open the account — the bot can't.
//
//  Every method returns a Promise and never throws raw — errors resolve to
//  { ok:false, error } so the caller decides what to do.
// ════════════════════════════════════════════════════════════════════════════
'use strict';
const https = require('https');

function httpsJson(method, urlString, headers, body) {
  return new Promise(resolve => {
    let url;
    try { url = new URL(urlString); }
    catch (e) { return resolve({ ok: false, status: 0, error: 'bad-url:' + e.message }); }

    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      method,
      hostname: url.hostname,
      path: url.pathname + url.search,
      headers: { 'Content-Type': 'application/json', ...headers },
      timeout: 10000,
    };
    if (payload) opts.headers['Content-Length'] = Buffer.byteLength(payload);

    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    const req = https.request(opts, res => {
      let data = '';
      res.on('data', d => (data += d));
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = { raw: data }; }
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        finish({ ok, status: res.statusCode, data: parsed,
                 error: ok ? null : (parsed && (parsed.message || parsed.raw)) || ('http-' + res.statusCode) });
      });
    });
    // timeout fires 'timeout' then destroy() triggers 'error' — the done-guard
    // ensures only the first of those resolves the promise.
    req.on('error',   e => finish({ ok: false, status: 0, error: e.message }));
    req.on('timeout', () => { req.destroy(); finish({ ok: false, status: 0, error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

// ── PAPER adapter — no external account, echoes acknowledgements ───────────
function makePaperBroker() {
  let counter = 0;
  return {
    name: 'paper',
    isLive: false,
    configured: true,
    async submitOrder({ symbol, side, qty, type = 'market', limitPrice = null }) {
      counter += 1;
      return { ok: true, id: `paper-${Date.now()}-${counter}`, symbol, side, qty, type,
               limitPrice, status: 'accepted', note: 'paper acknowledger — no real order placed' };
    },
    async getAccount() {
      return { ok: true, cash: null, equity: null, buying_power: null,
               note: 'paper broker has no real account; EMBER tracks sim cash internally' };
    },
    async getClock() { return { ok: true, is_open: null, note: 'paper broker — no clock' }; },
    async getPositions() { return { ok: true, positions: [] }; },
    async closePosition(symbol) { return { ok: true, symbol, status: 'close-acknowledged' }; },
    async cancelAll() { return { ok: true, status: 'cancel-all-acknowledged' }; },
  };
}

// ── ALPACA adapter — real REST (paper or live by base URL) ─────────────────
function makeAlpacaBroker() {
  const keyId   = process.env.APCA_API_KEY_ID || '';
  const secret  = process.env.APCA_API_SECRET_KEY || '';
  const isPaper = (process.env.ALPACA_PAPER || 'true').toLowerCase() !== 'false';
  const base    = isPaper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';
  const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret };
  const configured = !!(keyId && secret);

  function guard() {
    if (!configured) return { ok: false, error: 'alpaca-keys-missing (set APCA_API_KEY_ID / APCA_API_SECRET_KEY)' };
    return null;
  }

  return {
    name: isPaper ? 'alpaca-paper' : 'alpaca-LIVE',
    isLive: !isPaper,
    configured,
    async submitOrder({ symbol, side, qty, type = 'market', limitPrice = null, tif = 'day' }) {
      const g = guard(); if (g) return g;
      if (!symbol || !side || !qty || qty < 1) return { ok: false, error: 'bad-order-params' };
      const body = { symbol, qty: String(qty), side, type, time_in_force: tif };
      if (type === 'limit' && limitPrice) body.limit_price = String(limitPrice);
      const r = await httpsJson('POST', `${base}/v2/orders`, headers, body);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      return { ok: true, id: r.data.id, symbol, side, qty, type, status: r.data.status,
               submittedAt: r.data.submitted_at };
    },
    async getAccount() {
      const g = guard(); if (g) return g;
      const r = await httpsJson('GET', `${base}/v2/account`, headers, null);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      const a = r.data;
      return { ok: true, cash: parseFloat(a.cash), equity: parseFloat(a.equity),
               buying_power: parseFloat(a.buying_power), status: a.status,
               account_blocked: a.account_blocked, trading_blocked: a.trading_blocked,
               pattern_day_trader: a.pattern_day_trader,
               daytrade_count: a.daytrade_count };
    },
    async getClock() {
      const g = guard(); if (g) return g;
      const r = await httpsJson('GET', `${base}/v2/clock`, headers, null);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      return { ok: true, is_open: r.data.is_open, next_open: r.data.next_open, next_close: r.data.next_close };
    },
    async getPositions() {
      const g = guard(); if (g) return g;
      const r = await httpsJson('GET', `${base}/v2/positions`, headers, null);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      const positions = (Array.isArray(r.data) ? r.data : []).map(p => ({
        symbol: p.symbol, qty: parseFloat(p.qty), side: p.side,
        avg_entry_price: parseFloat(p.avg_entry_price),
        market_value: parseFloat(p.market_value), unrealized_pl: parseFloat(p.unrealized_pl),
      }));
      return { ok: true, positions };
    },
    async closePosition(symbol) {
      const g = guard(); if (g) return g;
      const r = await httpsJson('DELETE', `${base}/v2/positions/${encodeURIComponent(symbol)}`, headers, null);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      return { ok: true, symbol, status: 'close-submitted' };
    },
    async cancelAll() {
      const g = guard(); if (g) return g;
      const r = await httpsJson('DELETE', `${base}/v2/orders`, headers, null);
      if (!r.ok) return { ok: false, error: r.error, status: r.status };
      return { ok: true, status: 'all-orders-cancelled' };
    },
  };
}

function createBroker() {
  const choice = (process.env.BROKER || 'paper').toLowerCase();
  if (choice === 'alpaca') return makeAlpacaBroker();
  return makePaperBroker();
}

module.exports = { createBroker };

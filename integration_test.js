'use strict';
process.env.FINNHUB_KEY = process.env.FINNHUB_KEY || 'dummy';
const E = require('./server.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (extra ? '  →  ' + extra : '')); } }

function mkBars(closes) {
  return closes.map((c, i) => ({ t: i * 3600, o: i ? closes[i - 1] : c, h: Math.max(c, i ? closes[i - 1] : c) + 0.2, l: Math.min(c, i ? closes[i - 1] : c) - 0.2, c }));
}
function buildSignalBars(price0Adjust = 0) {
  const closes = [];
  for (let i = 0; i < 26; i++) closes.push(40 + (i % 2 === 0 ? 0.25 : -0.25));
  let last = closes[closes.length - 1];
  for (let i = 0; i < 3; i++) { last += 0.6; closes.push(last); }
  return { closes, last };
}
function inject(sym, price, closes) {
  const md = {}; md[sym] = { price, prevClose: closes[closes.length - 2], lastUpdate: Date.now() };
  const b = {}; b[sym] = { hourly: mkBars(closes), daily: [], _hourKey: null, _forming: null };
  E._inject(md, b);
}

// ─────────────────────────────────────────────────────────────────────────
console.log('\nSCENARIO A — open then STOP-OUT (cash settlement + compliance)');
E._reset();
{
  const { closes, last } = buildSignalBars();
  inject('AAA', last, closes);
  const sig = E.evaluateLongSignal('AAA');
  ok('signal is long', sig.long === true, JSON.stringify(sig.detail));
  const opened = E.openLong('AAA', sig);
  const st1 = E._state();
  ok('position opened', opened === true && !!st1.portfolio.positions['AAA']);
  ok('settled cash was debited on open', st1.portfolio.settledCash < 1000 - 0.5, 'settled=' + st1.portfolio.settledCash.toFixed(2));
  const pos = st1.portfolio.positions['AAA'];
  ok('stop is below entry, target above', pos.stop < pos.entry && pos.target > pos.entry);

  // drive price below the stop and manage
  const md = {}; md['AAA'] = { price: pos.stop - 0.5, prevClose: closes[closes.length - 2], lastUpdate: Date.now() };
  const b = {}; b['AAA'] = { hourly: mkBars(closes), daily: [], _hourKey: null, _forming: null };
  E._inject(md, b);
  E.manageOpen();
  const st2 = E._state();
  ok('position closed after breaching stop', !st2.portfolio.positions['AAA']);
  ok('one closed trade recorded, reason=stop', st2.portfolio.closed.length === 1 && st2.portfolio.closed[0].reason === 'stop', JSON.stringify(st2.portfolio.closed[0]));
  ok('stop-out booked a loss', st2.portfolio.closed[0].pnl < 0);
  ok('proceeds went to PENDING settlement (cash account)', st2.portfolio.pending.length === 1 && st2.portfolio.pending[0].amount > 0);
  ok('settled cash NOT immediately credited (no freeriding)', Math.abs(st2.portfolio.settledCash - st1.portfolio.settledCash) < 1e-9);
  ok('same-day round trip counted as a day trade', E.dayTradesInWindow() >= 1, 'count=' + E.dayTradesInWindow());
  ok('consecutive-loss counter incremented', st2.risk.consecutiveLosses === 1);
}

// ─────────────────────────────────────────────────────────────────────────
console.log('\nSCENARIO B — open then TAKE-PROFIT');
E._reset();
{
  const { closes, last } = buildSignalBars();
  inject('BBB', last, closes);
  const sig = E.evaluateLongSignal('BBB');
  E.openLong('BBB', sig);
  const pos = E._state().portfolio.positions['BBB'];
  // jump price above target
  const md = {}; md['BBB'] = { price: pos.target + 0.5, prevClose: closes[closes.length - 2], lastUpdate: Date.now() };
  const b = {}; b['BBB'] = { hourly: mkBars(closes), daily: [], _hourKey: null, _forming: null };
  E._inject(md, b);
  E.manageOpen();
  const st = E._state();
  ok('position closed at/above target', !st.portfolio.positions['BBB']);
  ok('reason = take-profit', st.portfolio.closed[0] && st.portfolio.closed[0].reason === 'take-profit', JSON.stringify(st.portfolio.closed[0]));
  ok('take-profit booked a gain', st.portfolio.closed[0].pnl > 0);
  ok('winning trade reset loss streak to 0', st.risk.consecutiveLosses === 0);
}

// ─────────────────────────────────────────────────────────────────────────
console.log('\nSCENARIO C — settlement actually frees cash when due');
E._reset();
{
  const st = E._state();
  // simulate a past-dated pending settlement
  st.portfolio.settledCash = 500;
  st.portfolio.pending.push({ amount: 300, settleDate: '2000-01-01' });  // long past → due
  st.portfolio.pending.push({ amount: 200, settleDate: '2999-01-01' });  // far future → not due
  E.settleCash();
  const after = E._state();
  ok('due pending moved to settled cash', Math.abs(after.portfolio.settledCash - 800) < 1e-9, 'settled=' + after.portfolio.settledCash);
  ok('not-yet-due pending remains pending', after.portfolio.pending.length === 1 && after.portfolio.pending[0].amount === 200);
}

// ─────────────────────────────────────────────────────────────────────────
console.log('\nSCENARIO D — daily trend filter blocks longs in a downtrend');
E._reset();
{
  const { closes, last } = buildSignalBars();
  // attach a clearly bearish daily series (price below daily EMA50)
  const daily = []; for (let i = 0; i < 60; i++) daily.push({ t: i, o: 100 - i, h: 101 - i, l: 99 - i, c: 100 - i });
  const md = {}; md['CCC'] = { price: last, prevClose: closes[closes.length - 2], lastUpdate: Date.now() };
  const b = {}; b['CCC'] = { hourly: mkBars(closes), daily, _hourKey: null, _forming: null };
  E._inject(md, b);
  const sig = E.evaluateLongSignal('CCC');
  ok('long blocked when daily trend is down', sig.long === false, JSON.stringify(sig.detail));
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

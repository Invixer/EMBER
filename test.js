'use strict';
// Standalone validation of EMBER's core math (mirrors server.js implementations).
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } }

// ---- indicators (identical to server.js) ----
function ema(v, p) { if (!v || v.length < p) return null; const k = 2 / (p + 1); let e = v[0]; for (let i = 1; i < v.length; i++) e = v[i] * k + e * (1 - k); return e; }
function rsi(v, p = 14) { if (!v || v.length < p + 1) return 50; let g = 0, l = 0; for (let i = v.length - p; i < v.length; i++) { const d = v[i] - v[i - 1]; if (d >= 0) g += d; else l -= d; } if (l === 0) return 100; const rs = (g / p) / (l / p); return 100 - 100 / (1 + rs); }
function atr(o, p = 14) { if (!o || o.length < 2) return null; const look = Math.min(p, o.length - 1); let s = 0; for (let i = o.length - look; i < o.length; i++) { s += Math.max(o[i].h - o[i].l, Math.abs(o[i].h - o[i - 1].c), Math.abs(o[i].l - o[i - 1].c)); } return s / look; }
function crossUpAge(closes, fast = 9, slow = 21, lookback = 3) {
  if (closes.length < slow + 2) return -1;
  const f = ema(closes, fast), s = ema(closes, slow);
  if (f === null || s === null || f <= s) return -1;
  for (let back = 1; back <= lookback + 1; back++) { const sub = closes.slice(0, closes.length - back); const ff = ema(sub, fast), ss = ema(sub, slow); if (ff === null || ss === null) break; if (ff <= ss) return back - 1; }
  return Infinity;
}
function addBusinessDays(dateStr, n) { const d = new Date(dateStr + 'T12:00:00Z'); let added = 0; const dir = n >= 0 ? 1 : -1; const target = Math.abs(n); while (added < target) { d.setUTCDate(d.getUTCDate() + dir); const dow = d.getUTCDay(); if (dow !== 0 && dow !== 6) added++; } return d.toISOString().slice(0, 10); }
function sizePosition(eq, entry, stop, riskPct = 0.02, maxPosPct = 0.34, cash = 1e9) { const r = entry - stop; if (r <= 0) return 0; let q = (eq * riskPct) / r; if (q * entry > eq * maxPosPct) q = (eq * maxPosPct) / entry; if (q * entry > cash) q = cash / entry; return Math.max(0, Math.floor(q)); }

console.log('\nINDICATORS');
ok('EMA returns null before warmup', ema([1, 2, 3], 9) === null);
ok('EMA of flat series equals the value', Math.abs(ema(Array(30).fill(10), 9) - 10) < 1e-9);
ok('RSI of strictly rising series = 100', rsi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], 14) === 100);
ok('RSI of flat series = 100 (no losses) per formula', rsi(Array(20).fill(5), 14) === 100);
{ const falling = []; for (let i = 30; i > 0; i--) falling.push(i); ok('RSI of falling series < 30', rsi(falling, 14) < 30); }

console.log('\nATR');
{ const o = []; for (let i = 0; i < 20; i++) o.push({ o: 100, h: 102, l: 98, c: 100 }); ok('ATR of constant 4-wide bars ≈ 4', Math.abs(atr(o, 14) - 4) < 0.5); }

console.log('\nCROSSOVER DETECTION');
{ // build a series that trends down then rallies hard, crossing up near the end
  const closes = [];
  for (let i = 0; i < 25; i++) closes.push(50 - i * 0.5);   // downtrend → EMA9 below EMA21
  for (let i = 0; i < 7; i++) closes.push(38 + i * 4);      // strong rally → fresh cross up
  const age = crossUpAge(closes);
  ok('fresh up-cross detected within lookback', age >= 0 && age <= 3);
}
{ const closes = Array.from({ length: 40 }, (_, i) => 10 + i); // long steady uptrend
  const age = crossUpAge(closes);
  ok('long-established uptrend flagged as stale (Infinity)', age === Infinity);
}
{ const closes = Array.from({ length: 40 }, (_, i) => 50 - i); // downtrend
  ok('downtrend returns -1 (no long)', crossUpAge(closes) === -1);
}

console.log('\nT+1 SETTLEMENT (business-day math)');
ok('Mon +1 biz day = Tue', addBusinessDays('2026-06-01', 1) === '2026-06-02'); // 2026-06-01 is a Monday
ok('Fri +1 biz day skips weekend to Mon', addBusinessDays('2026-06-05', 1) === '2026-06-08'); // Fri→Mon
ok('rolling 5-biz-day window start from Mon 6/8 = Tue 6/2', addBusinessDays('2026-06-08', -5 + 1) === '2026-06-02');

console.log('\nPERCENT-RISK POSITION SIZING');
{ // $1000 equity, 2% risk = $20 risk. entry $10, stop $9 → $1/share risk → 20 shares
  const q = sizePosition(1000, 10, 9, 0.02, 0.34, 1e9);
  ok('risk-based size = 20 shares ($20 risk / $1)', q === 20);
}
{ // notional cap: entry $10 → 20 shares = $200 notional > 34% of $1000 ($340)? no. lower risk distance
  const q = sizePosition(1000, 10, 9.5, 0.02, 0.34, 1e9); // $0.50 risk → 40 shares = $400 > $340 cap → 34 shares
  ok('notional cap caps oversized position', q === 34);
}
{ // settled-cash cap
  const q = sizePosition(1000, 10, 9, 0.02, 0.34, 50); // only $50 settled → 5 shares
  ok('settled-cash cap limits size', q === 5);
}
{ const q = sizePosition(1000, 10, 10.5, 0.02); ok('inverted stop (>=entry) returns 0', q === 0); }

console.log(`\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

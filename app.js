/* LongTail Backtester — fresh code written 9 Dec 2026 for the CoinGecko x Superteam hackathon.
   No framework, no build step. All market data comes from CoinGecko onchain endpoints
   (network=solana) or from the clearly-labelled synthetic demo / repo snapshot.
   The backtest engine is pure JS and is unit-tested in scripts/test-engine.js. */
(function () {
'use strict';

/* ================= PURE ENGINE (also exported for Node tests) ================= */

function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

// Wilder's RSI. Returns array with null until enough data.
function rsi(closes, period) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function maxDrawdown(equity) {
  let peak = -Infinity, mdd = 0, peakIdx = 0, troughIdx = 0, curPeakIdx = 0;
  equity.forEach((v, i) => {
    if (v > peak) { peak = v; curPeakIdx = i; }
    const dd = peak === 0 ? 0 : (peak - v) / peak;
    if (dd > mdd) { mdd = dd; peakIdx = curPeakIdx; troughIdx = i; }
  });
  return { mdd, peakIdx, troughIdx };
}

function stddev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}

/**
 * Run a long-only backtest over candles [{t,o,h,l,c,v}].
 * opts: {strategy:'ma'|'rsi'|'dip'|'dca', params:{...}, capital, feePct, slippageBps, posPct}
 * Fee is charged on the notional of every fill; slippage moves the fill price against the trader.
 * Returns {trades, equity, bhEquity, metrics, series:{fastMa, slowMa, rsi}}.
 */
function runBacktest(candles, opts) {
  const o = Object.assign({ strategy: 'ma', params: {}, capital: 1000, feePct: 0.25, slippageBps: 50, posPct: 100 }, opts);
  const closes = candles.map(c => c.c);
  const feeRate = o.feePct / 100, slip = o.slippageBps / 10000;
  const p = o.params;
  const fastMa = sma(closes, p.fast || 10);
  const slowMa = sma(closes, p.slow || 30);
  const rsiArr = rsi(closes, p.rsiPeriod || 14);

  const equity = [], bhEquity = [];
  const trades = [];           // every fill
  const roundTrips = [];       // completed buy->sell pairs
  let cash = o.capital, qty = 0, entry = null;
  let feesTotal = 0, slipTotal = 0;
  let rollingHigh = -Infinity, highSince = 0;
  const lookback = p.lookback || 20;
  const dcaEvery = p.dcaEvery || 10;
  const dcaBuysPlanned = Math.max(1, Math.floor(candles.length / dcaEvery));
  const dcaSlice = o.capital / dcaBuysPlanned;
  let dcaCash = o.capital;

  function buy(i, reason) {
    const px = closes[i] * (1 + slip);
    const spend = (o.strategy === 'dca' ? Math.min(dcaCash, dcaSlice) : cash * (o.posPct / 100));
    if (spend <= 0) return;
    const fee = spend * feeRate;
    const q = (spend - fee) / px;
    if (q <= 0) return;
    cash -= spend; dcaCash -= spend;
    qty += q; feesTotal += fee; slipTotal += spend * slip;
    const tr = { i, t: candles[i].t, side: 'BUY', price: px, qty: q, fee, slippageUsd: spend * slip, reason };
    trades.push(tr);
    if (!entry) entry = { price: px, i, qty: q };
    else entry.qty += q;
  }
  function sell(i, reason, isCloseOut) {
    if (qty <= 0) return;
    const px = closes[i] * (1 - slip);
    const notional = qty * px;
    const fee = notional * feeRate;
    const proceeds = notional - fee;
    cash += proceeds; feesTotal += fee; slipTotal += notional * slip;
    const tr = { i, t: candles[i].t, side: 'SELL', price: px, qty, fee, slippageUsd: notional * slip, reason };
    trades.push(tr);
    if (entry) {
      roundTrips.push({ buyPrice: entry.price, sellPrice: px, pnl: proceeds - (entry.qty * entry.price), buyT: candles[entry.i].t, sellT: candles[i].t });
      entry = null;
    }
    qty = 0;
  }

  for (let i = 0; i < candles.length; i++) {
    // rolling high for dip strategy
    if (i >= lookback) rollingHigh = Math.max.apply(null, closes.slice(i - lookback, i));
    else rollingHigh = Math.max(rollingHigh, closes[i]);

    if (o.strategy === 'ma') {
      if (fastMa[i] != null && slowMa[i] != null && fastMa[i - 1] != null && slowMa[i - 1] != null) {
        if (qty === 0 && fastMa[i - 1] <= slowMa[i - 1] && fastMa[i] > slowMa[i]) buy(i, 'fast MA crossed above slow MA');
        if (qty > 0 && fastMa[i - 1] >= slowMa[i - 1] && fastMa[i] < slowMa[i]) sell(i, 'fast MA crossed below slow MA');
      }
    } else if (o.strategy === 'rsi') {
      if (rsiArr[i] != null) {
        if (qty === 0 && rsiArr[i] < (p.rsiBuy || 30)) buy(i, 'RSI ' + rsiArr[i].toFixed(1) + ' < ' + (p.rsiBuy || 30));
        if (qty > 0 && rsiArr[i] > (p.rsiSell || 70)) sell(i, 'RSI ' + rsiArr[i].toFixed(1) + ' > ' + (p.rsiSell || 70));
      }
    } else if (o.strategy === 'dip') {
      if (qty === 0 && rollingHigh > 0 && closes[i] <= rollingHigh * (1 - (p.dipPct || 10) / 100)) buy(i, 'price ' + (p.dipPct || 10) + '% below ' + lookback + '-candle high');
      if (qty > 0 && entry) {
        if (closes[i] >= entry.price * (1 + (p.takeProfitPct || 20) / 100)) sell(i, 'take profit +' + (p.takeProfitPct || 20) + '%');
        else if (closes[i] <= entry.price * (1 - (p.stopLossPct || 10) / 100)) sell(i, 'stop loss -' + (p.stopLossPct || 10) + '%');
      }
    } else if (o.strategy === 'dca') {
      if (i % dcaEvery === 0 && dcaCash > 0.01) buy(i, 'scheduled DCA buy');
    }

    equity.push(cash + qty * closes[i]);
    bhEquity.push(o.capital * closes[i] / closes[0]);
    void highSince;
  }
  // Liquidate any open position at the last close so results are comparable.
  if (qty > 0) sell(candles.length - 1, 'close-out at last candle', true);

  const finalEquity = equity[equity.length - 1];
  const totalReturn = (finalEquity - o.capital) / o.capital;
  const bhReturn = (bhEquity[bhEquity.length - 1] - o.capital) / o.capital;
  const dd = maxDrawdown(equity);
  const rets = [];
  for (let i = 1; i < equity.length; i++) if (equity[i - 1] > 0) rets.push(equity[i] / equity[i - 1] - 1);
  const vol = stddev(rets);
  const sharpe = vol === 0 ? 0 : (rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length)) / vol * Math.sqrt(252);
  const wins = roundTrips.filter(t => t.pnl > 0).length;
  const worst = roundTrips.length ? roundTrips.reduce((a, b) => (a.pnl < b.pnl ? a : b)) : null;

  return {
    trades, equity, bhEquity,
    series: { fastMa, slowMa, rsi: rsiArr },
    metrics: {
      capital: o.capital, finalEquity, totalReturn, bhReturn,
      maxDrawdown: dd.mdd, ddPeakIdx: dd.peakIdx, ddTroughIdx: dd.troughIdx,
      volatilityAnnual: vol * Math.sqrt(252), sharpe,
      numTrades: roundTrips.length, numFills: trades.length,
      winRate: roundTrips.length ? wins / roundTrips.length : 0,
      worstTrade: worst ? worst.pnl : 0,
      feesTotal, slippageTotal: slipTotal, totalCost: feesTotal + slipTotal
    }
  };
}

/* Deterministic synthetic demo candles — clearly labelled, never presented as real data. */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function syntheticCandles(n) {
  const rnd = mulberry32(20261209);
  const out = [];
  let price = 100, t = Date.now() - n * 86400000;
  for (let i = 0; i < n; i++) {
    // regimes: rally, crash (-70% "dead pool" phase), chop, recovery
    let drift = 0.0012, vol = 0.03;
    if (i > n * 0.3 && i < n * 0.5) { drift = -0.035; vol = 0.06; }
    else if (i >= n * 0.5 && i < n * 0.7) { drift = -0.001; vol = 0.015; }
    else if (i >= n * 0.7) { drift = 0.004; vol = 0.035; }
    const shock = (rnd() - 0.5) * 2 * vol + drift;
    const open = price;
    price = Math.max(0.5, price * (1 + shock));
    const high = Math.max(open, price) * (1 + rnd() * 0.01);
    const low = Math.min(open, price) * (1 - rnd() * 0.01);
    out.push({ t: t + i * 86400000, o: open, h: high, l: low, c: price, v: 50000 + rnd() * 200000 });
  }
  return out;
}

/* ================= BROWSER APP ================= */
const $ = id => document.getElementById(id);
const fmtUsd = (n, d) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d });
const fmtPct = n => (n * 100).toFixed(2) + '%';
const fmtDate = t => new Date(t).toISOString().slice(0, 10);

const CURATED = [
  { label: 'SOL / USDC · Raydium', query: 'SOL USDC Raydium' },
  { label: 'SOL / USDT · Orca', query: 'SOL USDT Orca' },
  { label: 'SOL / USDC · Orca', query: 'SOL USDC Orca' },
  { label: 'SOL / USDC · Meteora', query: 'SOL USDC Meteora' },
  { label: 'BONK / SOL · Raydium', query: 'BONK SOL Raydium' },
  { label: 'WIF / SOL · Raydium', query: 'WIF SOL Raydium' },
  { label: 'RAY / SOL · Raydium', query: 'RAY SOL Raydium' },
  { label: 'JUP / SOL · Raydium', query: 'JUP SOL Raydium' }
];
const STRATEGY_PARAMS = {
  ma: [
    { key: 'fast', label: 'Fast MA period', value: 10, min: 2, max: 200 },
    { key: 'slow', label: 'Slow MA period', value: 30, min: 5, max: 400 }
  ],
  rsi: [
    { key: 'rsiPeriod', label: 'RSI period', value: 14, min: 2, max: 50 },
    { key: 'rsiBuy', label: 'Buy when RSI below', value: 30, min: 5, max: 50 },
    { key: 'rsiSell', label: 'Sell when RSI above', value: 70, min: 50, max: 95 }
  ],
  dip: [
    { key: 'lookback', label: 'Recent-high lookback (candles)', value: 20, min: 5, max: 100 },
    { key: 'dipPct', label: 'Buy dip %', value: 10, min: 1, max: 60 },
    { key: 'takeProfitPct', label: 'Take profit %', value: 20, min: 1, max: 200 },
    { key: 'stopLossPct', label: 'Stop loss %', value: 10, min: 1, max: 60 }
  ],
  dca: [{ key: 'dcaEvery', label: 'Buy every N candles', value: 10, min: 1, max: 100 }]
};

const store = {
  get(k) { try { return (typeof localStorage !== 'undefined') ? localStorage.getItem(k) : null; } catch (e) { return null; } },
  set(k, v) { try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, v); } catch (e) {} },
  del(k) { try { if (typeof localStorage !== 'undefined') localStorage.removeItem(k); } catch (e) {} }
};
const state = {
  apiKey: store.get('longtail-cg-key') || '',
  apiBase: store.get('longtail-cg-base') || 'https://pro-api.coingecko.com/api/v3',
  candles: null, pool: null, source: 'none', // 'live' | 'snapshot' | 'synthetic'
  sourceLabel: '', result: null, wallet: null
};

function setMode(text, cls) {
  const b = $('modeBadge'); b.textContent = 'MODE: ' + text; b.className = 'mode' + (cls ? ' ' + cls : '');
}
function cgHeaders() {
  const h = { accept: 'application/json' };
  if (!state.apiKey) return h;
  h[state.apiBase.includes('pro-api') ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = state.apiKey;
  return h;
}
async function cg(path) {
  const res = await fetch(state.apiBase + path, { headers: cgHeaders() });
  if (res.status === 401) throw new Error('401 — API key missing or invalid. Onchain endpoints require a key.');
  if (res.status === 429) throw new Error('429 — rate limited. Wait a minute and retry.');
  if (!res.ok) throw new Error('CoinGecko error ' + res.status + ': ' + (await res.text()).slice(0, 200));
  return res.json();
}
function poolAttrs(p) { return (p && p.attributes) || p || {}; }

function renderParams() {
  const defs = STRATEGY_PARAMS[$('strategy').value];
  $('params').innerHTML = defs.map(d =>
    '<label>' + d.label + '<input type="number" data-param="' + d.key + '" value="' + d.value +
    '" min="' + d.min + '" max="' + d.max + '"></label>').join('');
}
function readParams() {
  const out = {};
  document.querySelectorAll('#params input[data-param]').forEach(el => { out[el.dataset.param] = parseFloat(el.value); });
  return out;
}
function renderCurated() {
  $('curatedChips').innerHTML = '';
  CURATED.forEach(c => {
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = c.label;
    b.onclick = () => { $('poolQuery').value = c.query; searchPools(); };
    $('curatedChips').appendChild(b);
  });
}
function poolStatus(a) {
  const vol = a.volume_usd && a.volume_usd.h24 != null ? parseFloat(a.volume_usd.h24) : null;
  const liq = a.reserve_in_usd != null ? parseFloat(a.reserve_in_usd) : null;
  if (vol === 0 || vol == null) return { text: 'DEAD — $0 volume 24h', cls: 'dead' };
  if (liq != null && liq < 10000) return { text: 'ALIVE · thin liquidity', cls: 'warn' };
  return { text: 'ALIVE', cls: '' };
}
function showPool(a, addr) {
  state.pool = { attrs: a, address: addr || a.address };
  const st = poolStatus(a);
  $('poolCard').classList.remove('hidden');
  $('poolName').textContent = a.name || '(unnamed pool)';
  $('poolStatus').textContent = st.text; $('poolStatus').className = 'badge ' + st.cls;
  $('poolDex').textContent = (a.dex && a.dex.name) || a.dex_id || '—';
  $('poolPrice').textContent = a.base_token_price_usd ? fmtUsd(parseFloat(a.base_token_price_usd), 6) : '—';
  $('poolVol').textContent = a.volume_usd && a.volume_usd.h24 != null ? fmtUsd(parseFloat(a.volume_usd.h24)) : '—';
  $('poolLiq').textContent = a.reserve_in_usd != null ? fmtUsd(parseFloat(a.reserve_in_usd)) : '—';
  $('poolAddr').textContent = state.pool.address || '—';
}
async function searchPools() {
  const q = $('poolQuery').value.trim();
  if (!q) { $('searchResults').innerHTML = '<p class="muted">Type a token or pair to search.</p>'; return; }
  if (!state.apiKey) { $('searchResults').innerHTML = '<p class="note">Search needs a CoinGecko API key — onchain endpoints return 401 without one. Paste your key above first.</p>'; return; }
  $('searchResults').innerHTML = '<p class="muted">Searching CoinGecko onchain pools (network=solana)…</p>';
  try {
    const json = await cg('/onchain/search/pools?query=' + encodeURIComponent(q) + '&network=solana');
    const list = (json.data || []).slice(0, 8);
    if (!list.length) { $('searchResults').innerHTML = '<p class="muted">No pools found for “' + q + '”.</p>'; return; }
    $('searchResults').innerHTML = '';
    list.forEach(p => {
      const a = poolAttrs(p);
      const b = document.createElement('button');
      b.className = 'res';
      b.innerHTML = '<span><b>' + (a.name || a.address) + '</b><small>' + ((a.dex && a.dex.name) || '') +
        ' · vol 24h ' + (a.volume_usd && a.volume_usd.h24 != null ? fmtUsd(parseFloat(a.volume_usd.h24)) : '—') +
        ' · liq ' + (a.reserve_in_usd != null ? fmtUsd(parseFloat(a.reserve_in_usd)) : '—') + '</small></span><span>' +
        (a.base_token_price_usd ? fmtUsd(parseFloat(a.base_token_price_usd), 6) : '') + '</span>';
      b.onclick = () => { showPool(a); $('searchResults').innerHTML = ''; };
      $('searchResults').appendChild(b);
    });
  } catch (e) { $('searchResults').innerHTML = '<p class="note">Search failed: ' + e.message + '</p>'; }
}
async function fetchOhlcv() {
  if (!state.pool) { $('dataNote').textContent = 'Pick a pool first (search or a curated chip).'; return; }
  if (!state.apiKey) { $('dataNote').textContent = 'OHLCV needs a CoinGecko API key — onchain endpoints return 401 without one.'; return; }
  const tf = $('timeframe').value, limit = $('candleLimit').value;
  $('dataNote').textContent = 'Fetching OHLCV from CoinGecko…';
  try {
    const json = await cg('/onchain/networks/solana/pools/' + state.pool.address + '/ohlcv/' + tf + '?aggregate=1&limit=' + limit + '&currency=usd');
    const list = ((json.data && json.data.attributes && json.data.attributes.ohlcv_list) || []);
    if (list.length < 10) { $('dataNote').textContent = 'Only ' + list.length + ' candles returned — not enough to backtest honestly.'; return; }
    state.candles = list.map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
    state.source = 'live'; state.sourceLabel = 'Live CoinGecko OHLCV · ' + state.pool.address + ' · ' + tf + ' · ' + list.length + ' candles';
    setMode('LIVE — CoinGecko data', 'live');
    $('dataNote').textContent = state.sourceLabel + '. Data by CoinGecko API.';
    renderEmptyCharts();
  } catch (e) { $('dataNote').textContent = 'OHLCV fetch failed: ' + e.message; }
}
function loadSynthetic() {
  state.candles = syntheticCandles(365);
  state.pool = { attrs: { name: 'SYNTHETIC DEMO — SOL/USDC-like (NOT real data)' }, address: 'synthetic-demo' };
  state.source = 'synthetic'; state.sourceLabel = 'SYNTHETIC DEMO data — generated locally, clearly labelled, NOT CoinGecko data. Engine/UI test only.';
  setMode('SYNTHETIC DEMO — not real data', 'demo');
  $('poolCard').classList.remove('hidden');
  $('poolName').textContent = 'SYNTHETIC DEMO — SOL/USDC-like';
  $('poolStatus').textContent = 'DEMO — NOT REAL'; $('poolStatus').className = 'badge warn';
  $('poolDex').textContent = '—'; $('poolPrice').textContent = fmtUsd(state.candles[state.candles.length - 1].c);
  $('poolVol').textContent = '—'; $('poolLiq').textContent = '—'; $('poolAddr').textContent = 'synthetic-demo';
  $('dataNote').textContent = state.sourceLabel;
  renderEmptyCharts();
}
async function loadSnapshot() {
  try {
    const res = await fetch('data/snapshots.json');
    if (!res.ok) throw new Error('HTTP ' + res.status + ' — serve the app over HTTP (python3 -m http.server) to load the snapshot.');
    const snap = await res.json();
    if (!snap.pools || !snap.pools.length) {
      $('dataNote').textContent = 'Snapshot file exists but has no pools yet: "' + (snap.note || '') + '". It is filled by scripts/fetch-snapshot.js once the Analyst API key arrives. No fake data is bundled.';
      return;
    }
    const p = snap.pools[0];
    state.candles = p.candles.map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
    state.pool = { attrs: { name: p.name, reserve_in_usd: p.reserve_in_usd }, address: p.pool_address };
    state.source = 'snapshot'; state.sourceLabel = 'Snapshot · ' + p.name + ' · fetched ' + (snap.fetched_at || '?') + ' · source: CoinGecko API';
    setMode('SNAPSHOT — ' + (snap.fetched_at || 'dated'), 'live');
    $('dataNote').textContent = state.sourceLabel + '. Data by CoinGecko API.';
    renderEmptyCharts();
  } catch (e) { $('dataNote').textContent = 'Snapshot load failed: ' + e.message; }
}

/* ---------- charts (hand-rolled canvas, no libs) ---------- */
function drawLineChart(canvas, seriesList, opts) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height, pad = { l: 56, r: 10, t: 10, b: 22 };
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d1119'; ctx.fillRect(0, 0, W, H);
  const all = seriesList.flatMap(s => s.data.filter(v => v != null));
  if (!all.length) { ctx.fillStyle = '#8b93a7'; ctx.font = '13px sans-serif'; ctx.fillText('No data yet.', 16, H / 2); return; }
  let min = Math.min.apply(null, all), max = Math.max.apply(null, all);
  if (max - min < 1e-9) { max += 1; min -= 1; }
  const n = seriesList[0].data.length;
  const x = i => pad.l + (i / Math.max(1, n - 1)) * (W - pad.l - pad.r);
  const y = v => pad.t + (1 - (v - min) / (max - min)) * (H - pad.t - pad.b);
  ctx.strokeStyle = '#232a3a'; ctx.fillStyle = '#8b93a7'; ctx.font = '11px monospace';
  for (let g = 0; g <= 3; g++) {
    const v = min + (max - min) * g / 3, yy = y(v);
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
    ctx.fillText(fmtUsd(v, max < 10 ? 4 : 0), 4, yy + 4);
  }
  seriesList.forEach(s => {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 1.5; ctx.beginPath();
    let started = false;
    s.data.forEach((v, i) => {
      if (v == null) return;
      if (!started) { ctx.moveTo(x(i), y(v)); started = true; } else ctx.lineTo(x(i), y(v));
    });
    ctx.stroke();
  });
  (opts && opts.markers || []).forEach(m => {
    ctx.fillStyle = m.side === 'BUY' ? '#00d18f' : '#ff5d5d';
    ctx.beginPath();
    const mx = x(m.i), my = y(m.price);
    if (m.side === 'BUY') { ctx.moveTo(mx, my - 14); ctx.lineTo(mx - 6, my - 4); ctx.lineTo(mx + 6, my - 4); }
    else { ctx.moveTo(mx, my + 14); ctx.lineTo(mx - 6, my + 4); ctx.lineTo(mx + 6, my + 4); }
    ctx.closePath(); ctx.fill();
  });
}
function renderEmptyCharts() {
  if (!state.candles) return;
  const closes = state.candles.map(c => c.c);
  drawLineChart($('priceChart'), [{ data: closes, color: '#e6e9ef' }], {});
  const cap = parseFloat($('capital').value) || 1000;
  drawLineChart($('equityChart'), [{ data: state.candles.map(c => cap * c.c / closes[0]), color: '#8b93a7' }], {});
}

/* ---------- run + render results ---------- */
function runBacktestUI() {
  if (!state.candles || state.candles.length < 30) { alert('Load candles first (live OHLCV, snapshot, or synthetic demo).'); return; }
  const params = readParams();
  const res = runBacktest(state.candles, {
    strategy: $('strategy').value, params,
    capital: parseFloat($('capital').value) || 1000,
    feePct: parseFloat($('feePct').value) || 0,
    slippageBps: parseFloat($('slippageBps').value) || 0,
    posPct: parseFloat($('posPct').value) || 100
  });
  state.result = res;
  const m = res.metrics;
  $('emptyResults').classList.add('hidden');
  $('metrics').classList.remove('hidden');
  $('costLine').classList.remove('hidden');
  $('resultLabel').textContent = '· ' + $('strategy').selectedOptions[0].text + ' · ' + state.sourceLabel;
  const cls = v => v >= 0 ? 'pos' : 'neg';
  $('metrics').innerHTML = [
    ['Strategy return', fmtPct(m.totalReturn), cls(m.totalReturn)],
    ['Buy & hold', fmtPct(m.bhReturn), cls(m.bhReturn)],
    ['Final equity', fmtUsd(m.finalEquity), ''],
    ['Max drawdown', fmtPct(-m.maxDrawdown), m.maxDrawdown > 0.25 ? 'neg' : ''],
    ['Sharpe (ann.)', m.sharpe.toFixed(2), m.sharpe >= 1 ? 'pos' : ''],
    ['Volatility (ann.)', fmtPct(m.volatilityAnnual), ''],
    ['Win rate', fmtPct(m.winRate), ''],
    ['Round trips', String(m.numTrades), ''],
    ['Worst trade', fmtUsd(m.worstTrade), m.worstTrade < 0 ? 'neg' : 'pos']
  ].map(x => '<div class="metric"><span>' + x[0] + '</span><b class="' + x[2] + '">' + x[1] + '</b></div>').join('');
  $('costLine').innerHTML = 'Costs charged on every fill — fees <b>' + fmtUsd(m.feesTotal) + '</b> (' +
    (parseFloat($('feePct').value) || 0) + '%/trade) + slippage <b>' + fmtUsd(m.slippageTotal) + '</b> (' +
    (parseFloat($('slippageBps').value) || 0) + ' bps) = <b>' + fmtUsd(m.totalCost) + '</b> total drag on ' +
    m.numFills + ' fills. Source: ' + state.sourceLabel;
  // charts
  const closes = state.candles.map(c => c.c);
  drawLineChart($('priceChart'), [
    { data: closes, color: '#e6e9ef' },
    { data: res.series.slowMa, color: '#ffb224' }
  ], { markers: res.trades.map(t => ({ i: t.i, price: t.price, side: t.side })) });
  drawLineChart($('equityChart'), [
    { data: res.equity, color: '#00d18f', width: 2 },
    { data: res.bhEquity, color: '#8b93a7' }
  ], {});
  // trades table
  const tb = document.querySelector('#tradesTable tbody');
  tb.innerHTML = res.trades.length ? res.trades.map((t, i) =>
    '<tr><td>' + (i + 1) + '</td><td>' + fmtDate(t.t) + '</td><td class="' + t.side.toLowerCase() + '">' + t.side + '</td><td>' +
    fmtUsd(t.price, 6) + '</td><td>' + t.qty.toFixed(4) + '</td><td>' + fmtUsd(t.fee) + '</td><td>' + fmtUsd(t.slippageUsd) +
    '</td><td>' + (t.reason || '') + '</td></tr>').join('') :
    '<tr><td colspan="8" class="muted">Strategy made no trades on this data — that is a result, not an error.</td></tr>';
  // risk panel
  const risks = [];
  const n = state.candles.length;
  if (n < 100) risks.push(['warn', 'Short history: only ' + n + ' candles. Results are noisy — do not trust Sharpe or win rate on short data.']);
  if (state.pool && state.source !== 'synthetic') {
    const st = poolStatus(state.pool.attrs || {});
    if (st.cls === 'dead') risks.push(['bad', 'Pool is DEAD (zero volume 24h). This history is exactly what survivorship-biased backtests throw away — treat any “great” result here with extra suspicion.']);
    if (st.cls === 'warn') risks.push(['warn', 'Thin liquidity (under $10k). Real fills would suffer far worse slippage than the assumption above.']);
  }
  if (m.maxDrawdown > 0.4) risks.push(['bad', 'Max drawdown ' + fmtPct(m.maxDrawdown) + ' — the strategy lost over 40% from peak at one point.']);
  else if (m.maxDrawdown > 0.2) risks.push(['warn', 'Max drawdown ' + fmtPct(m.maxDrawdown) + ' — a fifth or more of equity gone peak-to-trough.']);
  else risks.push(['ok', 'Max drawdown ' + fmtPct(m.maxDrawdown) + ' — modest on this sample.']);
  if (m.volatilityAnnual > 1.5) risks.push(['warn', 'Annualised volatility ' + fmtPct(m.volatilityAnnual) + ' — very high; position size accordingly.']);
  if (m.worstTrade < -m.capital * 0.1) risks.push(['bad', 'Worst single trade ' + fmtUsd(m.worstTrade) + ' — over 10% of starting capital in one round trip.']);
  if (m.numTrades === 0) risks.push(['warn', 'Zero round trips: the strategy never fired. Widen parameters or check the data range.']);
  if (state.source === 'synthetic') risks.push(['warn', 'SYNTHETIC DEMO data — these numbers test the engine only. They say nothing about any real pool.']);
  if (state.source === 'snapshot') risks.push(['ok', 'Snapshot data: real CoinGecko OHLCV frozen at fetch time — see data/snapshots.json for the fetch date.']);
  $('riskPanel').innerHTML = '<ul>' + risks.map(r => '<li class="' + r[0] + '">' + r[1] + '</li>').join('') + '</ul>' +
    '<p class="muted">Peak-to-trough drawdown ran from ' + fmtDate(state.candles[m.ddPeakIdx].t) + ' to ' +
    fmtDate(state.candles[m.ddTroughIdx].t) + '. Not financial advice.</p>';
}

/* ---------- wallet ---------- */
function journalKey() { return 'longtail-journal-' + (state.wallet || 'anon'); }
function renderJournal() {
  let entries = [];
  try { entries = JSON.parse(store.get(journalKey()) || '[]'); } catch (e) { entries = []; }
  $('journal').innerHTML = entries.length ? entries.slice().reverse().map(e =>
    '<div class="note" style="margin:6px 0"><b>' + e.date + '</b> · ' + e.strategy + ' on ' + e.pool +
    ' · return <b>' + e.ret + '</b> · max DD ' + e.dd + ' · costs ' + e.costs + ' · source: ' + e.source + '</div>').join('') :
    '<p class="muted">No journal entries yet for ' + (state.wallet ? state.wallet.slice(0, 8) + '…' : 'the anonymous journal') + '.</p>';
}
async function connectWallet() {
  const provider = (window.solana && window.solana.isPhantom) ? window.solana
    : window.solflare || window.solana || (window.phantom && window.phantom.solana);
  if (!provider) { alert('No Solana wallet found in this browser. Install Phantom or Solflare, then retry.'); return; }
  try {
    const resp = await provider.connect();
    state.wallet = resp.publicKey.toString();
    $('walletAddr').textContent = state.wallet;
    const r = await fetch('https://api.mainnet-beta.solana.com', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [state.wallet] })
    });
    const j = await r.json();
    $('solBalance').textContent = 'SOL balance: ' + (j.result ? (j.result.value / 1e9).toFixed(4) + ' SOL' : 'unavailable') +
      ' (via public RPC api.mainnet-beta.solana.com)';
    renderJournal();
  } catch (e) { alert('Wallet connect failed: ' + e.message); }
}
async function analyzeWallet() {
  const addr = state.wallet || prompt('Paste a Solana wallet address to analyze:');
  if (!addr) return;
  if (!state.apiKey) { $('walletAnalysis').innerHTML = '<p class="note">Wallet analysis needs a CoinGecko API key (Analyst+). The endpoints are /onchain/wallets/{address}/pnl, /balances and /onchain/networks/solana/wallets/{address}/trades.</p>'; return; }
  $('walletAnalysis').innerHTML = '<p class="muted">Fetching wallet data from CoinGecko (network=solana)…</p>';
  try {
    const [pnl, bal] = await Promise.all([
      cg('/onchain/wallets/' + addr + '/pnl?networks=solana').catch(e => ({ _error: e.message })),
      cg('/onchain/wallets/' + addr + '/balances?networks=solana').catch(e => ({ _error: e.message }))
    ]);
    let html = '';
    if (pnl._error) html += '<p class="note">PnL failed: ' + pnl._error + '</p>';
    else {
      const a = pnl.data && pnl.data.attributes || {};
      html += '<p>Realized PnL: <b>' + fmtUsd(parseFloat(a.total_realized_pnl_usd || 0)) + '</b> · Unrealized PnL: <b>' +
        fmtUsd(parseFloat(a.total_unrealized_pnl_usd || 0)) + '</b> · Data by CoinGecko API.</p>';
    }
    if (bal._error) html += '<p class="note">Balances failed: ' + bal._error + '</p>';
    else {
      const a = bal.data && bal.data.attributes || {};
      html += '<p>Total value (Solana): <b>' + fmtUsd(parseFloat(a.total_value_usd || 0)) + '</b> across ' +
        (a.total_holdings || 0) + ' holdings.</p>';
      const top = (a.balances || []).slice(0, 5);
      if (top.length) html += '<p class="muted">' + top.map(b => b.symbol + ' ' + fmtUsd(parseFloat(b.value_usd || 0))).join(' · ') + '</p>';
    }
    $('walletAnalysis').innerHTML = html;
  } catch (e) { $('walletAnalysis').innerHTML = '<p class="note">Wallet analysis failed: ' + e.message + '</p>'; }
}
function saveJournal() {
  if (!state.result) { alert('Run a backtest first.'); return; }
  const m = state.result.metrics;
  const entries = JSON.parse(store.get(journalKey()) || '[]');
  entries.push({
    date: new Date().toISOString().slice(0, 10),
    strategy: $('strategy').selectedOptions[0].text,
    pool: (state.pool && (state.pool.attrs.name || state.pool.address)) || '—',
    ret: fmtPct(m.totalReturn), dd: fmtPct(m.maxDrawdown), costs: fmtUsd(m.totalCost),
    source: state.sourceLabel
  });
  store.set(journalKey(), JSON.stringify(entries));
  renderJournal();
}

/* ---------- init ---------- */
function init() {
  $('apiKey').value = state.apiKey;
  $('apiBase').value = state.apiBase;
  $('keyStatus').textContent = state.apiKey ? 'Key saved in this browser only.' : 'No key saved.';
  if (state.apiKey) setMode('KEY SAVED — search a pool', '');
  $('saveKey').onclick = () => {
    state.apiKey = $('apiKey').value.trim();
    state.apiBase = $('apiBase').value;
    store.set('longtail-cg-key', state.apiKey);
    store.set('longtail-cg-base', state.apiBase);
    $('keyStatus').textContent = state.apiKey ? 'Key saved in this browser only.' : 'No key saved.';
    setMode(state.apiKey ? 'KEY SAVED — search a pool' : 'NO DATA — enter a CoinGecko API key', state.apiKey ? 'live' : '');
  };
  $('clearKey').onclick = () => {
    state.apiKey = ''; $('apiKey').value = '';
    store.del('longtail-cg-key');
    $('keyStatus').textContent = 'No key saved.';
    setMode('NO DATA — enter a CoinGecko API key', '');
  };
  $('apiBase').onchange = () => { state.apiBase = $('apiBase').value; store.set('longtail-cg-base', state.apiBase); };
  $('searchPools').onclick = searchPools;
  $('poolQuery').addEventListener('keydown', e => { if (e.key === 'Enter') searchPools(); });
  $('fetchOhlcv').onclick = fetchOhlcv;
  $('loadDemo').onclick = loadSynthetic;
  $('loadSnapshot').onclick = loadSnapshot;
  $('strategy').onchange = renderParams;
  $('runBtn').onclick = runBacktestUI;
  $('saveJournal').onclick = saveJournal;
  $('connectWallet').onclick = connectWallet;
  $('analyzeWallet').onclick = analyzeWallet;
  renderParams(); renderCurated(); renderJournal();
  drawLineChart($('priceChart'), [{ data: [], color: '#e6e9ef' }], {});
  drawLineChart($('equityChart'), [{ data: [], color: '#00d18f' }], {});
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { sma, rsi, runBacktest, syntheticCandles, maxDrawdown };
} else {
  window.LongTail = { sma, rsi, runBacktest, syntheticCandles, maxDrawdown };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
})();

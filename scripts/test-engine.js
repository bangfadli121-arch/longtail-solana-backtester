#!/usr/bin/env node
/* Unit tests for the backtest engine (app.js exports). Run: node scripts/test-engine.js */
const { sma, rsi, runBacktest, syntheticCandles, maxDrawdown } = require('../app.js');

let passed = 0, failed = 0;
function assert(name, cond, extra) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
const approx = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-9);

// 1. SMA: simple known values
assert('sma([1,2,3,4,5],3) = [null,null,2,3,4]',
  JSON.stringify(sma([1, 2, 3, 4, 5], 3)) === JSON.stringify([null, null, 2, 3, 4]));
// 2. SMA period 1 is identity
assert('sma period 1 is identity',
  JSON.stringify(sma([5, 7, 9], 1)) === JSON.stringify([5, 7, 9]));
// 3. RSI: all-up series -> 100
assert('rsi all-up series is 100',
  rsi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], 14)[14] === 100);
// 4. RSI: all-down series -> 0
assert('rsi all-down series is 0',
  rsi([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], 14)[14] === 0);
// 5. RSI: flat series -> nulls only (no NaN)
assert('rsi flat series has no NaN',
  rsi(new Array(20).fill(100), 14).every(v => v === null || (typeof v === 'number' && !Number.isNaN(v))));
// 6. maxDrawdown on known equity curve
assert('maxDrawdown [100,120,90,110] = 0.25',
  approx(maxDrawdown([100, 120, 90, 110]).mdd, 0.25));
// 7. Backtest on flat prices: no trades, return 0, equity == capital
{
  const candles = Array.from({ length: 100 }, (_, i) => ({ t: i * 86400000, o: 10, h: 10, l: 10, c: 10, v: 100 }));
  const r = runBacktest(candles, { strategy: 'ma', params: { fast: 5, slow: 10 }, capital: 1000, feePct: 0.25, slippageBps: 50 });
  assert('flat prices: 0 round trips', r.metrics.numTrades === 0);
  assert('flat prices: return 0', approx(r.metrics.totalReturn, 0));
  assert('flat prices: final equity == capital', approx(r.metrics.finalEquity, 1000));
}
// 8. Backtest on a dip-then-rally series: MA crossover buys on the rally
{
  const candles = Array.from({ length: 100 }, (_, i) => {
    const price = i < 50 ? 100 - i : 50 + (i - 50) * 2;
    return { t: i * 86400000, o: price, h: price, l: price, c: price, v: 100 };
  });
  const r = runBacktest(candles, { strategy: 'ma', params: { fast: 5, slow: 10 }, capital: 1000, feePct: 0, slippageBps: 0 });
  assert('dip-then-rally MA: at least 1 trade', r.metrics.numTrades >= 1, 'trades=' + r.metrics.numTrades);
  assert('dip-then-rally MA: final equity > capital', r.metrics.finalEquity > 1000, 'equity=' + r.metrics.finalEquity);
}
// 9. Fees are actually charged: same run with fee vs without fee -> lower equity
{
  const candles = syntheticCandles(200);
  const noFee = runBacktest(candles, { strategy: 'ma', params: { fast: 5, slow: 20 }, capital: 1000, feePct: 0, slippageBps: 0 });
  const withFee = runBacktest(candles, { strategy: 'ma', params: { fast: 5, slow: 20 }, capital: 1000, feePct: 0.25, slippageBps: 50 });
  assert('fees+slippage reduce equity vs zero-cost run',
    withFee.metrics.finalEquity <= noFee.metrics.finalEquity + 1e-9,
    'noFee=' + noFee.metrics.finalEquity.toFixed(2) + ' withFee=' + withFee.metrics.finalEquity.toFixed(2));
  assert('feesTotal > 0 when trades exist', withFee.metrics.numFills === 0 || withFee.metrics.feesTotal > 0);
}
// 10. DCA buys on schedule and ends fully invested/liquidated at last close
{
  const candles = syntheticCandles(100);
  const r = runBacktest(candles, { strategy: 'dca', params: { dcaEvery: 10 }, capital: 1000, feePct: 0, slippageBps: 0 });
  assert('dca: 10 scheduled buys', r.trades.filter(t => t.side === 'BUY').length === 10,
    'buys=' + r.trades.filter(t => t.side === 'BUY').length);
  assert('dca: equity curve length == candles', r.equity.length === 100);
}
// 11. Buy-and-hold on synthetic crash data is deeply negative (sanity: data has a crash regime)
{
  const candles = syntheticCandles(365);
  const r = runBacktest(candles, { strategy: 'ma', params: { fast: 10, slow: 30 }, capital: 1000, feePct: 0.25, slippageBps: 50 });
  assert('synthetic: buy&hold return is negative (crash regime present)', r.metrics.bhReturn < 0, 'bh=' + r.metrics.bhReturn);
  assert('synthetic: buy&hold drawdown > 50% (crash regime present)',
    maxDrawdown(r.bhEquity).mdd > 0.5, 'bhMdd=' + maxDrawdown(r.bhEquity).mdd);
  assert('synthetic: strategy drawdown is smaller than buy&hold (it exited the crash)',
    r.metrics.maxDrawdown < maxDrawdown(r.bhEquity).mdd);
}
// 12. RSI strategy produces trades on synthetic data
{
  const candles = syntheticCandles(365);
  const r = runBacktest(candles, { strategy: 'rsi', params: { rsiPeriod: 14, rsiBuy: 30, rsiSell: 70 }, capital: 1000, feePct: 0.25, slippageBps: 50 });
  assert('rsi strategy: at least 1 round trip on synthetic data', r.metrics.numTrades >= 1, 'trades=' + r.metrics.numTrades);
  assert('rsi strategy: win rate in [0,1]', r.metrics.winRate >= 0 && r.metrics.winRate <= 1);
}

console.log('\n' + passed + ' passed, ' + failed + ' failed.');
process.exit(failed ? 1 : 0);

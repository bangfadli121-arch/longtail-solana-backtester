#!/usr/bin/env node
/* Fetch real Solana pool OHLCV from CoinGecko and freeze it as data/snapshots.json.
   Usage:  COINGECKO_API_KEY=CG-... node scripts/fetch-snapshot.js
   Key is read ONLY from the environment — never commit it, never put it in the repo.
   Base URL defaults to the Pro/Analyst endpoint; set COINGECKO_API_BASE to override
   (e.g. https://api.coingecko.com/api/v3 for a Demo key). */
const fs = require('fs');
const path = require('path');

const KEY = process.env.COINGECKO_API_KEY;
const BASE = (process.env.COINGECKO_API_BASE || 'https://pro-api.coingecko.com/api/v3').replace(/\/$/, '');
if (!KEY) {
  console.error('Missing COINGECKO_API_KEY env var. Refusing to write fake data.');
  process.exit(1);
}
const HEADERS = {
  accept: 'application/json',
  [BASE.includes('pro-api') ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: KEY
};

const CURATED_QUERIES = [
  'SOL USDC Raydium',
  'SOL USDT Orca',
  'SOL USDC Orca',
  'SOL USDC Meteora',
  'BONK SOL Raydium',
  'WIF SOL Raydium',
  'RAY SOL Raydium',
  'JUP SOL Raydium'
];

async function cg(p) {
  const res = await fetch(BASE + p, { headers: HEADERS });
  if (!res.ok) throw new Error('CoinGecko ' + res.status + ' on ' + p + ': ' + (await res.text()).slice(0, 200));
  return res.json();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const pools = [];
  for (const q of CURATED_QUERIES) {
    try {
      const s = await cg('/onchain/search/pools?query=' + encodeURIComponent(q) + '&network=solana');
      const top = (s.data || [])[0];
      if (!top || !top.attributes || !top.attributes.address) { console.log('no pool for', q); continue; }
      const a = top.attributes;
      const ohlcv = await cg('/onchain/networks/solana/pools/' + a.address + '/ohlcv/day?aggregate=1&limit=365&currency=usd');
      const list = ((ohlcv.data || {}).attributes || {}).ohlcv_list || [];
      console.log(q, '->', a.name, a.address, list.length, 'candles, vol24h', a.volume_usd && a.volume_usd.h24);
      pools.push({
        name: a.name, pool_address: a.address, dex: a.dex_id || null,
        base_token_price_usd: a.base_token_price_usd || null,
        volume_usd_h24: a.volume_usd ? a.volume_usd.h24 : null,
        reserve_in_usd: a.reserve_in_usd || null,
        candles: list
      });
    } catch (e) { console.error('FAILED', q, e.message); }
    await sleep(1200); // stay polite under rate limits
  }
  const out = {
    note: 'Real CoinGecko OHLCV snapshot. Regenerate with scripts/fetch-snapshot.js.',
    fetched_at: new Date().toISOString(),
    source: 'CoinGecko API (onchain, network=solana)',
    pools
  };
  const dest = path.join(__dirname, '..', 'data', 'snapshots.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(out, null, 2));
  console.log('Wrote', dest, 'with', pools.length, 'pools.');
}
main().catch(e => { console.error(e); process.exit(1); });

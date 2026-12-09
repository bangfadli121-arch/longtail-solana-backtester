# LongTail Backtester — Solana DEX strategy backtester without survivorship bias

Backtest trading strategies on **real Solana DEX pool history from the CoinGecko API —
including pools that have since died**. Most backtesters only ever test the pools that
survived; this one keeps the dead pools in, shows fees and slippage next to every result,
and puts the risk (max drawdown, volatility, worst trade) front and centre.

Built 9–15 Dec 2026 for the **CoinGecko × Superteam “Long Tail: Trading & Financial
Markets with CoinGecko Data” hackathon** (idea #1 from the official listing: *DEX strategy
backtester without survivorship bias*). Submit deadline 16 Dec 2026, 06:59 WIB.

> No profits are promised here. The lens of this track is *are the numbers right, and is
> the risk visible?* — so this app shows costs, drawdowns and data warnings instead of
> hiding them.

## Screenshots

![Empty state — honest no-data mode, no key required to open the app](docs/screenshots/01-empty-state.png)

![Backtest results on labelled synthetic demo data: return vs buy-and-hold, fees + slippage shown](docs/screenshots/02-backtest-results.png)

![Risk panel and trades table (RSI strategy)](docs/screenshots/03-charts-risk.png)

![Solana wallet panel and paper-trade journal](docs/screenshots/04-wallet-journal.png)

Demo video (40 s, no audio, headless-Chromium screen recording): [YouTube](https://youtu.be/C2irBajJJIo) · [`docs/demo.mp4`](docs/demo.mp4)

## Run it

No build step, no framework, no install. Just static files: `index.html` + `app.js` + `styles.css`.

```bash
# Option A — open the file directly (works, 0 console errors)
open index.html

# Option B — static server (needed for the repo snapshot loader)
python3 -m http.server 8000
# then open http://localhost:8000
```

## Setup — API key

Live data needs a CoinGecko API key, because the onchain endpoints return **401 without
one** (verified). The app runs in two modes:

| Mode | How | Data |
| --- | --- | --- |
| **LIVE** | Paste your key into the in-app field (or set it in `.env` for the fetch script). Stored **only in your browser's localStorage**, sent only to `api.coingecko.com` / `pro-api.coingecko.com`, never anywhere else. | Real CoinGecko onchain OHLCV |
| **SNAPSHOT** | Click “Load repo snapshot” — reads `data/snapshots.json` | Real OHLCV frozen at fetch time (see file for the fetch date) |

Until the complimentary **Analyst key** for this hackathon arrives, `data/snapshots.json`
is intentionally empty (`{"pools": []}`) — **no fake data is bundled and none is presented
as real**. To test the engine/UI without a key, use the clearly-labelled **synthetic demo**
button: it generates deterministic candles locally and every screen labels them
“SYNTHETIC DEMO — not real data”.

```bash
cp .env.example .env   # then put your key in .env (never commit it)
```

Generate a real snapshot once you have a key:

```bash
COINGECKO_API_KEY=CG-... node scripts/fetch-snapshot.js
# writes data/snapshots.json with real OHLCV for the curated pools
```

## How to use

1. **Data** — paste a CoinGecko API key (Pro/Analyst base `pro-api.coingecko.com`, or Demo
   base `api.coingecko.com`), or load the snapshot / synthetic demo.
2. **Pool** — search any pool/token (CoinGecko onchain search, `network=solana`) or tap a
   curated chip (Raydium / Orca / Meteora SOL pairs, BONK, WIF, RAY, JUP). Pool status is
   shown: **ALIVE**, **thin liquidity**, or **DEAD** ($0 volume 24h) — dead pools are still
   backtestable, that is the point.
3. **Strategy** — MA crossover, RSI threshold, buy-the-dip, or periodic DCA. All parameters
   are editable; fee per trade (default 0.25%, Raydium-style) and slippage (default 50 bps)
   are charged on every fill.
4. **Run** — results show total return vs buy-and-hold, max drawdown, Sharpe, volatility,
   win rate, worst trade, and the total fee + slippage drag, plus price chart with MA and
   buy/sell markers, equity curve vs buy-and-hold, a risk panel, and a full trades table.

## How CoinGecko API is used

All market data comes from CoinGecko API onchain endpoints (`network=solana`); the app
makes no other market-data calls. Data is attributed as **“Data by CoinGecko API”**
wherever it is shown.

| Endpoint | Used for |
| --- | --- |
| `GET /onchain/search/pools?query=…&network=solana` | Pool/token search + curated-pool resolution |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | Historical OHLCV (day/hour/minute) that the backtest runs on |
| `GET /onchain/networks/solana/pools/{pool}` | Pool detail: price, volume 24h, liquidity, dead/alive status |
| `GET /onchain/wallets/{address}/pnl?networks=solana` | “Analyze my wallet”: realized + unrealized PnL |
| `GET /onchain/wallets/{address}/balances?networks=solana` | Wallet holdings + total USD value |
| `GET /onchain/networks/solana/wallets/{address}/trades` | Wallet trade history |
| `GET /onchain/networks/solana/wallets/{address}/transfers` | Wallet token transfers (documented in code; trades + PnL shown in UI) |

`scripts/fetch-snapshot.js` uses the same search + OHLCV endpoints to freeze a real
snapshot into `data/snapshots.json`. Onchain endpoints require an API key (401 without
one); the key header is `x-cg-pro-api-key` for the Pro base and `x-cg-demo-api-key` for
the Demo base.

## How Solana is used

- **All pool/token data is Solana onchain data** via the CoinGecko onchain endpoints above
  (`network=solana` — Raydium, Orca, Meteora pools).
- **Wallet connect**: Phantom / Solflare via the standard `window.solana` provider —
  no heavy adapter library. The app shows the connected address and its **SOL balance via
  the public RPC `https://api.mainnet-beta.solana.com`** (`getBalance` JSON-RPC).
- **“Analyze my wallet”** fetches that wallet's PnL, balances and trades from the
  CoinGecko onchain wallet endpoints (Analyst+).
- **Paper-trade journal**: backtest results can be saved to a journal stored in
  localStorage, keyed by wallet address — your notes follow your wallet, not the browser.
- Paper trading only; the app never asks for a signature, never moves funds, and never
  asks for a seed phrase or private key.

## Anti-survivorship-bias design

- CoinGecko keeps history for pools that later died. The app surfaces that status
  (DEAD / thin liquidity) instead of filtering those pools out.
- The risk panel warns explicitly when a backtest runs on a dead pool, on short history
  (< 100 candles), or on thin liquidity.
- The synthetic demo itself contains a crash regime (buy-and-hold drawdown > 50%) so the
  engine's risk handling is testable without a key.

## Tests

```bash
node scripts/test-engine.js   # 20 asserts: SMA, RSI, max drawdown, fees/slippage,
                               # DCA schedule, flat/uptrend/dip-then-rally, crash regime
```

Browser check (headless Chromium, 9 Dec 2026): app loads from `file://` and from
`python3 -m http.server` with **0 console errors** in no-key mode; snapshot loader reports
the empty snapshot honestly; synthetic demo + MA/RSI backtests render 9 metrics, charts,
risk panel and trades table. Screenshots in `docs/screenshots/`, video in `docs/demo.mp4`.

## Project layout

```text
index.html               # single-page app shell
app.js                   # backtest engine (pure, unit-tested) + CoinGecko client + wallet + charts
styles.css               # dark terminal theme
data/snapshots.json      # real OHLCV snapshot (empty until the Analyst key arrives)
scripts/fetch-snapshot.js# Node script: fetch real OHLCV -> data/snapshots.json (key from env only)
scripts/test-engine.js   # engine unit tests (20 asserts)
docs/screenshots/        # 4 screenshots (1280x720)
docs/demo.mp4            # 40 s demo video, no audio
.env.example             # placeholder only, no real key
```

## License

MIT — see [LICENSE](LICENSE). Data by CoinGecko API.

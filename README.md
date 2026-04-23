# Overpump

A NestJS service that scans all Binance USDT perpetual futures every hour, flags symbols that have pumped 100x or more within the last ~42 days and printed their session high within the last 24 hours, and sends an email alert via Brevo.

## How it works

1. On each hourly tick (and optionally on startup), the scanner fetches the last 1000 × 1h candles for every active USDT perpetual futures symbol from the Binance public API (~42 days of data).
2. For each symbol it computes the range: `((highest high − lowest low) / lowest low) × 100`. Any symbol where this value is ≥ 10,000% (100×) **and** whose session high candle falls within the last 24 hours is flagged as a match.
3. Matches are deduplicated against `pump.json` — a local rolling store of alerts from the last 24 hours — so each symbol triggers at most one email per 24h window.
4. A formatted HTML + plain-text email is sent via Brevo listing all new matches, sorted by range % descending.

## Project structure

```
src/
  binance/          # BinanceFuturesClient — exchange info & klines with rate-limit handling
  email/            # BrevoEmailProvider — transactional email via @getbrevo/brevo
  ports/            # EmailProvider interface (port/adapter pattern)
  scanner/          # FuturesScannerService, pump-store (dedup logic), module wiring
pump.json           # Auto-managed alert dedup store (24h rolling window)
ecosystem.config.cjs  # PM2 process config for production
```

## Setup

```bash
pnpm install
```

Copy `.env.example` to `.env` (or create `.env`) and fill in the required values:

```dotenv
# Required — Brevo transactional email API key
BREVO_API_KEY=your_brevo_api_key

# Required — verified sender address in your Brevo account
# Supports "Name <email>" format or plain email
EMAIL_FROM=Overpump <alerts@yourdomain.com>

# Optional — comma-separated list of alert recipients
# Defaults to the hardcoded list in futures-scanner.service.ts
SCANNER_ALERT_RECIPIENTS=you@example.com,other@example.com

# Optional — run a scan immediately on startup (default: false)
SCANNER_RUN_ON_START=true

# Optional — override the path to pump.json (default: repo root)
PUMP_STORE_PATH=pump.json

# Optional — number of symbols fetched in parallel per batch (default: 10)
SCANNER_BATCH_CONCURRENCY=10

# Optional — delay in ms between batches to stay under Binance rate limits
# Computed automatically from concurrency if not set
SCANNER_BATCH_DELAY_MS=150
```

## Running

```bash
# development (watch mode)
pnpm run dev

# production build + start
pnpm run build
pnpm run start:prod
```

## Tests

```bash
# unit tests
pnpm run test

# watch mode
pnpm run test:watch

# coverage
pnpm run test:cov

# e2e
pnpm run test:e2e
```

## Deployment

The project ships with a deploy script that rsyncs the repo to a remote host, installs dependencies, builds, and reloads via PM2.

```bash
# deploy to the default host alias "katamara"
pnpm run deploy:katamara

# override host or remote path
DEPLOY_HOST=myserver DEPLOY_REL=apps/overpump pnpm run deploy:katamara
```

The remote host must have `node`, `npm`, and `pm2` on its PATH. The script syncs `.env` to the server, so keep it up to date locally before deploying.

PM2 is configured via `ecosystem.config.cjs` at the repo root. To manage the process manually on the server:

```bash
pm2 logs overpump
pm2 restart overpump
pm2 stop overpump
```

## Rate limiting

The Binance UM futures API caps requests at ~2400 weight/min per IP. Each klines request with `limit=1000` costs weight 5. The scanner defaults to concurrency 10 with an auto-computed inter-batch delay to stay under 2000 weight/min. Tune `SCANNER_BATCH_CONCURRENCY` and `SCANNER_BATCH_DELAY_MS` if you hit 429s.

## Alert dedup — pump.json

`pump.json` is written to the repo root (or `PUMP_STORE_PATH`) and tracks which symbols have been alerted in the last 24 hours. It is pruned automatically on every scan. You can safely delete it to reset the dedup window — it will be recreated on the next scan.

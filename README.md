# KSA EV Tender Monitor

A fast, zero-browser TypeScript / Node.js 26 LTS monitor that scrapes 9 verified Saudi Arabia tender sources concurrently over plain HTTPS, classifies EV opportunities in Arabic and English, publishes a versioned JSON feed for `climatech-crm`, writes audit CSVs, and sends Telegram alerts.

Built for two companies:
- **Climatech Charger** — EV chargers, installation, infrastructure, CPO/CPMS
- **EVS** — EV fleet maintenance, service, repair, diagnostics, battery & spare parts

## How It Works

1. Scrapes all 9 verified Saudi tender sources concurrently over plain HTTPS (zero Chromium / zero Playwright) with per-hop redirect host allowlisting (SSRF guard) and 5 MB response caps
2. Filters tenders in a single pass using pre-compiled Arabic + English EV rules (`config/keywords.yaml`) and conservative date windows
3. Publishes all currently open matches to `feed/tenders.json` on the `tender-feed` branch for `climatech-crm` (sticky 60-day merge, independent of Telegram dedup)
4. Batch-deduplicates against SQLite (`output/seen_tenders.db`, built-in `node:sqlite`) and writes daily + cumulative CSVs with formula-injection neutralization
5. Sends a Telegram HTML digest only when new unseen matches are found, deferring `mark_seen` until delivery succeeds

## Active Sources (9)

| Scraper | Site | Transport |
|---|---|---|
| Etimad | tenders.etimad.sa | Plain HTTPS JSON API (cookie-jar sequential with `X-Rate-Limit-*` pacing) |
| KSATendersGate | ksatendersgate.com | Plain HTTPS JSON (`/data/tenders.json`) |
| TenderSA | tendersa.com | Plain HTTPS HTML (`/Default.aspx`, `robots.txt`-compliant) |
| TendersInfo | tendersinfo.com | Plain HTTPS DataTables POST API (`country_code=SA`, bounded concurrency) |
| TendersOnTime | tendersontime.com | Plain HTTPS POST API (batched concurrency + HTML fallback) |
| NextBidSA | nextbidsa.com | Plain HTTPS SSR sector pages (direct Etimad links, 8 priority sectors) |
| GlobalTenders | globaltenders.com | Plain HTTPS Schema.org Event listings (7 Saudi/sector pages) |
| BidDetail | biddetail.com | Plain HTTPS HTML (5 Saudi/sector pages, bounded concurrency) |
| SAMGov | sam.gov | Plain HTTPS official HAL JSON API (active US Embassy/Consulate/DoD solicitations in KSA) |

*(Legacy `METenders` was removed after live verification showed zero dates, paywalled demo-request links, and broken ASP markup.)*

## Setup

Requires **Node.js 26 LTS**.

```bash
npm ci
npm run build
cp .env.example .env
```

Edit `.env` with your Telegram bot credentials (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`).

## Usage

```bash
# Full run: scrape + filter + CSV + feed + Telegram when new matches are found
npm start

# Dry run without Telegram sends, master CSV append, or dedup writes
npm start -- --dry-run --no-telegram

# Purge dedup records older than 90 days
npm start -- --purge

# Send a Telegram smoke-test message
npm start -- --telegram-test

# Override runtime paths or disable specific sources
npm start -- --output-dir output --seen-db output/seen_tenders.db --disable-scraper BidDetail,TenderSA
```

### Runtime Configuration

| Setting | CLI | Environment |
|---|---|---|
| Output directory | `--output-dir` | `TENDER_OUTPUT_DIR` |
| Dedup SQLite path | `--seen-db` | `TENDER_SEEN_DB_PATH` |
| Log level | `--log-level` | `TENDER_LOG_LEVEL` |
| Publish window | `--run-window-hours` | `TENDER_RUN_WINDOW_HOURS` |
| Closing window | `--close-window-days` | `TENDER_CLOSE_WINDOW_DAYS` |
| Disabled scrapers | `--disable-scraper` | `TENDER_DISABLED_SCRAPERS` |
| Telegram enabled | `--no-telegram` | `TENDER_TELEGRAM_ENABLED=false` |
| Dry run | `--dry-run` | `TENDER_DRY_RUN=true` |
| CRM feed path | — | `TENDER_FEED_PATH` |

## Development & Verification

```bash
npm run typecheck
npm run lint
npm test
npm audit --omit=dev
```

## Project Structure

```text
tenders-monitor/
├── config/
│   └── keywords.yaml        # Single source of truth for EN + AR EV rules
├── src/
│   ├── cli.ts               # CLI entry point & settings parsing
│   ├── models.ts            # Domain types & CRM FeedPayload contract
│   ├── pipeline.ts          # Concurrent orchestration, single-pass filter, summary
│   ├── http.ts              # Safe HTTPS fetch (SSRF redirect guard, 5 MB cap, Retry-After)
│   ├── keywords.ts          # Pre-compiled stem-prefilter ES2024 RegExp matcher
│   ├── dates.ts             # Arabic/English/ISO/day-first date parser & KSA formatting
│   ├── dedup.ts             # Batch SQLite dedup store (node:sqlite)
│   ├── feed.ts              # CRM tender-feed v1 builder, sticky merge, atomic write
│   ├── csv.ts               # Daily + cumulative CSV writer with formula escaping
│   ├── telegram.ts          # Telegram HTML digest sender with token redaction
│   ├── logger.ts            # Structured stdout/file logger
│   └── scrapers/
│       ├── index.ts         # Scraper registry & name resolution (9 sources)
│       ├── base.ts          # BaseScraper, HTTPS URL validation, Saudi/HTML helpers
│       ├── etimad.ts
│       ├── ksagate.ts
│       ├── tendersa.ts
│       ├── tendersinfo.ts
│       ├── tendersontime.ts
│       ├── nextbidsa.ts
│       ├── globaltenders.ts
│       ├── biddetail.ts
│       └── samgov.ts
└── tests/
    ├── fixtures/            # Real portal payload fixtures
    └── *.test.ts            # Behavioral, contract, and security test suite
```

## GitHub Actions

- `.github/workflows/ci.yml` — typecheck, lint, test, and runtime `npm audit` on push/PR (all actions SHA-pinned).
- `.github/workflows/daily-monitor.yml` — runs at `04:17`, `09:17`, and `14:17 UTC` (~`07:17`, `12:17`, `17:17 Asia/Riyadh`) plus `workflow_dispatch` (including `telegram_test`), publishes `tenders.json` to the `tender-feed` branch, caches `output/seen_tenders.db`, uploads CSV/summary/feed artifacts, and keeps the schedule enabled.

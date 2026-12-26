# Jobs, Angles and the daily page

Scheduled agent jobs, the on-demand Angles batch and the private daily HTML page.

## Background jobs

A job is a prompt in `jobs/<name>.md`, run headless by `scripts/run-job.sh <name>` with
agent subscription authentication (API keys are unset), desk tools and web search.
All Claude jobs use an isolated launcher: only the supplied desk MCP and WebSearch/WebFetch
are available, other permission requests are refused, and user/project settings, hooks,
plugins and skills are disabled. The repository's AGENTS.md is supplied explicitly.
The engine's exit status remains authoritative even when its log contains a success event.
Claude remains the default; set `DESK_JOB_ENGINE=codex` or `opencode` and `DESK_JOB_MODEL` to pick another engine and model; Codex jobs use `DESK_JOB_EFFORT` (default `high`).
Set a separate broker client id for jobs when the example default conflicts with another session.
Jobs write private notes and ideas; `whats_new` returns the research handoff and `read_notes`
retrieves full notes when clipped. The Morning read is the canonical daily decision message,
about 300 words following [jobs/morning.md](../jobs/morning.md), with an optional private
page and reply link. Pre-market updates only what changed before the US open, under 200
words. Their repository job briefs set the
format; deeper research, post-close, weekly inputs and newswatch alerts remain in linked notes.
`/morning` picks the read up for discussion.

- `xread`: scheduled Opus reads every followed X post, logs calls and saves receipt-owning X read notes for Morning.
- `voice-watch` runs through `scripts/voice-watch.sh` and uses Sonnet when stored inputs are unread. See [Watched voices](voices.md).
- `premarket`: the example timer runs weekdays at 08:30 New York time, with a prompt target
  near 25 data credits. It is not installed or enabled by this checkout.
- `postclose`: Mon–Fri at 18:25 New York; follows open ideas, earnings reactions and due
  decisions, and amends changed calls. Prompt target near 25 data credits.
- `research`: suggested daily at 02:00; deep primary-source work on one or two promising
  discovery candidates without recent deep research. Prompt target near 35 data credits.
- `weekly`: suggested Saturday at 10:00; Monday's ranked market-money plan, informed by
  the trading record and bid-priced options income. Prompt target near 60 data credits.
- `newswatch`: intended Mon–Fri every 30 minutes from 09:30 through 16:00 New York;
  a focused holdings/open-ideas news watch, using Codex with `DESK_JOB_EFFORT=medium`.
  Writes research only when attention is warranted. A final `ALERT:` line is printed and
  exits 0 with `outcome: "alert"`; `QUIET` succeeds with no research writes. Engine usage limits,
  capacity and quota exhaustion also exit 0 (`outcome: "limit"`); the scheduler decides whether
  to change providers or retry. A reported reset time is preserved verbatim as `resetAt`
  in the run record (including any stated timezone). Other failures keep
  their non-zero status. Its scheduler comes later.
- `grok-x`: `bun scripts/grok-x.ts`, weekdays at 06:34 (`--type morning`), 15:10 (`--type afternoon`), 19:00 (`--type evening`) and 22:20 (`--after-close --type after-close`) desk time. The desk's read-only X news source: the owner's own signed-in `grok` CLI reads posts since the last successful run (6 to 72 hours, or `--hours N`) from the effective followed accounts (the private `grokX.handles` config list plus `kept` accounts minus `muted` accounts, capped by `grokX.maxFollowed`, default 30), active trial accounts, and open searches on held tickers. Grok uses only its X search: local tools, web search and page fetch are switched off by name, and each CLI run starts in a new empty folder with a 1.x version ceiling (a newer CLI is a skip with its reason). A read is several short runs in turn: the after-close search, the followed accounts in batches of `batchSize` (7) each led by a canary account (`canary`, else the one with the most stored posts; a batch whose canary comes back empty is retried once), contrarian accounts listed in optional `grokX.contrarian` (effective followed handles only; exempt from `grokX.maxFollowed` and never muted, run in their own `contrarian` batch with no canary (an empty answer is not retried) and validated top-20 `replies` counts, marked `contrarian: true`, no directional `calls`), active trial accounts in their own batch (with directional `calls` validated), per-holding 24-hour fact sweeps on `morning` reads grouped by `sweepGroupSize` (default 6, skipped when weekly usage is at or above `sweepStopPct`, default 70), then an open search on the held tickers and markets. Each run has its own `timeoutMinutes`; after `runMinutes` (15, counted from the script's start) nothing new starts. The note names any account not read, any search not done and any ignored `grokX.contrarian` handle outside the effective followed set, lists contrarian posts under their own fade-signal heading (leaving contrarian leans out of followed crowd-lean counts and opinion triage; facts are handled like any other fact) and trial posts under their own heading with each account's side, and records `firstFacts` (new fact items touching a holding) in the run record. `--stop-at PCT` skips the run without calling Grok when the current week's usage reading is at or above `PCT`; `--no-save` prints the validated answer and writes only a `noSave: true` run record (skipped by deduplication, look-back and cap counts, while its cost stays in the value log); `--farside` and `--jitter` are retired compatibility flags: each prints one line and performs no additional read or random wait; `--dry-run` prints the prompts and paths only. Two standalone modes run with `--max-turns 20`: `--discover` (every two weeks; runs the 28-day trial review, fills free slots up to 5 active trials with at least 2 against the desk's standing view, and writes one note) and `--opposing` (Saturdays; runs the review, gathers the strongest 7-day case against the desk's view from followed and trial accounts with early confirmations, and writes one `bookImpact: "none"` note for Sunday's weekly page only, ending with top surfaced candidates). Companion CLIs: `scripts/grok-usage.ts` (standalone tmux `/usage` meter writing mode-600 `~/.local/share/grok-usage/latest.json` and `history.jsonl`, independent of `~/.oml-desk`), `scripts/grok-x-accounts.ts` (`list`, `add`, `drop`, `candidates`, `review [--dry-run]`), `scripts/grok-x-value.ts` (`mark`, `report`), and `scripts/grok-x-measure.ts --from --to` (run totals, averages and weekly usage changes). See [Watched voices](voices.md#grok-x-trials-sweep-usage-meter-and-value-log).
- `healthcheck`: one line with account source, last session and credits used; writes no research.
- `leaders-late`: `bun scripts/leaders-late.ts`, Tue–Sat at 06:20, 06:35 and 06:50 desk time, no model.
  The nightly leaders watch runs before bitcoin's UTC day ends and before oil's futures bar is
  final, so it stores both rows blank. This run fetches the missing closes (bitcoin uncached)
  and stores each filled row once beside the session, for the settled session and the five
  stored before it. A row it cannot fill stays blank with its reason in the printed result,
  and the next run tries again.
- `first-mover-watch`: `bun scripts/first-mover-watch.ts`, once a day, no model. Re-reads the
  last seven days of the list's public code-review sources, saves every match with its hurry
  marks in the day file and tells each new story once in 30 days to the triage conversation; a source
  failing three runs in a row sends one job-problem notice. Not scheduled by this checkout.
  See [First-mover watch](news-sources.md#first-mover-watch).

`bun scripts/health-sweep.ts` is the local, provider-free store check for the private
job watcher. Its default registry is `HEALTH_STORES` in `src/health-sweep.ts`:
settled sessions for prices, calendar days for daily observations or successful
collector runs, and seven days for weekly histories. Empty and invalid stores are
findings too. X uses successful timeline responses, including an empty response,
rather than a run attempt. Each holder series and each per-instrument history must
advance; one fresh series cannot hide a stopped one. The weekly band rule reports a waiting
run at once, because one run is a whole week. First-page disagreements and sell-line
alarms withheld for a freshly flat account join the same lead-only findings.

The script prints only newly changed findings and saves private deduplication state
in `health-sweep-status.json`. It has no transport. Its caller folds the lines into
the existing lead-only watcher delivery. `health-sweep-config.json` in the data
directory may supply `pauses: { "store-id": { reason, pausedUntil? } }` and extra
`stores` using the registry shape. An undated pause lasts until removed; a dated
pause includes that day. Installation-specific paths and pause reasons stay there,
never in this repository. Failed diary refresh does not prevent the store checks.
The watcher's existing `JOB_WATCH_DRY` flag prints current findings without
refreshing the diary or changing deduplication state.

The sweep also reconciles the private append-only `diary.jsonl` from retained
outgoing deliveries, published morning notes' idea links, and saved scoped account
and Flex fills. It never refreshes the broker or spends data credits. Run it from
the shared checkout with the normal private data-directory setting.

### Macro series

`scripts/collect-macro-series.sh` is a plain data job with no model. It keeps the whole daily
history of a few public series in `macro-series/<key>.json` in the data directory, one file
per series, and never joins one series onto another. A daily run makes up to five requests,
one per series, each asking only for its recent days; the German yield always comes whole,
because no shorter request has been tried. `--backfill` asks each storable source for its whole
history, and `--only <key>` runs one series. A stored date is never removed, and a changed
value replaces the stored one and is counted. One failing series does not stop the others.
The US two-year yield, Brent spot and monthly European gas are marked live only. The collector skips those three FRED series on every run, including backfills.

With the [default settings](setup.md#configuration-and-data-sources), a full daily run
requests the ECB euro rate and the Bundesbank yield. Enable Yahoo under your own terms
to add Brent futures, European gas futures and WTI futures. When Yahoo is off, the status
file lists those keys under `excluded`. The collector leaves saved observations in place.

The job writes `logs/macro-series-status.json` and a private `logs/collect-macro-series.log`.
An `--only` run keeps earlier status rows for other eligible series. Check `attempted`
for the newest date each reader returned on this run. A missing key means the reader
was skipped. A null date means the attempt produced no usable rows. Check `series` for
the failure reason or the newest date still saved. Older status files lack `attempted`.
The top-level `ranAt` dates the attempt. A second run can skip on the
lock and exit successfully, as can an explicitly disabled series. A failed series causes
a nonzero exit. The health sweep has no row for these series yet. The `macro` tool marks
a series unavailable past its age limit. Adding a series means adding one row to
`MACRO_SERIES` in `src/data/macro-series.ts`; the job and this table follow from it.

### FRED reads

Use your own API key for live requests. Do not schedule a copy refresh. Both legacy
refresh commands exit with status 2 without reading, writing or fetching data. Stored-only
pages show unavailable readings. A macro request can finish successfully with gaps, so
check the missing series and release coverage. See [data coverage](data.md).

### Real levels

`scripts/refresh-real-levels.sh` skips the refresh when Yahoo is off. A successful skip
means the saved dates have not advanced. With Yahoo enabled it refreshes the saved
daily closes behind `market`'s real levels (indexes, rates, currencies, oil, metals and the
index futures) up to the last completed US session, asking only for symbols that are behind.
Before it existed, only the site's price loop refreshed them, and only while someone had the
site open, so rows sat weeks old. `market` now holds back any row older than that session
and lists it under its stale heading with its date. Run it after 17:00 New York and before
the morning read. It exits 1 only when a request fails; a symbol whose source has no newer
close yet is named in its summary, and `market` holds that row back with its date.

<!-- macro-series-table -->
| Key | Series | Unit | Source | Daily run asks back | Stale after |
|---|---|---|---|---|---|
| `eurusd` | Euro in US dollars, ECB reference rate | USD per EUR | ECB `EXR/D.USD.EUR.SP00.A` | 10 days | 7 days |
| `us2y` | US two-year Treasury yield | percent | FRED `DGS2` | 10 days | 7 days |
| `de2y` | German two-year federal yield (Bundesbank, Svensson method) | percent | Bundesbank `BBSIS/D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A` | whole series | 7 days |
| `brent` | Brent front-month futures | USD per barrel | Yahoo `BZ=F` | 10 days | 7 days |
| `brent-spot` | Brent spot, Europe | USD per barrel | FRED `DCOILBRENTEU` | 30 days | 12 days |
| `eu-gas` | Dutch TTF front-month gas futures | EUR per MWh | Yahoo `TTF=F` | 10 days | 7 days |
| `eu-gas-monthly` | European natural gas, monthly | USD per million BTU | FRED `PNGASEUUSDM` | 200 days | 100 days |
| `wti` | WTI front-month futures | USD per barrel | Yahoo `CL=F` | 10 days | 7 days |
<!-- /macro-series-table -->

### Bitcoin flow series

`scripts/collect-btc-flows.sh` is a plain data job with no model. It keeps four daily bitcoin
series in `btc-flows/<key>.json`, one row per UTC day: the Coinbase premium (the day's mean over
hourly closes of Coinbase BTC-USD against OKX BTC-USDT times Coinbase USDT-USD, with Coinbase's
volume), OKX perpetual funding and open interest, Deribit perpetual funding, and CME open interest
from the CFTC's weekly Commitments of Traders report. A daily run reads the last seven days (five
weeks for CME); `--backfill` reads from 2026-01-01, or from `--from YYYY-MM-DD`. OKX keeps about
three months of funding history, so older days have Deribit funding only. A stored day is never
removed and one failing source does not stop the others. The job writes
`logs/collect-btc-flows-status.json`, keeps its detail in `logs/collect-btc-flows.log`, prints one
closing sentence and exits 0 unless a source failed. `market` shows the stored series as
`bitcoinFlows`, one line each, and never fetches them itself. Binance is not used: its data
terms limit use to non-production research.

The same job checks IBIT and FBTC's SEC submissions for new or changed 10-Q/10-K filings and
stores one record per fund per quarter in `btc-fund-filings.json`. Companyfacts supplies share
counts and share creations/redemptions; the filing's complete XBRL instance supplies bitcoin
quantities missing from companyfacts. Cumulative share figures are converted into quarters,
including Q4 from the annual report, and marked as derived. Missing quantities remain missing.
An existing shared SEC pause skips this source, keeps its saved records and reports the UTC
resume time without failing the job; new refusals and request errors still fail with a reason.
The market line names each quarter, observation date and filing date (about 37 days
after quarter end for quarterly reports; annual reports can lag longer), and labels net bitcoin
inferred from the quarter-end bitcoin per share as an estimate. It is not a daily flow feed.
Daily issuer observations can instead be [imported from a local file](btc-fund-flows.md).
Each observation retains the issuer's shares, matching NAV, dates, split factor and source.
The market line estimates net creations from the change in split-adjusted shares, states coverage,
and withholds incomplete daily and five-session figures. This route never downloads issuer data.

### Daily bitcoin fund source review

Reviewed December 19, 2026 for automated reading and storage in the public application. No issuer
cleared that use: **not allowed** means a relevant restriction applies; **unclear** also disables
automatic collection. Public download buttons and robots allowances are not a reuse licence.
The extracts below are exact portions of the linked terms, not the complete agreement. Requests
used a generic client name. Refusals were respected; no data-file request or bypass followed them.

| Issuer and funds | Published daily inputs / machine-readable route | Terms and verdict | Robots for the route | Publication time evidence |
| --- | --- | --- | --- | --- |
| BlackRock: IBIT | [Product page](https://www.ishares.com/us/products/333011/ishares-bitcoin-trust-etf) links a Data Download Excel export and `latest-holdings.csv`. Shares and NAV have as-of dates; exports were not fetched after the restriction was established. | **Not allowed.** [Terms, prohibited uses](https://www.blackrock.com/corporate/compliance/terms-and-conditions): “Use any robot, spider, intelligent agent, other automatic device, or manual process to search, monitor or copy this Website”; permission is required, with an ordinary-browser exception. | [iShares](https://www.ishares.com/robots.txt) does not exclude the product/CSV path; [BlackRock](https://www.blackrock.com/robots.txt) does not exclude the linked product-data export path. | Daily as-of dates are published. No guaranteed file-release clock was located. |
| Fidelity: FBTC | [Fund dashboard](https://institutional.fidelity.com/prgw/digital/research/quote/dashboard/summary?symbol=FBTC). No verified public file containing both dated shares and NAV; the retail request returned 403. | **Not allowed.** [Terms, third-party access](https://www.fidelity.com/terms-of-use) prohibit tools “designed to provide high-speed, automated, or repeated access to Fidelity Websites.” | [Retail robots](https://www.fidelity.com/robots.txt) does not exclude `/etfs/fbtc`; this does not establish a permitted institutional-file route. | No guaranteed public-file clock established. |
| Grayscale: GBTC and BTC | [GBTC](https://etfs.grayscale.com/gbtc) and [BTC](https://etfs.grayscale.com/btc) product pages; requests returned 429. A paired daily shares/NAV file could not be verified. | **Not allowed.** [Terms, prohibited uses](https://www.grayscale.com/terms-of-service): “Screen-scrape, data scrape and/or use any robot, spider, or other automatic device, process, or means to access the Sites for any purpose”. | [ETF robots](https://etfs.grayscale.com/robots.txt) returned 429; rules not established. | No file publication clock verified. |
| 21Shares: ARKB / TBIT | [Current product page](https://www.21shares.com/en-us/products-us/tbit) has CSV download controls; the HTML links are `#`, not a stable verified paired-input file. ARKB became TBIT in December 2026; these are one fund. | **Not allowed.** [Terms, user conduct](https://www.21shares.com/en-us/terms-of-use): “systematically, or by any automated means, extracting Content or other information or data contained in the Site to populate databases or other sites”. | [Robots](https://www.21shares.com/robots.txt) allows the US product path; named AI bots have separate ABTC/AETH/ASOL exclusions. | Daily end-of-day values; no guaranteed CSV release clock located. |
| Bitwise: BITB | [Product page](https://www.bitwiseetfs.com/single-asset/bitb) publishes dated NAV and shares. No stable paired-input CSV/JSON verified. | **Not allowed for the proposed feed.** [Terms, intellectual property](https://www.bitwiseetfs.com/terms-of-service): “You may not copy, reproduce, upload, republish, transmit, create derivative works of, publicly perform, or distribute any materials”; the clause requires express written permission. | [Robots](https://www.bitwiseetfs.com/robots.txt): `Allow: /`. | Dated product observations. Proof-of-reserves figures explicitly settle on T+1 and are a different dataset; no paired-input release clock located. |
| VanEck: HODL | [Product page](https://www.vaneck.com/us/en/investments/bitcoin-etf-hodl/); generic requests redirected repeatedly, so no paired-input file verified. | **Unclear.** [Legal, copyright](https://www.vaneck.com/us/en/legal/): “You may, however, print or electronically store copies of the information for your own personal use.” Commercial reuse needs consent; automated stored-feed permission was not established. | [Robots](https://www.vaneck.com/robots.txt) has `Crawl-delay: 25`; the HODL product path is not excluded. | No file-release clock verified. |
| CoinShares: BRRR | [Product page](https://coinshares.com/us/etf/brrr/) publishes dated NAV/AUM; no verified daily file with both shares and NAV. AUM divided by NAV is not a substitute for published shares. | **Not allowed.** [Copyright statement](https://coinshares.com/privacy-policy/): “may not be reproduced, modified, linked-to or otherwise used for any purpose without the prior written consent of the copyright holder.” | [Robots](https://coinshares.com/robots.txt) does not exclude `/us/etf/brrr/`; lookup and some dynamic paths are excluded. | Daily as-of dates; no guaranteed paired-input publication clock located. |
| Franklin Templeton: EZBC | [Product page](https://www.franklintempleton.com/investments/options/exchange-traded-funds/products/39639/SINGLCLASS/franklin-bitcoin-etf/EZBC). Client-rendered response did not establish a paired-input CSV/JSON. | **Not allowed.** [Terms, means of access](https://www.franklintempleton.com/institutional/help/terms-of-use): “You should not access the Site through devices or services that are designed to provide high-speed, automated, repeated access”; approved devices are an exception. | [Robots](https://www.franklintempleton.com/robots.txt) only excludes `/llm.txt`, not the product path. | No public-file clock verified. |
| Invesco: BTCO | [Product page](https://www.invesco.com/us/en/financial-products/etfs/invesco-galaxy-bitcoin-etf.html). No verified paired daily shares/NAV file from the page read. | **Not allowed.** [Terms, prohibited uses](https://www.invesco.com/us/en/resources/terms-of-use.html): “use any data mining, robots, or similar data gathering and extraction tools on the Website.” | [Robots](https://www.invesco.com/robots.txt) permits the product path, excludes URLs containing `asOfDate=`, `startDate=` or `endDate=` among others. | No guaranteed file-release clock located. |
| WisdomTree: BTCW | [Product page](https://www.wisdomtree.com/us/products/crypto/btcw) exposes product-document downloads under `/api/`; a paired daily-input file was not verified. | **Not allowed.** [Terms](https://www.wisdomtree.com/us/terms): “You may not copy, distribute or in any way reproduce information contained on this Site without the prior written consent of WisdomTree.” | [Robots](https://www.wisdomtree.com/robots.txt): `Disallow: /api`. | No paired-input publication clock located. |
| REX / Osprey: OBTC | [Product page](https://www.rexshares.com/OBTC/) publishes dated shares and NAV. No paired-input CSV/JSON verified. | **Not allowed.** [Terms, prohibited uses](https://www.rexshares.com/terms-and-conditions/): “Use any robot, spider, intelligent agent, other automatic device, or manual process”; the clause requires permission to search, monitor or copy the site. | [Robots](https://www.rexshares.com/robots.txt) has empty `Disallow:` and `Crawl-delay: 10`. | Dated end-of-day observations; no guaranteed file-release clock located. |
| Morgan Stanley: MSBT | [Product page](https://www.morganstanley.com/im/en-us/individual-investor/product-and-performance/etfs/morgan-stanley-bitcoin-trust.html) returned 403. [Launch](https://www.morganstanley.com/press-releases/msim-enters-with-launch-of-morgan-stanley-bitcoin-trust) confirms the newer fund. No paired-input file verified. | **Unclear.** [General terms](https://www.morganstanley.com/terms.html): “this web site is for your personal and non-commercial use only”; the investment-management terms request returned 403. Automated stored-feed permission was not established. | [Robots](https://www.morganstanley.com/robots.txt) does not exclude the product HTML; content paths have exceptions and named AI groups have separate allows. | No daily-file clock verified. |

The reviewed set includes the newer OBTC and MSBT and treats TBIT as ARKB's successor rather than
an additional fund. Mixed-asset, futures, leveraged and options funds are outside a spot-only total.
This review did not establish a permitted complete machine-readable feed. Future issuers and terms
changes need the same review before any fetcher is enabled. Unknown release times remain unknown;
the NAV valuation time is not a promise about when a file appears. The local-file route does not
grant rights to acquire, scrape or redistribute the underlying observations.

Third-party daily feeds remain excluded: [SoSoValue's terms](https://sosovalue.com/developer/legal/terms)
restrict bulk independent databases and [Farside](https://farside.co.uk/btc/) reserves its rights
without granting a reuse licence. [Nasdaq](https://www.nasdaq.com/legal) and
[Cboe](https://www.cboe.com/terms) terms do not establish permission for the proposed exchange feed.

All suggested schedules use `America/New_York` (including daylight saving time). These
new jobs have no installed timers; schedule `scripts/run-job.sh <name>` with your scheduler.
For Codex, set `DESK_JOB_ENGINE=codex` and `DESK_JOB_MODEL=gpt-6.1-sol`.

Premarket runs started at or after 09:30 New York time skip the engine and leave no job log.

### Scheduling jobs

Any scheduler works: it runs `scripts/run-job.sh <name>` from your checkout. The runner moves
into its own checkout, puts `~/.local/bin` and `~/.bun/bin` at the front of `PATH`, and uses
the engine's own sign-in rather than API keys. The examples run premarket on weekdays at
08:30 New York time; replace `/path/to/checkout` and `/path/to/data`.

The runner's `done: <log>` means the job ran, not that it passed: the verdict is the last
line of that log. `healthcheck` answers `FAIL` with a setup note when no account is readable,
so without a broker expect `FAIL` there even though the run itself worked.

#### Linux with systemd

```sh
DESK_JOB_ENGINE=codex scripts/run-job.sh healthcheck
mkdir -p "$HOME/.config/systemd/user"
cp ops/systemd/desk-premarket.{service,timer} "$HOME/.config/systemd/user/"
# Edit WorkingDirectory and ExecStart for your checkout, and Environment for your data path and engine.
systemctl --user daemon-reload
systemctl --user enable --now desk-premarket.timer
```

The service does not inherit your interactive shell. Set its `DESK_DATA_DIR` to the same
absolute private desk path and `DESK_JOB_ENGINE` to `codex` or `claude`; carry `DESK_ENV_FILE`
as another `Environment=` line if you use a custom credential file.

#### crontab

`CRON_TZ` is understood by cronie and some other crons, not by every one. Without it, cron
uses the machine's time zone, so convert 08:30 New York time yourself.

```crontab
CRON_TZ=America/New_York
DESK_DATA_DIR=/path/to/data
30 8 * * 1-5 /path/to/checkout/scripts/run-job.sh premarket >/dev/null 2>&1
```

The job writes its own log under the data directory, so cron's mail is not needed.

#### macOS with launchd

Tested on macOS 26 on Apple Silicon. Some feeds (the voices, newsletters and X feed stores
among them) read `/proc` and run only on Linux. Keep the data directory on a real path, such
as the default `~/.oml-desk`: on macOS `/tmp` and `/var` are links to `/private`, and the
stores refuse a linked folder anywhere on the data path.

The runner works with the stock `/bin/bash`; `brew install bash` is optional. It needs two
Homebrew packages:

```sh
brew install coreutils flock
```

- Coreutils installs `gtimeout` and `gmktemp` in Homebrew's `bin`, and the plain `timeout`
  and `mktemp` names in `opt/coreutils/libexec/gnubin`.
- `flock` comes from Homebrew's own collection; `util-linux` does not ship it on macOS.
  Version 0.4.0 or newer supports the `-E` and `-w` options the watch runners use.
- `setsid` needs nothing: without it, the engine runner uses the system Perl's
  `POSIX::setsid()`.

launchd starts jobs with only `/usr/bin:/bin:/usr/sbin:/sbin` on the `PATH`. The shell scripts
add the Homebrew folders on macOS themselves, the Flex refresh uses that same timeout/gtimeout resolver. Other Bun watchers can still need
plain command names, so set `PATH` in the job as well. launchd does not expand `$HOME`, so write your home
folder out in full:

- Apple Silicon: `/Users/alice/.local/bin:/Users/alice/.bun/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`
- Intel: `/Users/alice/.local/bin:/Users/alice/.bun/bin:/usr/local/opt/coreutils/libexec/gnubin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`

launchd uses the Mac's own time zone, so set the hour for your zone. Save this as
`~/Library/LaunchAgents/org.example.desk-premarket.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.example.desk-premarket</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>/path/to/checkout/scripts/run-job.sh</string>
    <string>premarket</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/Users/alice/.local/bin:/Users/alice/.bun/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>DESK_DATA_DIR</key><string>/path/to/data</string>
  </dict>
  <key>StandardOutPath</key><string>/path/to/data/logs/launchd-premarket.log</string>
  <key>StandardErrorPath</key><string>/path/to/data/logs/launchd-premarket.err</string>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>
    <dict><key>Weekday</key><integer>2</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>
    <dict><key>Weekday</key><integer>3</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>
    <dict><key>Weekday</key><integer>4</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>
    <dict><key>Weekday</key><integer>5</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>
  </array>
</dict>
</plist>
```

Load it, run it once now to check it, and unload it when you no longer want it:

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/org.example.desk-premarket.plist
launchctl kickstart "gui/$(id -u)/org.example.desk-premarket"
launchctl bootout "gui/$(id -u)/org.example.desk-premarket"
```

Without the two log paths above, whatever the runner prints to the terminal is lost; the
runner's own logs are in the data directory's `logs/` either way. On an Intel Mac, use the Intel
`PATH` above.

#### Windows

Native Windows isn't supported. Under WSL2, follow the Linux instructions; a WSL2
distribution with systemd enabled can use the timer above, otherwise use cron.

Use one scheduler for a job. Logs are under the data directory's `logs/`; the runner prevents
overlap and stops a run after 55 minutes (40 for OpenCode). Configure the data directory and private runtime
settings before scheduling research. Notes and ideas are drafted in private `job-drafts/`
and published only after the engine completes successfully (including an alert); interrupted
or limited jobs retain unpublished drafts there, outside `whats_new` and `read_notes`.

### Running with Coplora

A Coplora board's shell schedules are one more option for running these jobs, not a
requirement. A schedule runs the same command a timer would, `scripts/run-job.sh <name>` from
the checkout, at the times and in the time zone suggested above. Keep the schedule ids in your
own private setup, not in this repository, and use one scheduler for a job, as above. A plain
job never needs the board; the parts that do are listed in the [README](../README.md).

## Angles

Angles writes the weekly page. Nine independent lenses each answer only
their own question from one shared evidence pack, one judge keeps the best of them and writes
the page, and a reviewer on the other engine tries to break it before it is installed.

| Lens | Its question | Prompt |
|---|---|---|
| Macro | Which regime is this, what are the odds of each path, and which dated tells decide it? | `personas/macro.md` |
| Reflexivity and policy | Which loops feed on themselves, have they turned, and what do the policy actors want? | `personas/reflexivity.md` |
| Positioning | Where is big money leaning or trapped, and which flows are forced? | `personas/positioning.md` |
| Quant | What do base rates say for this setup? | `personas/quant.md` |
| Long view | Which slow forces shape the next five to ten years, what are the odds of each long path, and which slow tells decide it? | `personas/long-view.md` |
| Trader and options | What do the tape and the options say, and which structure fits? | `personas/trader.md` |
| Owner-business | Which businesses are worth owning at these prices, and which not at all? | `personas/owner-business.md` |
| Wildcard | What indirect or cross-asset idea is the crowd missing? | `personas/wildcard.md` |
| Contrarian | What is the strongest case against the emerging view? | `personas/contrarian.md` |

The first five are world lenses: they give odds, dated tells and a risk level and never name a
single stock as a trade. The long view looks five to ten years out, and its odds move only on
named evidence, so it alone also reads its own last note, which the launcher copies into the
pack as `long-view-previous.md`. On the first run that file holds
`<dataDir>/angles/long-view-seed.md` when present, or a line saying there is none. The judge puts
the long view in a **Long view** block inside Stance, after Possibilities. The trade lenses propose sized trades as material for the judge. The
contrarian argues against the crowd's story and the desk's standing view, with keep or flip and
a size for each big bet; it is a lens of this run only, not a step of every call. No lens logs
ideas, and no lens gets a holding, a trade or the portfolio question in its brief: only its own
question, the pack and the owner's feedback file (`lead/owner-feedback.md` in the data folder). The contrarian alone also reads the weekly page and the desk's view.

The judge (`angles.md`) writes a draft page from the lens notes; the draft is the check note
for every swap. The reviewer (`angles-review.md`) tries to break it. The judge answers once,
logs each remaining swap with its check, review, verdict and tape, and saves `Angles <run-id>`.
The run then installs that note's page as `weekly/<date>.md` and `weekly/latest.md`, which
`whats_new` returns whole. The page has five parts, in this order: Result (the week and since the start
against the S&P 500 and the Nasdaq 100, worst line first, what the desk's calls added or cost,
and the effort line), Stance, Big bets, Swaps, and at most three Decisions for you. Decided
lines written during the week carry over to the next page. The lead conversation gets one
information-only message naming the page; it decides what the owner hears. No step places an
order.

The judge and the reviewer also read `book-records.md` in the pack: every warning sign and
outside-calendar record the desk's view holds, with its id, and the business test and date of
every single company at 3% of the portfolio or more (`src/business-tests.ts`), which says when one
has no test, no date, or a date that passed without a verdict. Under its checks the judge may write a
`## Desk view changes` section with a `signs` and an `outside` block (the older `## Book changes`
heading is still read); only the one in the final note counts, and only after the page is
installed does the run apply it to `desk-view.json` through `src/angles-desk-view.ts`: it
turns signs on and adds new calendar records, never the reverse, and the report to the lead
lists what it applied and what it refused.

Every agent is a visible Coplora conversation named `Angles <run-id> / <role>`, so the run
needs a Coplora board and does not run without one. For the watches that can run without a board,
check the [delivery requirements and phone restriction](book.md) before enabling
notifications. Level, event, macro, forced-flow and VIX-curve watches can use Telegram.
A completed job can have a failed or uncertain delivery. Check the saved outcomes.
Voices and first-mover notices need a board. The model and
effort for each role are set in `src/angles.ts` and can be changed there; for example, the lenses
on a Claude model at high effort and the reviewer on a Codex model at xhigh. The question is posed to the judge and the reviewer
for the whole portfolio, so a brief can't anchor the page on the last name discussed.

```sh
scripts/run-angles.sh                    # the default whole-portfolio question
scripts/run-angles.sh "Is now the time to add risk, or to wait?"
scripts/run-angles.sh --dry-run          # build the pack and write every brief; start nothing
scripts/run-angles.sh --resume 2030-04-14T06-00   # example stopped run: keep its pack and lens notes, start the rest
```

A resumed run reads the pack its lenses read and keeps every note already saved: a lens note,
the judge's draft, the review and the final page. It starts only the roles without a note, sends
Part 2 to the judge named in the old record, installs a final page already saved without sending
anything, and keeps the old record beside the new one as `state-before-resume-<time>.json`. Give
it the same question the stopped run had, if any. A judge or reviewer conversation the stopped
run left open must not be resumed as well.

The launcher first counts the week's sessions (`scripts/count-sessions.ts`, for the effort
line), then builds the pack once in `<dataDir>/angles/<run-id>/evidence/`: the owner file,
`account`, `market`, `macro` with the warning rows, `forced_flow` for 30 days, `scoreboard`,
a one-line-per-note digest of the last seven days' X, voice-watch, newswatch and black-swan
notes, and `whats_new` with `peek: true` for the roles that read the weekly page and the desk's view. The desk calls use
broker client 200 unless `DESK_IBKR_CLIENT_ID` says otherwise, so the agents don't each open a
broker session. Agents find their own notes by title; the launcher waits for them (lenses 90
minutes, judge 75, review 60, the final page 45). A lens with no note by its deadline is named
as missing in the judge's brief and in the report; a run with no lens note, no draft, no completed
review note or no final page stops and tells the lead; when the lead's conversation does not
accept the notice, it goes once to the watch triage seat, and the run record keeps both results.
A failed review leaves the draft unreviewed and the old weekly page in place; the judge is not
sent Part 2. A page without its five parts or with a code fence is not installed. A start or
message whose answer was unclear is recorded and never repeated, except Part 2: when every read
of the judge's state for ten minutes shows it idle with no page, it is sent once more. The
run record is `<dataDir>/angles/<run-id>/state.json`; a dry run also writes `briefs/`. One run
at a time.

The desk runs it every Sunday at 07:00 in the desk's time zone for the weekly plan, and by hand when a
warning sign changes state or on a big shift.

## Daily page

Make one sealed private HTML page from saved desk data:

```sh
bun scripts/daily-page.ts --hand /private/morning.json --out /private/morning.html
```

The hand is strict JSON with `version:3`, `currentDecisionIds` (up to 50 distinct current
live idea IDs), optional `planId`, up to three `actions` annotations and up to six
`eventReasons`. Older hand files are rejected. A minimal hand is
`{"version":3,"currentDecisionIds":[]}`. Configured plans require an explicit hand or
private-config plan ID; both must match when supplied.

An action annotation has `source:{kind:"idea",decisionId}` or
`source:{kind:"standing_plan",planId}`, `verb` (six words) and `why` (one sentence,
22 words). Event reasons have `eventId` and `why` (one sentence, 14 words).
Selections and annotations never grant consent or override stage, price, size or order.
Every selected qualified action needs its annotation; duplicates/dangling references fail.
All free text rejects money amounts, account identifiers, markup and links. Only typed
source prices and option strikes can print currency amounts; portfolio money and quantities
never enter the renderer. Errors name the part/count without echoing its contents.

Private `dailyPage.instruments` maps symbols to `{name,kind,currency,venue?}`, where kind
is `company|fund|crypto|other`. Use plain names and ISO currencies; these declarations do
not prove completion, native venue or approval. `dailyPage.planId` selects one existing
plan. The old `dailyPage.markets` config remains readable but its separate market block
is replaced by the index/breadth block.

The six blocks are actions, waiting prices, dip/breadth, the selected standing plan,
holdings and next events. Prices retain their own saved time and basis; a saved snapshot
never becomes a live hit. Holding moves require affirmative raw closes at the headed known
venue session and its exact expected predecessor. Missing/foreign/unverified evidence stays
a dash. Breadth uses up to 60 actual local sessions with eligible counts, while the MCP
market response stays compact. Plan steps consume the bounded local indicative witnesses,
never exact global ranges. Strict purchase facts remain unknown for unzoned original
report clocks even when the legacy ledger has a status. Portfolio strips preserve actual
weights, residuals, borrowing and missing inputs. Incomplete checks cannot claim nothing
needs attention.

A holding has one sell line: a current Book `below` level whose note says "sell line"
(with no expiry or an inclusive unexpired date), otherwise the newest eligible long
desk or owner decision. If it has no positive exit, no older line is revived; a diagnostic
names the symbol and current decision. Explicitly acted-on posts qualify; skipped,
waiting, option and sale ideas do not. Only a complete close at or below that line
marks "exit reached". Coverage checks the selected line, not unrelated idea exits.

Selected share or fund sell/trim decisions with a positive portfolio percentage appear
as sales at the open with no limit set. They display the stated size without creating
a stage, order, fill or consent. The latest saved complete same-currency regular close
is only a labelled reference; an unverified venue calendar cannot make it a trigger
or a verified holding close. Missing reference prices stay blank with partial coverage.
Company configuration errors identify the original hand index, symbol and missing field.

Optional existing-idea metadata is `stageFraction`, `orderIntent`, `ownerResponse`
and `discussions`. Missing stage does not authorize full size. Limits are explicit intent;
reference leg premiums are not limits. Changed/cleared/withdrawn economics retire consent
and queued evidence; absent metadata preserves legacy economic hashes. Amendment omission
inherits, and null stage/order records the clear operation while canonical economics omit
the cleared value. A response uses exact retained whole words/time/evidence and the returned
current intent hash; it is never approval/execution or erasable to reopen unchanged terms.
Discussions use server-computed current `read_notes` revision/digest witnesses and validated
linkage, never owner consent. Unsupported native currency/contract/collateral stays unavailable.

The command prints only the path. It uses saved scoped account data, bars, ideas, plan
calculation and calendar caches without opening a broker or refreshing a provider.
Missing account data writes a short useful page and exits 0; bad hand/config/selection or
output errors are short and contain no stack trace. Owned single-link destinations use
descriptor writes at mode 0600 and reject symlink paths. Inline CSS/SVG follows device
light/dark settings; there are no scripts, links, forms, external fonts or requests.
Publishing, schedules, Telegram and installation reply identity stay outside this command.

Scheduled checks save findings, missing publication, overlap and reached limits as successful runs. Only inability to run or save the job itself exits nonzero. Operational problems belong in private logs and one deduplicated Coplora message to the responsible agent; they never go to the owner's phone. The agreed band-rule notice, agreed price alarms, morning line and replies to the owner's Telegram messages retain their delivery routes.

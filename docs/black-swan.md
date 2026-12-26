# Black-swan watch

The watch collects free machine-readable evidence every ten minutes, around the clock,
including weekends. A qualifying episode wakes one Claude Opus conversation at high effort
on the installed Coplora board. The agent follows [the judging brief](../jobs/black-swan.md).
This is a stress and market-plumbing watch, with partial coverage. It does not place orders,
change the Book, or make an invested portfolio safe. Price shocks, the Book's 2022 switch
and impaired funding or access are separate judgments.

The installation starts in **lead-only observation**. `deliverTo` remains `lead`; changing
that private value to `owner` requires the installation's release decision after review
and at least a week of observation including a weekend. No schedule is installed by this build.

## Commands and private files

Run these from the repository with the installation's ordinary Bun and private Coplora settings:

```sh
bun scripts/black-swan-watch.ts
bun scripts/black-swan-health.ts
bun scripts/black-swan-watch.ts --dry-run
bun scripts/black-swan-health.ts --dry-run
bun scripts/black-swan-watch.ts replay
bun scripts/black-swan-watch.ts deliver <hit-id>
bun scripts/black-swan-watch.ts report --since 2026-10-22T00:00:00Z
```

The poller is for a `*/10 * * * *` shell schedule. The independent health check is for an
hourly schedule, such as `5 * * * *`. Each command takes its own nonblocking `flock`.
Schedule commands are `cd /path/to/checkout && bun scripts/black-swan-watch.ts`
and `cd /path/to/checkout && bun scripts/black-swan-health.ts`; replace `/path/to/checkout`.

Private data lives under `<desk data directory>/black-swan/`, normally
`~/.oml-desk/black-swan/`: `config.json`, `state.json`, `status.json`, `health.json`,
`hits/<id>.json`, `verdicts/<id>.json` and the append-only `observations.jsonl`. Directories are private and JSON is written
atomically with mode 0600. The shared level-watcher writer supplies file/directory sync.
Corrupt state stops the poller; it never resets history and repeats notifications.
Dry polling uses a separate `dry-run/` tree, cannot consume real episode memory or starts,
and has no starts or sends. Its isolated state persists between dry polls so cache and recovery behavior can be observed. Replay also has no starts or sends.

`config.json` is the single installation policy source for enabled feeds and URLs,
keywords, severity mapping, stress steps, hysteresis, funding levels, stablecoin persistence,
daily start cap, interrupt window and delivery target. Public defaults are provisional;
private board links are intentionally absent from the public tree. The private `desk.config.json` supplies `lead` for approved delivery and `buildLead`
for the build lead's operations reports, using the same installed MCP `send` route as
job-watch. The old `ownerLead` and `healthLead` feature keys are rejected. Secrets stay in the existing installed clients and are never printed.

## Sources and severity

| Source | Machine-readable path and behavior | Coverage or severity mapping |
| --- | --- | --- |
| AWS Health | Public `currentevents` JSON, including UTF-16 responses | Strict requires explicit major/critical or service-disruption wording. Undocumented numeric codes are not guessed; a configured numeric mapping is empty by default. Broad accepts an open core-service incident. |
| Microsoft Azure | Official status RSS | Explicit severity/disruption wording in strict mode; any open core-service item in broad mode. An old item or a missing item alone does not prove restoration. |
| Google Cloud | Official incidents JSON | `high` maps to major; structured `SERVICE_DISRUPTION` is disruption evidence. Medium/low alone do not meet strict severity. Broad accepts an open core-service incident. |
| Cloudflare | Official Statuspage incidents API | `major` and `critical` qualify in strict mode; minor qualifies only in broad mode on a core service. |
| Coinbase and Kraken withdrawals | Their official Statuspage APIs | Broad withdrawal impairment wakes immediately, including a minor incident: several assets or exchange-wide withdrawals. Scheduled/routine maintenance is excluded. One-asset or one-network delays are recorded as suppressions and do not wake. |
| Nasdaq systems | Official system-status RSS | Same explicit wording rule as Azure. Routine IPO messages do not qualify. |
| Nasdaq halts | Official trade-halt RSS and native reason codes | Only configured `MWC1`, `MWC2`, `MWC3` qualify. Tests, resumption notices and single-stock pauses such as `LUDP` or `M` are ignored. Native Eastern halt date/time is used rather than RSS midnight. |
| JPX | Official English market-news RSS | Headline sweep, not a complete Japanese-language venue status feed. Single-stock notices are not interpreted as market-wide halts. |
| CISA | Official advisory and news RSS | Any new Emergency Directive carried there; or joint active-exploitation evidence naming finance, payments, cloud or exchanges in title/summary. Dedicated directives coverage is incomplete. |
| FRED | Your own FRED API key, live observations only | VIX close, aligned VIX3M and twenty valid spread observations. Daily observations are delayed. |
| Nasdaq 100 | Desk `quotes` for QQQ in the scheduled US regular session | One ordinary budgeted read per poll. QQQ is a fund proxy; stale/missing trade timestamps or changes are unavailable, not zero. Existing broker/provider budgets remain authoritative. |
| Bitcoin | Coinbase public USD ticker plus completed minute at the 24-hour baseline | Fresh every poll, with no hourly price cache. |
| Dollar funding | New York Fed SOFR percentiles and repo operations; FRED IOER/IORB | Daily delayed diagnostic, refreshed hourly. Since July 2021, accepted amounts across the daily Repo results are standing-facility usage. The documented `securityType=srf` cross-check currently returns empty; it does not replace the actual results. Pre-2021 operations are the historical precursor. |
| Stablecoins | USDT/USD books on Coinbase and Kraken; USDC/USD books on Bitstamp and Kraken | More than 1% on the same side of a dollar for thirty minutes at ten-minute samples on both venues. A sampling gap above fifteen minutes resets persistence. Coinbase retail USDC conversion is never used. |
| Broad news | Disabled by default; when explicitly enabled after a successful live source poll, uses GDELT DOC 2.0 article-list JSON. Google News is not included, because its robots and terms forbid automated reads; see the [terms review](news-sources.md#terms-review-2026-12-20) | One query per ten-minute poll rotates institution incidents, market halts and confirmed disruption. Each branch is checked every 30 minutes over a 40-minute window, with 10 minutes of overlap and a cap of 250 results per query. Headline matching is English only. Headlines are leads for the judge to confirm, not confirmation. First-seen times are not publication times; coverage is bounded and incomplete. The hit retains the GDELT attribution sentence and project link. |
| Desk news and X | Existing local news caches and X archive | No new news/X spending; issuer news is not a general wire and stored X is not continuous surveillance. Stale news or a busy/unavailable X archive remains a gap. |

Each poll requests fresh FRED observations with your own key. Missing credentials,
failed requests and incomplete or stale results leave the source unavailable. No old
reading can clear an episode or raise a new alert. The judge receives the reason and
health reporting tracks how long the source has been unavailable. No observation
history is written to the replay data.
FRED requests, including host-pacing waits, respect the poll's cancellation signal.

Core status incidents must be open for **more than two hours**. Market-wide halts and
withdrawal failures are immediate. `severity` selects `strict` or `broad`; both are replayed.

These named gaps are included in every hit: **Interactive Brokers status, NYSE status,
Cboe status and Federal Reserve payment services (Fedwire, FedACH and FedNow)** have no
verified suitable free feed in this build. Their HTML pages are excluded. **CISA directives
are partial; European venues are unverified; JPX is English-only; news and stored X are
partial.** Temporary unavailable feeds are added to the same hit's gap list. No green
screen or empty feed is asserted to mean that all markets are healthy.

Hormuz, Taiwan and chip supply qualify through confirmed shipping stoppage, enforced
blockade or halted production language. Rhetoric alone does not qualify. This watch reuses
the existing Book oil/futures watch rather than adding another oil-price collector.

## Exposure, funding and provisional levels

The newest validated, account-matching saved reading under two hours old is preferred.
Otherwise the existing account read is attempted. Free cash after gross short-put
collateral uses the shared `putCollateral` helper and matching FX. Unknown exposure uses
tight wake thresholds. It changes attention only, never delivery, wording or sell rules.

| Wake level | Normal | Free cash after puts below 10%, or unknown |
| --- | --- | --- |
| VIX close | Above 30 | Above 25 |
| VIX term structure | VIX above same-date VIX3M | Same |
| QQQ intraday loss | At least 4% | At least 3% |
| Junk spread rise over twenty sessions | At least 0.75 percentage points | At least 0.50 points |
| Bitcoin rolling loss | At least 10% | Same |

The hit's funding reading contains only USD cash and USD put obligation percentages,
their coverage ratio, and excess liquidity divided by net liquidation. Original native
cash balances and excess liquidity remain in private saved account readings. Missing
fields in older readings produce unknown funding, never an inferred zero balance.

Funding diagnostic defaults are SOFR minus IOER/IORB above **0.75 percentage points**,
the 99th minus 1st percentile above **1.50 points**, or repo uptake above **100 billion USD**
and **three times** its recent median for **two observations**. The first two identify
16–18 September 2019 (the rate-gap component on 17 September), and dispersion identifies
16 March 2020 in retained data. The September 2019 and March 2020 quarter ends alone do
not qualify. This is provisional diagnostic calibration, not calibrated recall of Treasury
dysfunction; publication-time vintages and older credit-spread coverage are missing.

## Episodes, cap and recovery

A shared alias table normalizes provider and institution names, including AWS/Amazon Web Services, Azure/Microsoft Azure and Google Cloud/GCP. Status and headline evidence about the same provider and incident type on the same day join one episode; native incident IDs remain attached for restoration checks. A continuing headline follows the active episode across dates and publishers. Unknown institution headlines retain
a text fingerprint to avoid merging every unnamed bank. This cannot fully resolve distinct
simultaneous incidents at one institution; the judge receives the raw evidence.

Syndication by another publisher is not worsening. New providers, services, regions or
institutions, unresolved duration crossing six/twenty-four hours, or another configured
market-stress step can wake again. Continuing unchanged episodes do not wake daily.
Recovery requires a successful clear observation, never a failed source: VIX two points
below its level and half a point below VIX3M; QQQ half a percentage point inside its level;
spread 0.10 points inside; bitcoin two percentage points inside; stablecoin books within
half a percent. A recovered episode can recur. Every successful matching observation updates the last-seen time, even when it does not wake. Headline-only episodes rearm only after two full quiet days of successful polls of every source that observed them. A failed/missing poll or sampling gap above fifteen minutes restarts that quiet interval. Official restoration also suppresses older headlines; the judge resolves uncertain identity or recovery.

All new/worsened signals from one poll share one hit. At most four starts per desk calendar
day are attempted, including fresh judge checks and uncertain starts. A fifth episode is
durable and queued; further queued episodes merge into the next available start. No queued
episode is dropped at midnight. The cap is reported to the operations lead once that day.
Crash-left starts and sends become uncertain; they are not blindly repeated.

## Trusted delivery and health

The verdict contract is `verdict`, `phone`, `message`, `episodes`, `noteId`, `checkedAt`; verdict is
`noise`, `unverified`, `unresolved`, `price shock`, `2022 switch` or `plumbing`.
Only `phone: true` with a verdict other than noise/unverified can deliver, once per episode
step, with an existing hit younger than twenty-four hours. The agent's accepted conversation
is the Telegram reply route. The sender uses the existing alarm sender and receipt.

Default interruptions are 07:00–23:00 inclusive in the configured desk time zone. Current mode is read from the
desk's latest dated owner-mode note; expiry is inclusive, and background code does not
acknowledge expiry for the owner. Quiet permits only plumbing verdicts. Outside the window a
message waits. Delivery checks exactly the cited episode IDs from the hit file. Unknown source rechecks wait. If any cited episode has recovered, the message is suppressed; unrelated active evidence cannot preserve it. Remaining active evidence gets a fresh judge and rewritten verdict, against the daily start cap. A capped refresh retains only that remaining evidence.
For headlines/CISA, the judge's `checkedAt` must be less than sixty minutes old. Otherwise
the same episode gets a new judge, against the same daily cap, before delivery. A pending
verdict retries next poll, but an uncertain external send is never blindly retried.

Poll findings and expected unavailable feeds exit zero and send no failure notification.
An independent hourly health command checks the last successful poll (thirty-minute
staleness limit) and feeds down for an hour when any part of the failure interval
overlaps US regular trading hours, or six hours otherwise. The session calendar
includes holidays, early closes and daylight-saving changes. It reports each problem once to the
operations lead, never the phone. It also reports a judge older than forty-five minutes without a valid fresh verdict, uncertain starts/sends, and an eligible verdict still undelivered after its interruption window closes or the hit expires. Uncertain sends are never automatically repeated. Recovery rearms a later health failure. Only an inability
to run or retain private state/config exits nonzero. A health script cannot monitor itself;
the installation's shell scheduler remains responsible for starting it.

## Proof and remaining release evidence

`replay` writes readable `timeline.html`, machine-readable `timeline.json`, source snapshots
and calibration files to the private proof directory printed by the command. It covers
September 2019 repo, March 2020 Treasury dysfunction, March 2023 banks/USDC, August 2024 yen,
July 2024 CrowdStrike, April 2025 tariffs, two retained regional outage controls and three
quiet comparison months, under both severity and exposure settings.

Publication-time update bodies are separate from revised daily/hourly diagnostic proxies.
Later severity, services or final incident reports never fill historical gaps. The report
lists detection latency and missed episodes as missing when evidence cannot establish them;
actual judge starts and sends are zero, so duplicate-message and recommendation-quality
metrics are not measured. It also reports simulated capped starts and episode/wake rates per day within each named crisis/control window. It does not extrapolate calendar-year workload; duplicate episode steps are explicitly unmeasured. These gaps prevent treating a famous
event or a quiet month as a passed end-to-end replay. One live dry run proves connectivity
only. The separate reviewer and lead-only observation are still required before owner release.

## Observation evidence

Every poll, episode receipt, qualification, wake, merge, suppression, judge start, verdict and delivery decision is appended to the private log with mode 0600. Start and send intent are durable before the external action. Each poll reads FRED afresh. Source ages include fetch age where known, the age of dated FRED observations, and publication ages for signals; unavailable ages stay null. Other public collection uses the shared host pacing/cooldown transport without retries, with a nine-minute response cache and a ninety-second request bound inside the poll deadline.

The report command prints JSON for the requested observation period, with no account amounts. It includes receipt-to-accepted-judge-wake time per episode (null while queued or dry), source ages, suppressed/merged/repeated episodes, health observations, verdicts, decisions and proposed owner messages, including lead-only and dry delivery decisions. These are operational observations, not a claim that the judgments were right. Verdict accuracy still needs the lead's review of each verdict and subsequent outcome. An hourly health check must be scheduled separately to record stuck work during a stopped poller. Reports do not start agents, send messages or fetch outside sources.

The observation report labels its GDELT enable-time split as all watch hits and wakes before and after that time. These counts include every source; they are not GDELT-only detections. The source-enabled marker records the installation change, and a report starting after that marker still retains its enable time.

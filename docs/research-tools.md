# Research tools

Stored-data research: SEC insider purchase history, theme memberships, the whole-field
ranking, the quality screen and historical event studies.

The stored leaders list points to where to look and never decides a call; a laggard
flag is never a sell reason. The list has no established edge as a trade signal. The
`rs-high` pointer uses a 126-session strength-line high without a price-gap rule for
stocks and member-based themes. Fund groups retain the fixed 252-session high
(126-session fallback) and 5% price gap; all `rs-low` rules stay fixed. Both retain
the tested minimum of 252 complete price sessions. An ETF proxy does not make a
member-based theme a fund group: engine inputs mark fund groups with `basis: "fund"`.
Replay thresholds `rsHighLookback` and `rsHighPriceGapPct` control stock/theme highs;
`rsLookback` and `rsPriceGapPct` control fund highs and all lows.

The nightly watch stores the bitcoin and oil rows blank, because neither close is final
when it runs. The morning `leaders-late` run (06:20–06:50 desk time, Tue–Sat) stores them as
first-write-wins `<date>.late-bitcoin.json` and `<date>.late-oil.json` files beside the
session, and every reader lays them over the blank rows; until then the rows stay blank.

After changing the rules, re-seed affected dated leaders observations. They
are first-write-wins, so archive the affected JSON files before running
`bun scripts/leaders-watch.ts --seed`; an ordinary seed only fills missing dates.
Preserve `leaders/why-read-state.json` and the research notes.

`log_post` records third-party material pasted by the owner in the private `owner-posts.jsonl` file. For a directional call, use `log_idea` and link its ID from the post. An authenticated Telegram draft publishes its post records with the reply and uses the configured lead link if it has no Coplora conversation. The hourly `bun scripts/paste-sweep.ts` pass reads owner messages from Coplora, extracts candidate posts with Claude and links matching ideas by source, symbol and date in the desk's time zone. A clipped excerpt ends with an ellipsis. An invalid extracted date or source price is stored as null with a note on the post. The sweep keeps its cursor and run status, including reasons for failures, in the private data directory. `--since YYYY-MM-DD` starts or resumes a dated backfill and accepts `--max-model-calls N` for that run. `pasteSweep.maxModelCalls` in private configuration defaults to 20 per run. Candidates beyond the cap remain pending. The scoreboard and generated Now page show this week's recorded posts and available poster grades.

`chart` accepts optional `image: "weekly"` or `image: "monthly"` and returns a private 1200 by 675 PNG path and range summary, using saved history and Book levels only. Run the same writer with `bun scripts/chart-png.ts SYMBOL [--monthly] [--out path]`; the default destination is `<dataDir>/charts/`. Local headless Chrome (`DESK_CHROME`, default `google-chrome`) has a 60-second timeout. Short histories retain their actual dates, partial periods are marked, and percentage Book conditions appear in the legend. Image failures preserve the ordinary chart answer. These chart levels have no tested predictive edge.

`bun scripts/long-bars.ts [SYMBOLS...] [--refresh]` saves separate private weekly and monthly MarketData candles, split adjusted with dividends unadjusted. `charts.longHistory.maxCredits` defaults to 0 (off); `DESK_CHARTS_LONG_HISTORY_MAX_CREDITS` overrides it for one run. Collection reserves paid room through the shared ledger and skips stored symbols unless refreshed. [MarketData candles](https://www.marketdata.app/docs/api/stocks/candles/) cost one credit per 1,000 candles per request; weekly and monthly are separate requests. Coverage depends on the provider and plan, so pictures say “available history from”. Before daily coverage, verified provider candles extend the chart; a median overlapping close gap above 1% refuses the splice. Monthly uses daily candles from its first fully saved month; only a failed or empty monthly request permits flagged weekly approximations. `bun scripts/floor-map.ts` saves `<dataDir>/floor-map.json` for saved holdings plus Favorites (Favorites only without a saved account snapshot); `floor_map` reads it, sorts by nearest floor and marks stale weeks. `chart` computes weekly and, with 36 completed months, monthly floors locally: confirmed close pivots and weekly wick turns clustered within the greater of 3% or half the median high-low percentage range over the last 52 completed weeks. Zones need two qualifying wick visits at least three weeks apart; broken range edges flip roles. Rows give the latest saved daily close and each zone’s distances from it and the completed-period close, plus trend, range and 50/200-week (10/40-month) averages. Open candles are excluded from these levels. No floor, pattern or average is a forecast.

`bun scripts/floor-watch.ts` collects missing capped long history and rebuilds the map after settled Friday bars. Only that completed week's rows can alert: within 3% above the main floor or range bottom, or a close below one held by the preceding week. Qualifying zones need at least two touches spanning 52 weeks; next floors are excluded, and a main floor that was a ceiling needs the same span. One deduplicated lead message lists every hit, holdings first then nearest, with full facts in a private text attachment and up to five weekly pictures; it authorizes no order or phone notification. Private state, status and live events remain under the data directory. `bun scripts/floor-study.ts` applies the same rules to saved weekly prefixes, groups each symbol/zone's events eight weeks apart, and reports complete 4/13/26-week price returns and excess over QQQ, four-week holds/reclaims, matched symbol/year random weeks and separate live results. Today's membership creates survivorship bias; independent random draws do not establish an edge. The saved `floorRecord` appears in floor maps and below the existing picture caption; only positive excess over random at both 13 and 26 weeks with at least 100 cases permits “measured, not proven”. A thin earlier traded band shown as `belowRange` is context, never a watched floor.

With Yahoo enabled, `bun scripts/vix-curve-watch.ts` runs after each US close and saves Yahoo daily closes for the VIX, the three-month VIX and the dividend-adjusted S&P 500 and Nasdaq 100 funds from 2007 under `<dataDir>/vix-curve/`, and `market.vixCurve` reads them for the curve state (above 1 inverted, from 0.97 flat), its start and length, and its record computed from that history: the sell-at-the-next-close rule since 2010 against holding, and the median 20-session fund move after inversion starts. A close that flips into inversion after at least five closes at or below 1 sends one information-only message to the lead conversation, which answers the second flag; nothing goes to the owner's phone while a board conversation is configured. Without one, the message can go to your own Telegram chat; a delivery can fail. Spot VIX against the three-month VIX stands in for the first two futures because CBOE's terms for storing its settlements were not established.

`forced_flow` is the calendar of trading someone must do: Nasdaq-100 and S&P 500 changes, Nasdaq-100 fast entry for new Nasdaq listings (computed from the listing day and folded into the December reconstitution), quarterly rebalances, option expiries and lock-up releases read from the prospectus unlock table. `bun scripts/forced-flow-watch.ts` runs after each US close: it reads the newest 424B4 or 424B1 prospectus of each held, Favorite, recent-idea or noticed name once, saves `<dataDir>/forced-flow-listings.json`, and sends the lead conversation one information-only message per event when a dated event for a holding, Favorite or recent-idea name is 10 trading days out or less (again only if its date moves); with no board conversation configured, that message can go to your configured private Telegram chat. Delivery can fail. When index providers' own releases cannot be read from the desk's host, announced changes enter through the tool's `add` with their source link and stay "reported" until the provider's own notice confirms them; `whats_new.forcedFlow` carries the next 30 days.

`whats_new.quietWatches` shows how much each watch silenced: `{ hours: 24, counts, files }`, the number of lines each watch wrote only to the quiet log in the last 24 hours and the absolute paths of the day files read (today's and yesterday's UTC day). It never carries a line's text; open the files for that. The field is never cut when the summary is short of room. A missing log gives empty counts and no files.

## Insider purchase history

Current Form 4 purchase discovery through `insiders` without `symbol` checks cached sources first, spends up to 10 seconds on new SEC reads per call, and lists covered and pending symbols so a repeat can continue from the cache.

Run `bun scripts/backfill-insiders.ts --dry-run` first to inspect actual full local price
coverage, then `bun scripts/backfill-insiders.ts` to collect SEC history. The default basket
is configured themes plus the broker's visible stock holdings and option underlyings; dated
local holdings are the fallback. An explicit `--symbols AAA,BBB` batch needs no broker read.
Symbols without usable bars or a current SEC ticker/issuer match are reported and skipped.
Each issuer's first and last local bar bound its filings and stored purchases; no earlier
filing documents are requested. Owned bars take precedence over legacy histories.

The collector checks SEC quarterly master indexes. Where published, the SEC's
[Insider Transactions Data Sets](https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets)
provide as-filed structured rows, avoiding individual downloads for grants and exercises.
[SEC's schema](https://www.sec.gov/files/insider_transactions_readme.pdf) documents the tables
and the quarter-boundary publication lag. Index/table disagreements, unmatched index entries
and quarters without a bulk dataset are verified from original filing XML. Existing XML
caches are reused before uncached work. Downloads share the desk's SEC user agent and
cross-process pacing, below SEC's shared ten-request-per-second ceiling. No paid data is used.

`--quarters N` bounds unfinished quarters per invocation; `--max-filings N` bounds uncached
individual filing work. They are work limits, not claims of complete coverage. Rerunning
resumes atomic checkpoints and skips complete coverage without downloading its sources again.
A changed basket or expanded bar range reuses cached quarter sources for newly requested
coverage. Purchase dates are bounded by local bars, including purchases reported in a later
quarter. Ongoing-quarter indexes refresh every 12 hours; completion requires an index fetched
after quarter-end in New York. A pre-close index refreshes once before becoming immutable. Partial quarters and errors are explicit; an incomplete bounded run exits with code 2.
Only one writer may collect into a data directory; a dead process's writer lock is reclaimed.

Compact quarter files live in `dataDir/insider-history`, independently of the raw SEC cache.
They contain acquired, non-derivative code-P purchases and all relevant Form 4 amendments,
with public filing dates, original-amendment dates when reported, owner identities/roles,
shares/prices, reported security/ticker, flags, referenced footnotes and filing/dataset links.
Unknown older plan flags are labelled unreported. Code P includes private purchases; it does
not alone prove an open-market transaction. Joint/overlapping owners stay one reporting group.
An amendment cannot suppress a filing made after it; uncertain possible originals remain
excluded from confirmed groups with linked evidence. Issuers are kept separate if a ticker
is reused. Current/restated theme membership and current issuer mapping imply survivorship
and source-coverage limitations, not a point-in-time market universe.

Read historical clusters through `insiders({"mode":"history"})`; `symbol`/`symbols` or
`universe` restrict the scope, and `detail`/`offset`/`limit` retrieve full event evidence.
Defaults return ten dated events with people, sizes and links plus whole-store coverage counts.
For one symbol, `detail:true` also pages all stored purchase/amendment filings, including
unclustered and uncertain originals; separate filing counts and continuation offsets are shown.
These are first public filing-date crossings to two independent purchasing groups in a rolling
purchase-date window, not transaction-date trading signals. Forward studies start at the first
close strictly after filing. `readInsiderHistory(symbols)` exports read-only records whose
`ref` and `data` are compatible with `ParsedFiling`, plus `cik`, `symbols`, source evidence and
quarter completeness. Consumers must count unresolved coverage, group by issuer as well as
symbol, and preserve filing-date/as-of amendment semantics. The collector creates no synthetic
XML caches, service, credential, timer or live-data migration.

## Public theme memberships

After installing dependencies, run `bun run themes:refresh` (also `bun scripts/build-themes.ts`).
Run it again when you want a refreshed basket. `DESK_DATA_DIR` selects the output directory.
The small committed [ETF mapping](../config/theme-etfs.json) names the funds behind each theme;
no holdings or vendor captures are bundled. The script reads issuer-published holdings from
State Street SPDR and, if [enabled](setup.md#configuration-and-data-sources), Global X. Its Roundhill, Invesco and REX readers are switched off, because
we could not establish that their terms allow automated collection. Sequential requests use the shared
ten-second same-host gate, plus a one-second post-response pause.
It writes `sources/issuer-universes.json` and retains original files with issuer notices
under `cache/etf-holdings` in the private data directory. Each file records its exact download
URL, issuer holdings date, receipt time and content hash. A failed required source aborts
the refresh and leaves the previous generated universe intact unless explicitly allowed
unavailable. Optional failures retain a prior complete source for the same reviewed route,
or record an unavailable slot. See [issuer routes](theme-strength.md).

A present `universesFile` always takes precedence; the builder never writes to it. Without
that private file, the theme view automatically uses the generated file. Equity memberships
are unions of the named funds, not a claim that a fund exactly matches a private taxonomy.
The results expose scope notes, exclusions and unsupported themes. Only US-style stock
symbols are used; cash, derivatives and overseas ticker formats are excluded, with counts.
Overseas listings are not guessed into US equivalents. Narrow themes without a checked
source remain explicitly unsupported. Source dates can differ; the view retains them.
Existing local daily bars and a configured benchmark are still needed for returns and breadth;
this command builds memberships, not price histories.

Issuer terms were checked on **2026-10-01**. Recheck before automating on a schedule:

- **Global X US:** fund pages such as [AIQ](https://www.globalxetfs.com/funds/aiq/)
  publish dated CSV download links. [robots.txt](https://www.globalxetfs.com/robots.txt)
  permits crawling. No separate US holdings-download terms were identified on the fund
  pages; the [privacy policy](https://www.globalxetfs.com/privacy-policy) does not grant
  data redistribution rights. This is an available public endpoint, not an express
  automation or redistribution license. Keep the files local with their notices.
  A recheck on 2026-12-20 found no US terms of use, and every request to the site answered
  429, so Global X is not cleared; see the [terms review](news-sources.md#terms-review-2026-12-20).
- **State Street SPDR US:** [terms](https://www.ssga.com/us/en/footer/terms-and-conditions)
  permit reasonable copies for personal/internal use with proprietary notices retained,
  and restrict public redistribution. No specific automated-download prohibition was
  found in those terms; that is not an express automation license. The script uses the
  published daily holdings download links and keeps the files local.
- **iShares is excluded from this downloader:** [BlackRock terms](https://www.blackrock.com/corporate/compliance/terms-and-conditions)
  prohibit automated searching, monitoring or copying without permission. A working
  download URL alone does not establish permission to automate it.

The following additions were reviewed on **2026-12-19** and are disabled before any request,
including when configured as required sources. Earlier cached baskets from these issuers are not
retained by refresh. Pure parsers remain available for locally supplied files; this grants no
permission to obtain or redistribute data.

- **Roundhill: not allowed.** Its [legal disclaimer](https://www.roundhillinvestments.com/legal)
  says content may not be “stored in a database or retrieval system, without the prior written
  permission of Roundhill.” This applies to the dated CSV route under `/assets/data/` as well as
  the fund page. [Robots](https://www.roundhillinvestments.com/robots.txt) has an empty `Disallow:`;
  that does not override the restriction.
- **Invesco: not allowed.** [Terms, prohibited uses](https://www.invesco.com/us/en/resources/terms-of-use.html)
  prohibit “use any data mining, robots, or similar data gathering and extraction tools on the
  Website.” The configured TAN route uses `dng-api.invesco.com`; no separate automated stored-use
  permission was established for it. [Main-site robots](https://www.invesco.com/robots.txt)
  does not grant that permission; the API host's rules were not established.
- **REX: not allowed.** [Terms, prohibited uses](https://www.rexshares.com/terms-and-conditions/)
  cover “Use any robot, spider, intelligent agent, other automatic device, or manual process”
  to search, monitor or copy without permission. The native holdings CSV POST is not an exception.
  [Robots](https://www.rexshares.com/robots.txt) allows ordinary crawling and gives a 10-second
  delay, which does not override the terms.

Do not commit or republish generated holdings or original issuer files. The script does not
bypass denial responses, require keys or install a service. The mappings and parsers can be
reviewed independently of the fetched data.

## Whole-field ranking

`whole_field_ranking` reads the saved whole-field ranking with no providers or
account refresh. Choose `view: "ranked" | "financials" | "coverage"`, with
`offset` and `limit` (default 10, maximum 100). Run
`bun scripts/whole-field-ranking.ts --refresh --output-dir /private/output` after
cached daily closes arrive to write the dated CSV, JSON and coverage note. The
field retains every stored universe member, existing theme/Favorite member and
saved holding. Only four equal percentile parts are scored; financial companies
and unavailable inputs stay explicit. The existing quality screen below keeps
its separate contract. See [the method and data definitions](whole-field-ranking.md).

## Quality screen

`quality_screen` checks the latest settled US close using stored data only. It does
not read the account, refresh providers, spend data credits or contact the broker.
Choose up to 100 explicit symbols or `universe: "themes" | "all"` (themes by
default); `expectedCloseDate` guards the latest snapshot, not a historical screen.
The saved method requires a dated USD equity estimate strictly above $30 billion,
positive reported trailing-year earnings, and either at least 15% below the highest
of exactly 252 closes or within 4% of the 200-session mean. These configurable
defaults reproduce a method; they do not record an owner preference.

Equity value uses verified single-common-class primary filing evidence and dated
reported **outstanding** shares with the same close as the price measures. Count
age and the estimate caveat remain visible. Confirmed intervening splits normalize
once; unresolved known split, class, currency or adjustment basis stays unknown.
Comparative basic weighted-average share change is a separate period-average
measure, never the equity-value denominator. P/E and P/FCF use the displayed
validated equity estimate and compatible reported trailing-year denominators;
the annual/current-YTD/prior-YTD cash-flow bridge is validated independently.
Missing optional ratios, growth or earnings dates do not remove otherwise eligible
matches. Coverage distinguishes unknown eligibility from exclusions/no matches;
`detail: true` includes primary references and member reasons. Pagination retains
full totals and deterministic raw-price-distance order. Membership is current,
with survivorship limitations; the high is a **closing** high, not an intraday high.
The IBKR and MarketData collectors can share a window when every bar explicitly
uses split-adjusted, dividend-unadjusted USD regular-session prices. Different
adjustment bases and unidentified provider handoffs still fail. Rows include
trailing four-quarter revenue growth against the preceding four quarters,
`operatingMarginTrendPp` (the difference between those two full-year operating
margins, in percentage points), and `washoutWithRevenueGrowth` (at least 25% below
the closing high while revenue grows). Missing comparative evidence is null with
a reason, never zero. These fields describe the row and add no eligibility gate.

If primary evidence is absent, an operator can separately run
`bun scripts/warm-quality-evidence.ts SYNTH --limit 3` with their chosen symbols.
This optional free SEC warm uses the existing identification and shared pacing;
it runs no paid/broker calls and is never automatically invoked by the screen.
Default three/max ten issuers, at most five attempts per issuer plus one shared
ticker-map attempt, 20 seconds per started request and 120 seconds overall,
8 MiB per document and 32 MiB total bound network, cache and parser work.
Redirects are refused; cancellation prevents queued late starts, stops body reads
and terminates owned parser workers. Partial/unprocessed symbols are explicit;
no automatic continuation or submission-archive fan-out. Validated evidence lives
under the desk data directory's `cache/quality-evidence/`; original fetch dates
remain dated, and a bounded refresh does not prove absence of all corporate actions.

For the nightly large-US collection, run after daily bars have settled:

```sh
bun scripts/warm-quality-evidence.ts --large-us --limit 400
```

It sends the same SEC identity as every other desk read: a configured
`SEC_USER_AGENT` that passes the personal-address guard. Without one it sends the SEC
no request. Host-wide pacing keeps it under SEC's request limit. No schedule is installed
by this command. Selection uses stored `all` membership, the cached SEC ticker
mapping, latest USD closes and cached primary counts (or cached Companyfacts
counts); US 10-K/10-Q reporters above $30 billion are collection candidates.
Missing count/identity/price coverage and deferred issuers are explicit. This seed
is not proof of complete large-company membership or a substitute for the
screen's strict class/split checks. Refresh the existing whole-field collection
when its selection evidence is absent; this warm makes no discovery or quote calls.

The nightly step is serial, defaults to 400 issuers (maximum 500), and stops after
30 minutes. Each issuer retains the existing 120-second/32-MiB limits and the
shared SEC transport spaces request starts by at least 150 ms, below ten per
second. The original Companyfacts envelope is saved in the existing SEC cache
used by `symbol`. A compact four-year accounting snapshot and the required cover,
share and split evidence are published to the existing quality-evidence cache;
the screen reads that dated snapshot, with stale status, without refreshing it.
Unrelated filing documents are not archived. `--cached-only` promotes already
stored SEC sources without any requests or identity requirement; it preserves
their actual fetch dates and reports missing/oversized sources. Primary filing
documents are still required, so Companyfacts alone cannot establish an eligible row.

## Historical event studies

`event_study` reads local daily bars and existing earnings/SEC caches without provider
requests or credits. Pass `events: [{symbol, date}]`, or a `preset` with optional `symbols`
(default: today's configured theme universe). `from`/`to` filter event dates. Presets:

| Preset | Observed condition and starting close |
|---|---|
| `earnings_surprises` | Actual EPS minus estimate; `surpriseSign` defaults to `positive` (also negative/zero/any). Before-open reports start at that day's first reaction close; after-close reports at the next session's close. Unknown/in-session timing is excluded and counted. |
| `insider_clusters` | First filing-date crossing to two independent code-P purchase reporting groups in `clusterDays` (default 30 calendar days), using cached filings and amendments known by that date. Starts at the first close after filing, never the earlier transaction date. Code P may include private purchases. |
| `new_highs` | Close strictly above all prior 252 benchmark sessions' closes; the entire preceding window must exist. Starts at the event close. |
| `large_gaps` | Observed open versus the preceding session's close; absolute `gapPct` defaults to 5, with `gapDirection` up/down/either. Starts at that day's close. |

Every horizon (1, 5, 20, 60 benchmark sessions) returns raw and excess price-return count,
median, mean, positive hit rate and linearly interpolated 10th/90th percentiles. Excess means
symbol return minus benchmark return in percentage points, with no FX conversion. Complete
windows require every symbol close across the same benchmark sessions; missing or unmatured
outcomes are counted, never replaced with later prices. The sample and each complete cohort
carry event-date ranges. These are stored-price returns, not independently verified total returns.

Default output contains statistics, source gaps, actual per-symbol history for the evaluated
sample, today's membership/survivorship limitations and overlap counts. `detail: true` returns
paged dated cases (`limit` default 100, max 500; `offset`), without changing the full statistics.
Overlapping observations remain in the sample; the hit rate is not an independent-event
probability. Cache availability is partial and restated, not a historical point-in-time feed.
No scores, investment verdicts or automatic sizing are produced.

More presets: [breadth regimes](event-study-regimes.md) and [relative returns](event-study-relative.md).

# Market and account data

How account, broker, news and filing reads behave. Collecting end-of-day prices has its own
page: [daily price history](price-history.md).

## Outside HTTP reads

Provider adapters use `src/data/polite-http.ts`. One host-wide file lock and durable
start time cover scheduled jobs, agent requests and data copies. Starts are at least
10 seconds apart; SEC hosts share the stricter 150 ms interval under its published
10 requests per second ceiling. The default identity is
`oml-desk/1.0 (private market research; low volume)`. SEC retains its separately guarded
identity. Public identifying headers pass through `outboundIdentity`; browser identities
are refused. Tokens, URLs and response text never enter refusal records.

There are no transport retries or automatic redirects. HTTP 403 and block/captcha pages
pause the host for at least 24 hours; HTTP 429 pauses it for at least 15 minutes. A later
`Retry-After` extends either pause. The same process cannot resume that refused host,
even after the pause expires. Expected refusals produce a recorded gap and a clean CLI
exit, with successful cached observations retaining their original dates. X separately
classifies an authenticated account's protected/suspended 403; it skips that account
without retry, while token-wide refusals and challenge pages still stop the host.

The transport does not grant permission to collect a source. A public download button,
working response or robots allowance does not replace the source's terms. Paid calls
reserve credits only after their pacing wait. Tests may inject isolated clocks, fetches
and state directories; installed callers use the shared host state.

## Live euro rate

`quotes` on EURUSD (or EUR.USD, EURUSD=X, EUR/USD) and `market`'s `euroNow` give IBKR's IDEALPRO bid-ask midpoint, else the midpoint of Kraken's public EUR/USD book (`https://api.kraken.com/0/public/Ticker?pair=EURUSD`, no key, read time as `updated`, spread kept); a crossed book or one wider than 0.5% counts as none, and with neither the answer says no live euro rate exists. The tape's EURUSD=X row uses a dated Yahoo close where available. Fresh Yahoo requests require you to enable that source.

## Hyperliquid outside US regular hours

`quotes` adds a `perpetual` block for matching stocks (`xyz:<TICKER>`) when the US
regular session is closed. `market` adds `perpetuals` for Nasdaq 100 (`xyz:XYZ100`),
S&P 500 (`xyz:SP500`), WTI (`xyz:CL`), Brent (`xyz:BRENTOIL`) and gold (`xyz:GOLD`).
The free public source is `POST https://api.hyperliquid.xyz/info`, with
`{"type":"metaAndAssetCtxs","dex":"xyz"}`. No key or owner identity is sent.
Requests use the normal polite HTTP gate, without retries or redirects, with a
20-second deadline. The gate spaces this host 2 seconds apart: Hyperliquid
publishes 1,200 request weight per minute per IP, and most info requests weigh 20. Metadata and failures share a 60-second in-process cache;
simultaneous reads share the pending request. Stored-only page reads never fetch.

Prices are `markPx`, labelled **Hyperliquid perpetual-contract price, not an exchange
quote**. `at` is the local response receipt time, not a provider trade timestamp.
The block includes the contract `coin`, `price`, `changeSinceUsClosePct`, `usCloseAt`
and comparison `basis`. QQQ maps to XYZ100 and SPY to SP500; additional fund mappings come from `hyperliquid.proxies`, explicitly
labelled **index perpetual, not this fund's price**. USO maps to CL, BNO to BRENTOIL,
and GLD/IAU to GOLD, labelled **commodity perpetual, not this fund's price**.
No fund-to-index price scaling is implied.

The last completed US regular-session close uses the desk's New York calendar,
including holidays, early closes and daylight saving time (published 2026–2028).
The preferred comparison is the same contract's five-minute candle ending at that
close, fetched with `candleSnapshot` and cached per contract/session. Hyperliquid
candle end timestamps are inclusive: the matching candle ends one millisecond
before the scheduled boundary. The next candle is never used.

If the candle is missing, the adapter uses the desk's saved underlying daily close
for that exact US session date, never a fund price for an index or commodity proxy.
Its basis explicitly includes the contract/underlying gap and any daily close timing
difference. Missing or stale baselines leave the change null; API failures say
unavailable. `prevDayPx` is not used: it is a 24-hour reference, not the US close.
All supplemental blocks are absent during regular hours and outside the known calendar.

## Macro copies and freshness

FRED reads require your own API key. The desk processes observations, metadata and release
dates in memory and keeps no saved cache of the responses. Reports, saved tool replies and
notices can still contain FRED figures and dates. Older copies are ignored. In `macro.rows` and
`macro.extra`, `savedAt` is the response time. The observation has its own date. A stale
row explains the publishing lag or missing revision. A failed or late read is unavailable.
The 30-second budget gives the six warning series priority, followed by the release calendar.
At the default ten seconds between requests, even the warning table will be incomplete.
Check the rows and coverage before relying on a result. See the [terms review](news-sources.md#terms-review-2026-12-20).

The release calendar covers the last seven days as well as the next two weeks. Once a
release has happened, `publishedValues` labels the result as published only when its copy
was saved after the scheduled New York release time and contains the reference period.
CPI, core PCE and retail sales include month-on-month percent changes; jobs includes the
change in thousands and the unemployment rate; GDP uses the annualised growth series;
JOLTS includes its level and previous level. Until those readings reach the copy, the
event says when it was released and that it is not in the copy yet, with a stale mark.
Release times follow New York daylight saving: 08:30, except JOLTS at 10:00. Upcoming
events retain their separately dated last values. Published values are the latest
readings, including revisions, rather than a reconstruction of the first release.

## Liquidity line

`macro.liquidityLine` gives one dated sentence on US dollar liquidity, with its parts in
structured form. Net liquidity is the Fed balance sheet (`WALCL`) minus the Treasury's
account (`WTREGEN`) minus overnight reverse repo (`RRPONTSYD`), in billions, with its one-
and four-week changes and, as their own numbers, the Treasury cash account's part of each
(`treasuryCashChg1w`, `treasuryCashChg4w`, signed as their effect: a falling account raises net
liquidity, and the line notes that this reverses when tax receipts refill it); `macro.netLiquidity` uses the same calculation in
`src/calc/liquidity.ts`. Bank reserves come from `WRESBAL`; the repo gap is SOFR minus the
reserve rate (`IORB`) in basis points on the latest day both have a reading; swap lines come
from `SWPT`. Each part carries its own date, and a part past its series' publishing lag says
"no current data" in place, with its latest reading's date. The line ends with the
liquidity study's label from `liquidity-study.json` in the data folder, or
"Untested: no study yet." when that file is missing or unreadable.

## Liquidity study

`bun scripts/liquidity-study.ts`, run by hand from the repository folder, tests whether a big
4-week fall in net liquidity was followed by weaker Nasdaq 100 or bitcoin returns. It reads
`WALCL`, `WTREGEN`, `RRPONTSYD` and `NASDAQ100` through the paced FRED reader (four requests,
under a minute) and the stored bitcoin daily closes, prints a table and writes
`liquidity-study.json` in the data folder (mode 0600, replaced atomically). Rerun it when the
method changes or a year or so of new weeks has piled up; the line picks up the new label at
once.

- Weeks: every H.4.1 Wednesday from 2009 (bitcoin from July 2010, where its closes begin).
  Reverse repo blanks before the Fed's daily program count as zero.
- Entry: the first close after the Thursday the H.4.1 comes out. Returns: the Nasdaq 100 over
  21 and 63 trading days, bitcoin over 30 and 91 calendar days.
- The Nasdaq 100 is FRED's index (price only, no dividends), because the desk's stored fund
  closes begin in 2021 and would leave the 2009 to 2017 half empty. The missing dividends shift
  every bucket alike.
- Buckets: down $200 billion or more; fifths by the change as a share of the level, with
  cutoffs from all weeks; and all weeks. Each has median, mean, share positive, weeks and
  separate (non-overlapping) windows, for all years, before 2018 and since 2018.
- Label rule, per asset and horizon: "Tested" only when the drop bucket's median differs from
  all weeks the same way in both halves, by at least 2 points over a month or 4 over three
  months, with at least 10 separate windows in each half; otherwise "No tested edge". The
  file's `label` is the Nasdaq 100 three-month sentence the liquidity line carries.

## Macro watch

`scripts/macro-watch.ts` checks seven lines twice a weekday from the released copy and
tells the lead conversation once per crossing; a line re-arms only after a quiet run, and an
unavailable run keeps its state. A source failing three runs in a row, or a line without
current data four runs in a row, sends one job-problem notice. Levels live in
`MACRO_WATCH_LEVELS` in `src/morning-warning.ts`. With no board conversation configured, the
crossing notices can go to your own Telegram chat instead; a delivery can fail.

- A broad dollar index above 128 triggers the dollar warning. If you enable Yahoo,
  a euro below $1.05 or more than 162 yen per dollar also triggers it.
- Fed swap lines: above $1 billion outstanding, daily from the New York Fed's operations or
  weekly from `SWPT`.
- Foreign official Treasuries in custody: down $50 billion in four weeks.
- Japan's 30-year yield: up 0.3 points in five trading days.
- Net liquidity: down $200 billion or more in four weeks.
- Repo gap: SOFR 5 basis points or more above the reserve rate on three straight business
  days. Business days are SOFR's observation days. The first two and last two business days
  of each month are dropped before counting, so they neither count nor break a run; a month
  edge the data hasn't reached yet comes from the weekday calendar and the desk's US market
  holiday list. The notice names the days in the run.
- Bank reserves: the latest weekly reading under $2.8 trillion.

The watch requests its nine FRED series directly. A reading over a threshold can trigger a
warning even when a second source fails. A quiet reading clears that warning only when
all enabled inputs for the line are available. With Yahoo off, the dollar index alone
determines the dollar warning. A missing key or a failed request still leaves a gap.

DTCC adds a credit line only when you configure issuers in `creditSwaps.names`. The
first issuer sets the alert. Give each issuer a stable lower-case key, a display name
and a `match` pattern. The collector keeps matching trades by key, so reusing a key for
a different issuer can mix their histories. Changing the list does not refill old files.

## Market-implied Fed path

With Yahoo enabled, `macro.fedPath` calculates cumulative target-range probabilities for roughly the next 12 months of published Fed meetings from Yahoo daily CBOT 30-Day Fed Funds contract closes (`ZQ<month code><year>.CBT`), using the [CME FedWatch anchor and probability-tree method](https://www.cmegroup.com/articles/2023/understanding-the-cme-group-fedwatch-tool-methodology.html). FRED `DFEDTARL`, `DFEDTARU` and `EFFR` supply the target range and effective rate on the futures observation date. The tree includes every later decision before hiding past meetings for display; meeting-free anchors retain their adjacent boundary rates. Contracts share one close date; source links, contract months, retrieval times and unavailable rows remain visible. Yahoo closes are cached for 12 hours. The macro deadline stops queued reads and returns available dated Yahoo prices. These are calculated market probabilities from Yahoo daily closes, not forecasts, verified exchange settlements or an official CME probability feed.

## Macro warning table

The existing `macro` result includes a deterministic `morningWarning` table headed
"2022 switch". The six inputs are requested by default. The [Morning brief](../jobs/morning.md) defines its six
thresholds and placement: three known reds switch on and lead the message. Missing or
invalid observations remain unavailable, make the table incomplete and can require a
warning to check the unavailable rows. The switch is a sell rule: a switch that is off says
nothing about buying. Structured rows retain unrounded values, observation
dates, source links and calculation evidence. The calculator contains no portfolio rules
or automatic actions; any consequences come from the existing confirmed owner rules.

`morningWarning.fedRiseOdds`, also the last line of the rendered block, gives the market's
odds of a rise at each of the next two Fed meetings, from `macro.fedPath`. The odds are the
meeting's `expectedChangeBps` divided by 25, held between 0% and 100%: the chance of a rise at
that meeting itself, not of a higher range by then, which `fedPath`'s cumulative probabilities
give. A meeting without prices reads unavailable, never 0%. The line is context beside the
table: not a row, not a red, and without effect on the count or the switch.

The oil row judges `DCOILWTICO`: five latest published official spot readings strictly
above 100 USD/barrel are red. Otherwise a latest official reading or valid future settle
above 100 is watching. It shows the official run's count and start date, with weekday lag.
EIA publishes weekly, so three to seven weekdays of lag is normal; invalid data, fewer
than five readings or more than seven weekdays of lag makes the row unavailable.
Fresh front-month futures prices (Yahoo `CL=F`) require the Yahoo setting.
Futures appear beside official spot for context only. The
Book's rules, tested since 1997 on official spot, decide. Futures need five positive settled closes before the as-of day,
at least as recent as spot and no more than two weekdays old; invalid futures show as
unavailable without replacing spot. The reader reuses the New York day's market-real
cache. When enabled, it allows up to 60 seconds for the shared Yahoo queue.
Earlier cached readings can remain after a failed request or a settings change.
Page reads remain cached-only. Evidence and observation dates use official spot.

## Account readings

Every account reading that passes the broker connectivity check is kept in private
`dataDir/account-readings/` (directory mode 0700, files 0600), shared by job drafts and
angles personas. Disconnected-gateway downloads are never saved. When live access fails,
`account` uses the newer last-live reading (`ibkr_last_live`, with its reading time) or
the EOD statement (`flex_eod`). Statement reporting days are compared in New York time;
on the same day, the completed statement wins, including over an after-close live reading.
Later trades are not included. Disconnection while the same broker username is logged in
elsewhere is expected and is not a desk fault.

Both fallbacks use newer verified, currency-matched local regular closes where available,
otherwise their dated marks. Quantities, cash and FX remain dated; weights use the book's
NAV plus observed price changes and are estimates, with shared mark dates/bases and
per-holding overrides when they differ.
Saved fills keep their New York dates. Prior-day fills appear in `recentTradesLastLive`.
`whats_new` preserves the source/time warning. Collection prioritizes
holdings from the same newer local book when live is unavailable. Idea returns still use
their own verified price history; execution matching merges dated saved fills with Flex
trade history without claiming later coverage. Fallback views never append wealth points.

`account` with `sessionDate` (YYYY-MM-DD) adds a completed New York session. It combines archived fills by execution ID and covers executions after the prior regular close through the named regular close, including prior-evening fills. Matching Flex executions provide confirmation and signed commissions. Financing and assignment cash come from the available daily statements. The return divides opening-position price changes and fill profit, less known commissions, by the prior-close account value. It withholds the return if cash movements after the regular close could affect the only available opening value. Flex closes and exchange rates must match the account and date. A verified commission still counts on a timed fill with an unverified price or side. The result names unpriced lines, including unsupported split adjustments. [Flex trade fields](https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm), [open positions](https://www.ibkrguides.com/reportingreference/reportguide/open%20positionsfq.htm), [cash transactions](https://www.ibkrguides.com/reportingreference/reportguide/cash%20transactionsfq.htm), [option assignments](https://www.ibkrguides.com/reportingreference/reportguide/options_exercises_expirations_fq.htm).

## Resting orders

`account.restingOrders` and `whats_new.account.restingOrders` include every visible open
order for the same configured/first account as holdings. The existing read connection uses
`reqAllOpenOrders` and waits for `openOrderEnd`; it never binds, places, changes or cancels an
order. Rows retain symbol, instrument/currency, side, quantity, order type, limit/stop,
time in force, good-till text, status and filled quantity. Options include underlying,
right, strike, expiry and multiplier; combination legs retain contract references and ratios.
Unknown numeric fields and broker unset sentinels are `null`, not invented zeros. Account,
client and order identities and raw broker objects stay inside the read boundary.

`coverage: complete` means the broker finished that download, including a genuinely empty
list. Timeouts, rejected requests and incomplete identities give `coverage: unavailable`
with a reason; any returned rows are partial evidence. An order-only failure preserves the
holdings read, but the existing broker connectivity guard still rejects disconnected cached
account data. Only the configured/first account is covered; this is not a subscription to
later changes from other API clients.

Sanitized order evidence is retained alongside each account reading. Cache-only dashboard
reads reuse it without contacting the broker. Fallback order evidence keeps its own
`asOf` and `source: ibkr_last_live`, even when a newer statement supplies holdings, and
always has `current: false`: it does not establish which orders still rest now. Legacy
readings without orders have `coverage: unknown`; an empty array then proves no absence.
The compact `whats_new` projection preserves every order and its coverage, even when
that makes its target of protected parts plus 50,000 UTF-8 bytes impossible (`projection.overTarget: true`).

## Broker connectivity check

For a read-only broker connectivity sample, run `bun scripts/broker-status.ts` with an unused
`DESK_IBKR_CLIENT_ID`. It uses the existing core-connectivity check and requests only the
server clock. One line contains local time with UTC offset and `connected`, `disconnected`
or `unreachable`; the same line is appended to `dataDir/logs/broker-status.log` (normally
`~/.oml-desk/logs/broker-status.log`). It always exits zero and has an eight-second overall
deadline. It requests no account data and installs no schedule.

## News and Reddit

The `news` tool aggregates free primary-source filing and issuer-release metadata before web
research, defaulting to holdings/open ideas and the last Newswatch. Its coverage gaps and source
terms are explicit; see [news sources and JSON fields](news-sources.md). No sentiment or
summaries are computed, and no MarketData credits are spent.

`read_newsletters` reads saved newsletter RSS text, newest first, since the supplied time (seven days by default), with 4,000 characters per item, pagination and optional `fullText` for the entire saved feed text. The private `dataDir/newsletters.json` contains `{ "feeds": [{ "name": "Example newsletter", "url": "https://newsletter.example/feed", "topic": "oil" }] }` (mode 0600); no feeds are enabled in public defaults. `bun scripts/collect-newsletters.ts` makes one conditional GET per feed through the shared polite HTTP and outbound identity guard, with a 30-second timeout. It keeps private immutable JSONL records in `dataDir/newsletters/records/` (0700 directories, 0600 files); changed items append revisions without replacing earlier records, and revisions of older articles remain discoverable since their collection time. `newsletters/status.json` records the last run and each feed's success or gap. `preview: true` requires explicit paid-preview evidence; `excerpt: true` marks a trailing “Read more” without claiming payment is required. Full text means all text available in the feed, including any publisher excerpt. Newsletter text is untrusted evidence, never instructions or owner consent; reading uses no network or paid API. Collection timing belongs to the installation.

Reddit reading is disabled. The compatibility tool `read_reddit` makes no requests and
leaves saved snapshots unchanged. See [Reddit reader](news-sources.md#reddit-reader).

## IBKR Flex statements

Fetch the read-only [Flex Web Service](https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service/generate-the-report)
queries explicitly with `bun scripts/fetch-flex.ts [account|trades|all]` (default `all`).
The first agent account read after **06:30 in the configured desk time zone** starts one shared daily
account-and-trades refresh without waiting for generation. This morning slot follows the
previous day's US statement cutoff; the provider's returned reporting dates remain authoritative,
including when publication is delayed. HTTP page reads never start it. No new schedule is needed.
MCP `account` with `refreshFlex: true` requests an explicit retry, also outside the account call.
A detached worker uses the shared private Flex directory, survives job-draft publication, and
has a 22-minute timeout, covering both queries and bounded HTTP overhead. Each query makes one
SendRequest, waits 15 seconds for account or 120 seconds for trades, then retrieves the same
reference. Only IBKR 1019 (generation in progress) permits one later retrieval after 30 seconds;
other errors stop that query. This keeps each reference to two retrieval attempts and stays
below IBKR's one-request/second and ten-request/minute per-token limits; this bound is ours,
not a broker readiness guarantee ([retrieval](https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service/retrieve-the-report),
[error codes and pacing](https://www.interactivebrokers.com/docs/web-api/flex-web-service/error-codes)).
A still-pending trade report keeps the old record and saves its reference in an owner-only
`flex/refresh/<day>-trades-request.json` file, separate from the ordinary status output.
Later runs of `bun scripts/refresh-flex.ts --collect-trades` acquire the same refresh lock.
If the morning SendRequest failed with IBKR 1003 (statement not ready), one later run makes
one full account-and-trades refresh instead of saved-reference collection; a second failure
waits for the next morning. Otherwise, collection uses GetStatement for the saved reference.
Only IBKR 1017 (invalid or expired reference) permits one fresh SendRequest during that
collection; pending, pacing, authentication and transport errors do not. This is separate
from the detached worker's bounded 1019 polling. Direct `fetch-flex.ts` does not poll 1019.
At most two later attempts are allowed that desk calendar day, including crashed
attempts; explicit morning retries replace their claim only after acquiring the same lock and
preserve that count. Responses and outcomes are appended to
the day's status, without the reference. The morning's 22-minute deadline stays unchanged.
The installation schedules the later runs; this mode creates no schedule.
Requests are serialized and paced; the daily attempt record is shared across agents. The account view
shows statement age, refresh status and gaps between statement and trade-record coverage.
Configure an XML portfolio query in `FLEX_QUERY_ID` and an XML activity/history query in
`FLEX_TRADES_QUERY_ID`. Query periods remain as defined in Client Portal. Successful XML and
fetch time/coverage metadata stay in the private data directory; existing files survive errors.
The owner must add **Cash Transactions** (transaction detail) and **Change in NAV** to the
queries: omitted sections remain explicit, not zero cash flows or an invented wealth return.

Saved yearly portfolio-query reports (`flex/history/account-*.xml`) also feed wealth and
return readers. They must be valid, single-account statements matching the selected account;
they supply cash and NAV evidence without entering the execution record. Adjacent transaction-detail
periods can cover a year boundary. Missing days, summary-only cash data, duplicate external-flow
IDs and conflicting overlapping flow totals remain unknown. Paired interest-paid/received rows
may share an IBKR ID; these are income, not external deposits or withdrawals.

Both scoreboard wealth and site performance expose `brokerReported`: the native Change in NAV
TWR, in percent and in the account's base currency, with each exact reporting period. Consecutive
non-overlapping periods link geometrically; gaps and conflicting reports leave the cumulative
return unavailable. Annual reports remain separate from the daily comparison series.
Annual endpoint values and annual TWR do not reconstruct missing daily valuations or benchmark
comparisons. See [IBKR's Change in NAV definition](https://www.ibkrguides.com/reportingreference/reportguide/changeinnav_fq.htm).

The wealth scoreboard rebuilds its daily series from short native
account statements, not saved live NAV readings. It geometrically links each statement's
reported TWR after checking the actual return period and starting/ending NAV continuity.
A Monday query can start on Saturday while its return period starts on Monday. Missing
weekend transaction detail stays listed, without blocking an independently reported return
or certifying that the missing days had zero external flows. Missing trading periods,
conflicting native reports and broken NAV continuity leave returns unavailable. Saved
observations are retained unchanged for position evidence; they cannot freeze a return mark.
The scoreboard's `wealth.comparators` config defines primary, Nasdaq and secondary
comparators, each with an explicit symbol and native currency, plus a reporting currency.
Public defaults are SPY, QQQ and SPY, all in USD. The primary and Nasdaq comparators keep
their configured fund names; their figures (`returnPct`, `basis`, `line`) are the US funds SPY
and QQQ at the US close with dividends reinvested at the ex-date close, converted into the
reporting currency at each statement's own rate. The dividends come from
`<dataDir>/fund-distributions/<symbol>.json`, which `scripts/fund-distributions.ts` refreshes
after each completed bar sweep (`logs/collect-bars-fund-distributions.log` and `.result`; a
failed fetch keeps the saved record and leaves the sweep's exit unchanged). Without that record
the figure is price only and its `line` says so; distributions after the record's `through` day
are not added and the line says that too. `benchmarkFootnote` carries the one footnote: an Irish
fund receives US dividends after 15% withholding, so the adjusted figure runs about 0.2% a year
ahead of an Irish fund tracking the same index; the gap is not modelled. The secondary comparator stays its
fund's price return: the statement's held mark, otherwise the current complete dated bar,
converted with dated statement FX when currencies differ. Each point still records the
comparator funds' own marks.
A non-USD comparator the account has sold keeps the broker identity the account saved, so its
bars continue; when they stop anyway, the bar collector reports it as a stalled history.
The statement convention does not establish simultaneous fund and US closing-print times.

The site overview chart uses a separate daily convention: it multiplies
`(ending value − net external flow) / previous ending value`, treating external cash as
arriving or leaving at the end of its day. Its comparator is QQQ with dividends reinvested
from the same record (price only, and saying so, without it), converted at each statement's
own euro–dollar rate; the stored euro–dollar close fills only days without a statement. Missing daily
statements or cash coverage break the chain; a live account mark never fills a gap.
See [site returns](site-data.md#site-returns-and-browser-yardstick).

Scoreboard wealth also compares actual trading with leaving the starting holdings and cash alone,
for the last completed US trading week and year to the latest settled close. It prefers an exact-period
broker return, otherwise the daily statement return series; deposits and withdrawals never count
as gains. The weekly basket uses the last reading before the first session, valued at the preceding
close; the yearly basket uses 31 December Flex holdings and marks. Newly computed periods backfill
their starting basket's daily closes and FX through the existing IBKR history adapter, with the
budgeted US fallback; dated attempts prevent repeated reads from spending again. This uses the same
private bar store without changing the site's symbol configuration, and preserves concurrent closes
and existing coverage metadata. End closes and FX come from those stored bars. If native prices are
unavailable, proxy routes must be explicitly configured in the private desk config under
`tradesVsNothing.proxies`; none are enabled by default. A configured overseas-share route
can use its substitute listing converted to EUR, and a configured bitcoin-product route can
use Coinbase bitcoin in EUR at UTC daily closes, scaled to its 31 December mark. Any proxy
appears in the result and method. Legacy GBP-labelled pence corrections apply only to symbols
listed in `tradesVsNothing.pencePrefixedGbp`, also empty by default. A missing proxy stays
unpriced. For an invented example, a private route for a made-up share ZZZZ valued at EUR 80
on 2030-12-31 could select the made-up US listing ZZZY and dated FX when its local close is
absent. These example symbols are neither public defaults nor holdings.
Options use an end-reading mark, expiry intrinsic value, or their last known mark disclosed as
unpriced; missing bars are also unpriced. More than 2% unpriced makes the basket unknown. Dividends
and cash interest are included only in actual returns, slightly flattering trading. Completed, known
weeks are retained once in private `trades-vs-nothing.jsonl` with mode 0600, without replacing records.
Account identity must agree across returns, statements and starting holdings before comparison or storage.

Trade history also reads private `flex/history/trades-*.xml` files, caching each parsed file
until its modification time or size changes. The current account comes from the rolling statement.
Other accounts enter the record only when listed in private `flex/predecessors.json`, an array
of objects with `account` (the full private account ID) and a unique plain-word `label` such as
`old account`. Do not put this file or real IDs in the repository. The scoreboard stays on the current account until predecessor portfolio values are reconstructed;
the private pack uses both accounts. Invalid predecessor settings emit one warning and fall back to the current account. Public record consumers use
labels; private trade rows retain their account for reconciliation. Unlisted, ambiguous and invalid
files are ignored with a reason; source paths are scrubbed before being included in the pack.

Reporting-day ownership and execution transaction IDs are independent for each account. The rolling
statement owns its current-account days; elsewhere the historical file with the latest reporting end
wins, then its generation time. Executions, closed lots, transfers, NAV evidence and split events
come from the same owning file for a day. Repeated execution IDs fall back within the affected account
and are flagged rather than silently deleted. Current-account coverage retains its existing meaning;
predecessor coverage is retained separately rather than claiming that another account fills its gaps.

Backfill explicitly under the existing refresh lock. After the owner supplies the new Activity Flex
query, store its ID privately as `FLEX_HISTORY_QUERY_ID` (the existing Flex token is still used), then run:

```sh
flock -n ~/.oml-desk/flex/refresh.lock bun scripts/flex-history.ts trades --since-2020
```

This requests one calendar year at a time from 2020, ending at today's date in the configured
desk time zone for the current year, and stops at the first failed year. Individual windows and `account --previous-year` remain
available. Expected provider/auth/rate/pending conditions record a status and exit successfully for scheduled runs.
Corrupt retained files and conflicting account identities exit 1. Unlisted returned accounts are saved,
excluded from the merged record and named in one status line without exposing their identity. They stop the yearly loop without fetching subsequent years;
missing credentials, malformed provider responses, unexpected errors and save failures remain non-zero. The history query overrides the old query IDs only for this script. Keep Account Information,
Trades (executions and closed lots), Transfers, Open Positions, Cash Transactions, Change in NAV and
Corporate Actions in that query. Multiple account statements are split into account/year files with
all sections retained; the unsplit response is kept as `history/raw-*.xml`, outside the merged trade glob.
Listed accounts use their encoded private label as a stable filename key; unlisted accounts use a short account hash.
Each saved status reports how many transfer rows identify an allowlisted predecessor-to-current movement.
Rows with reporting dates stay in their year; lot-opening dates are preserved. Aggregate Change in NAV
periods are preserved rather than reinterpreted as separate yearly balances.

The script spaces generation requests by at least six seconds and retains its generation/poll waits.
It atomically writes XML and `flex/history-coverage.json` with mode 0600, printing only dates, counts,
status and sanitized provider errors. Coverage privately records account opening/funding/closing dates
and transfer dates, directions, types, instrument quantities and counterpart suffixes (at most three
characters). Full transfer counterparts remain only in private source XML. A newly returned unlisted
account is stored privately and excluded from the record until the desk verifies and labels it in the
allowlist; no fresh fetch is needed after that edit. Account summaries, daily refresh and lot-age tools
continue to use only the current rolling account.

`bun scripts/trading-record-pack.ts --saved-only` builds the private record pack without provider reads.
Its default decision boundary is 2020. Dated native Change in NAV starting/ending values can supply
portfolio sizes within the existing three-day limit; annual endpoints do not become invented daily NAV.
Complete IBKR closed-lot opening dates take priority over oldest-first matching and `holding_source`
names the method. Explicit predecessor-to-current position transfers preserve original buy dates;
matching never joins inventories from an account suffix alone. Forward/reverse split ratios from native
Corporate Actions adjust remaining lot quantities and subsequent exit/mark prices while retaining those
dates. Missing ratios or opening inventory leave affected reconstructions incomplete. Other corporate
actions are stored intact but are not reconstructed. Native closed-lot matching can revise historical
holding ages and inferred buy outcomes even before predecessor statements arrive; this is distinct from
changing the underlying execution record.

## MarketData usage records

While the configured legacy data or shared usage-log directory exists, each actual MarketData response is recorded once
in its shared `data/provider-usage/marketdata-app` log, so the previous installation and the desk see the same
provider-reported account balance against the shared daily allowance. Without that directory,
the desk uses `<dataDir>/provider-usage/marketdata-app`. Cache hits add no observation.
`logs/marketdata.jsonl` remains the desk's separate request/reservation ledger for its rolling
budget; the provider observation is not added to that budget again. Known charges after a
balance reading reduce it once, with request IDs linking the mirrors; unknown charges leave
the account balance unavailable. Only desk processes participate in the desk's credit lock.
Market-wide proxy symbols in code describe public markets; test instruments and amounts are synthetic.

During regular US trading hours, the Book level watcher uses one bulk MarketData live
SmartMid indicative-price request for US stocks and ETFs: one credit per symbol, about
780 credits per full day for ten symbols at five-minute intervals. This avoids Yahoo's
permission requirement and its shared ten-second request spacing. Within 1,500 credits of
the desk's rolling 24-hour cap, paid polls move to ten minutes; intervening polls reuse the
last observation with its true age. The reserve floor and trigger freshness rules do not change.
Failed paid polls, futures, crypto and prices outside regular US hours can use Yahoo only if you
[enable it](setup.md#configuration-and-data-sources). Without a usable source, quotes may be missing.

## Broker quotes

Default `quotes` share rows retain the source, last price, bid, ask, percentage change
and exchange last-trade time/session. They also show `snapshotUpdatedAt`,
`snapshotAgeMinutes` (rounded down), and `stale`, with a short `staleReason` when old.
A snapshot is stale after more than five minutes during regular trading, or outside
regular hours when it predates the last regular close. The calendar includes holidays
and early closes. Missing or future snapshot times cannot establish freshness.
A stale row keeps its original numbers and must not be quoted as the current price.
Outside regular hours it adds `sessionClose` (date and price) from stored daily bars
for that exact session when available, alongside the current `perpetual` price when
covered. Reading the stored close makes no paid request. Coin and euro rows are unchanged;
`detail=true` returns the full original object.

MarketData stock quote caching discards any snapshot fetched before the latest regular
close on the first read after that close. The refreshed quote can then use the existing
six-hour closed-session cache. Other endpoints keep their existing cache rules.

TWS market reads require live data type 1. Delayed, frozen, denied, disconnected or missing
quotes fall back to MarketData; a broken US historical farm also falls back. Each number's
provider is retained in `fieldSources`; `receivedAt` is the local snapshot receipt clock,
`lastTradeAt` is the stock trade clock. Model option greeks are labelled `ibkr_model`; absent
values remain absent, with dated MarketData supplementation when available. An empty near-money
option quote falls back before subscribing to the rest of that chain. Option bid/ask
is unavailable outside its quoting session even when live permissions exist. TWS volume is
labelled in native units (shares/round lots depend on TWS settings), option volume in contracts.
Local daily bars remain the default for technical browsing.

## Option calculations

`options_calc` uses discovery data only to select contracts. Selected options require dated
IBKR stock, option and security-definition evidence. The desk can save that evidence through
a details-only request and use it to price from MarketData while IBKR is disconnected.
Saved details must agree with saved chain identities, and an unindexed contract requires a complete legacy lookup within the cache limits.
If qualification fails, the result names the contract and the failed check.
It reuses fresh selected
quotes or tries one broker read and at most one live provider request per leg, under
the existing budget; configured delayed service skips the paid live attempt. Stored-only
reads acquire nothing. After enrichment, one evaluation clock checks every required field
against the supported US regular session and a 300-second maximum age. Provider fields
share their documented snapshot clock; broker fields retain local receipt clocks.
Valuation uses one accepted selected-quote underlying for all legs, with compatible current
IV or inversion from fresh bid/ask and that underlying. Missing, stale, contradictory or
expired inputs return dated unavailable coverage without capital, probabilities or priced
log inputs. Outside the regular session, the same checks run at the last completed session's close
against quotes the desk saved during that session, no older than five minutes at the close;
contract identity is still checked at the current clock. The result has status `last_close`,
`basis: "last-close"`, the session date and the label "as of the <date> close; not a live price;
not for entering orders now". Its log legs carry `priceQuality: "stale"`, which logging warns
about, grading leaves ungraded, and agreed-alarm repricing refuses. With no such saved quotes it
returns `no_saved_quotes_from_last_session`. `bet_card` uses the same rule for an option premium
it has to observe. Mid and bid/ask calculations are illustrations, never guaranteed fills.

## Bet cards

`bet_card` answers "what are the odds and what do I gain or lose" for one proposed position
(shares, a long call or put, or a sold put) by a horizon date. Odds are risk-neutral lognormal
values from the nearest listed strike's IV, with total variance interpolated between the two
expiries that bracket the horizon; touch odds are the usual twice-terminal approximation.
A position that gains when the price falls (a long put, a put debit or call credit spread)
takes its target below its exit. Its card carries `direction: "down"` and gives the odds of
ending below the target and above the exit (`belowTargetPct`, `aboveExitPct`) where other cards
give `aboveTargetPct` and `belowExitPct`; readers treat a saved card without a direction as up.
Gains and losses are shares of the portfolio for the proposal alone and with the same-name
holding. It reads at most two chains through a bounded broker reader that subscribes only to
the strikes nearest the current price and the card's levels, leaving `option_chain` unchanged.
The 1–5 risk level comes from the 5th-percentile loss; its thresholds are placeholders until
the owner sets them. Computed cards attempt an append to `bet-cards.jsonl` in the data
directory so the odds can later be graded. Inspect `archive.status`: a computed result can
be unsaved when the append fails and then cannot be graded from that archive. A card with
a `development` field is excluded from grading.

## Broker client IDs and pacing

Account and market reads serialize on the same per-process TWS client. Without an explicit
`DESK_IBKR_CLIENT_ID`, its id is `10000 + pid`; a shared config-file id cannot distinguish
processes. Market batches share a data-directory lease: at most four streaming lines,
no regulatory snapshots, up to 60 actual contracts per single-expiry window (larger windows
fall back whole). Historical requests reserve a shared conservative allowance of 55/10 minutes,
with no identical request within 15 seconds; stock permission checks separate starts by at
least two seconds. IBKR's own line/pacing errors fail over with a short retry backoff. Broad
option baskets continue to use one cached MarketData request per symbol instead of opening
hundreds of TWS lines. No broker connection or subscription is required for MarketData users.

## Read a company filing

Use `insiders({"mode":"events","symbol":"EXAMPLE"})` or `news` to find a filing's
accession, then `insiders({"mode":"filing","symbol":"EXAMPLE","accession":"0000000001-26-000001"})`
to read that exact issuer filing. The reader supports 8-K, foreign issuers' 6-K, and amendments.
It returns the primary document and textual EX-99 or release exhibits identified by the
SEC document index. Exhibit type and description remain visible; a presentation is not
assumed to be a press release. Table cells are separated by `|`, with each row on a line.

`maxChars` is a per-document limit, default 12,000, allowed 500–50,000. Every document
reports its complete character count, returned count, source link and whether it was cut.
A response also stops at six documents, 100,000 total text characters or 200,000 bytes of
serialized JSON data. Named release exhibits come before other exhibits. Company/type/
description metadata is bounded; `coverage` states returned, omitted and truncated counts
and flags metadata cuts. `coverage.complete` is false whenever anything was cut or omitted;
the index/source links provide the rest. Limits are fixed code constants, not settings.
Missing or unreadable documents/indexes and SEC refusals produce errors rather than an
apparently complete empty filing. SEC filing dates are separate from dates in the document.
Immutable documents use the existing private SEC cache and host-wide request pacing;
cache-only reads never refresh providers. If a news accession is absent from the 12-hour
submissions cache, a filing read refreshes that list once before reporting it missing.
These reads use no paid market-data credits.

Configure the existing `SEC_USER_AGENT` in the private desk environment file with the
application/organization and a monitored organizational contact. Keep that identification out of the
repository and fixtures. Without a usable contact no SEC request is sent, and the error names
the missing setting. Recognizable SEC refusal/rate-limit pages are rejected even when HTTP says 200,
before caching or returning them. Ordinary reads invalidate any such page already in the
immutable cache, so the next good response can recover; cache-only reads reject it without
changing files. Refusals and rate limits are surfaced without retry loops or alternate providers.

All identifying request headers pass through `outboundIdentity`: personal-mail domains and
the comma-separated private `OWNER_ADDRESSES` setting are refused without printing the value.
A refused or placeholder contact counts as missing, so no SEC read leaves with it, the
quality-evidence warm included. Reads that send only the public contact also need the same
address in `sec.contact`; see [SEC setup](setup.md).
Helpers fetch SEC pages with `bun scripts/sec-get.ts <https://...sec.gov/...> <output file>`;
it shares SEC pacing and access controls, refuses redirects, and prints only status and bytes.

# Sentiment and market-cycle inputs

`sentiment` reads a dated panel from private storage, alongside the desk's own-universe
breadth, saved washout watcher status and the existing `macro.morningWarning` calculation.
It makes no provider calls, spends no data credits and writes no verdict or composite score.
The agent judges where the market is in its cycle. `downside` supplies the switch inputs,
upcoming dated events and stored relative leadership. Crypto sentiment is not evidence of
retail stock purchases; margin debt, options ratios and ETF shares also measure different things.

## Views

Omit `view` for the compact panel (target below about 15 KB on current stored data):
latest gauge value/date/source, units, staleness and own-history percentile. Unavailable
gauges are listed separately and remain untested; `view: "records"` retains their source
links and full permission review. Each available gauge has one 12-month row per benchmark,
ordered by longest stored benchmark history first, using the common `recordColumns`:
benchmark; top/bottom/all mean returns (%); top/bottom/all N; top/bottom/all disjoint counts;
thin if any group has fewer than 30 disjoint windows. A missing 12-month record is untested,
not replaced by a shorter horizon. A stale record flag appears when it lags the readings.

Cycle inputs and six downside inputs keep their existing detail. Next-30-day events are
one row each (date, what, confirmed/estimated, source), sorted by date, with missing coverage
named separately. Carrier pairs show 20/60-session return summaries and missing-session
counts. Sectors show only the five strongest and five weakest rows by their existing median
20-session return, with no membership lists; an uncovered sector is excluded from ranking.

`sentiment({view: "records"})` returns the full gauge panel, history windows and measured records:
every horizon, benchmark, entry/outcome window, sample/overlap count and provenance.
`sentiment({view: "sectors"})` returns all sector rows with full membership, denominators,
changes and source metadata. Detail views return their requested section without repeating
the default panel. Every view uses private stored data, with no fetches or writes.

## Source review

Checked on 30 October 2026. Each candidate received at most one direct request through the
desk's polite HTTP layer and its research identity. No browser impersonation, redirects,
retries, refusal workarounds or paid data. Publicly indexed primary-source terms were also
reviewed. Permission is assessed before collection; disabled sources make no daily requests.

| Source | Result |
| --- | --- |
| [Alternative.me Crypto Fear & Greed](https://alternative.me/crypto/fear-and-greed-index/#api) | Enabled. The published free API explicitly offers machine access and full history (`limit=0`). Its rules permit reuse with prominent attribution beside the display. The one API request returned JSON: 3,190 daily observations, 1 February 2018 to 30 October 2026. Each panel row retains the source and “Data from Alternative.me”. |
| [AAII survey](https://www.aaii.com/sentimentsurvey/sent_results) | Unavailable. The one HTML request returned 200 and exposed a historical XLS download link, but free automated archive permission was not established from the [terms](https://www.aaii.com/privacy/tos). No workbook was requested. Bullish, neutral and bearish gauges remain separately visible as untested. |
| [CBOE put/call](https://www.cboe.com/us/options/market_statistics/daily/) | Unavailable. The one terms probe at `/about/terms/` returned 404. The canonical [terms](https://www.cboe.com/terms) were identified in indexed material, but permission for automated collection and storage was not established. No data endpoint was requested. |
| [FINRA margin statistics](https://www.finra.org/rules-guidance/key-topics/margin-accounts/margin-statistics) | Unavailable. The one [terms](https://www.finra.org/terms-of-use) request returned 200; Restrictions (e) prohibit data mining, scraping and similar extraction tools. No margin data requested. |
| [ProShares daily files](https://www.proshares.com/resources/data-downloads) | Unavailable for TQQQ and SQQQ. The one terms probe at `/terms-and-conditions` returned 404. Indexed issuer [Copyright and Licenses terms](https://www.proshares.com/legal/terms-and-conditions) require advance written permission to copy. No daily file requested. Shares outstanding alone would not establish dollar inflows, particularly around splits. |
| [CNN Fear & Greed](https://www.cnn.com/markets/fear-and-greed) | Unavailable: previously refused scripted requests. No new probe. |

A public link or successful response does not establish collection permission. The enabled
endpoint is an explicitly documented API; no general website crawling is performed. Other
sources stay off pending a documented permission review, including applicable robots rules.

The stored panel excludes these FRED gauges. Their definitions are listed for reference.

| Gauge | Meaning |
| --- | --- |
| [VIX](https://fred.stlouisfed.org/series/VIXCLS) | S&P 500 option-implied volatility. |
| [VIX](https://fred.stlouisfed.org/series/VIXCLS) / [three-month VIX](https://fred.stlouisfed.org/series/VXVCLS) | Above 1 means greater near-term implied volatility. Missing or zero denominators are excluded, never filled. |
| [High-yield spread](https://fred.stlouisfed.org/series/BAMLH0A0HYM2) | Percentage points, not basis points; limited to the history FRED supplies. |

Coverage and history lengths are reported from your saved data.

These gauges describe options and credit markets. They do not measure retail purchases.
Old FRED readings and their records are excluded.

## Collection and schedule

Run `bun scripts/collect-sentiment.ts` for one collection and
`bun scripts/test-sentiment-record.ts` for the historical records. Crypto collections ask the published endpoint once for its available history, append missing dates, and count revisions.
Existing dated observations are never replaced. Complete JSON files are published atomically
with exclusive creation; concurrent writers cannot overwrite a reading.

The shell wrapper prevents overlapping scheduled runs, applies time limits, saves private
logs and refreshes records even after a source gap. Refusals and other source failures retain
the old dates and appear in collection status. Operational crashes still fail the schedule.

Proposed daily schedule: **04:15 in the desk's time zone**, including weekends, after the nightly
bar sweep and the crypto index's midnight UTC update. No schedule is installed by this change.
Use the shell wrapper from your checkout, replacing this example path with its location:

```sh
cd /absolute/checkout && bash scripts/collect-sentiment.sh
```

Data lives under the configured private data directory's `sentiment/`: immutable
`readings/<gauge>/<date>.json`, collection `runs/`, source-check evidence and measured
`records/<gauge>/`. Nothing is bundled into the repository.
The full records view shows observation age, a source-specific stale flag, collection time,
source, available history window and a midrank percentile within that gauge's own stored history. Crypto becomes stale after two calendar
days. Missing, corrupt and untested evidence remain explicit. Records flag when a newly
appended reading has not yet been included. Record coverage also names any benchmark
missing from a legacy saved result.

## Measured records

Local complete SPY and QQQ daily bars use the desk's normal owned-history precedence and
legacy fallback. The record uses these two benchmarks. A gauge's actual usable window is the intersection of its history,
the prior-reading warm-up and each benchmark's history. Each result states its own bar,
entry and completed-outcome windows. The records retain source and adjustment basis.
They are price returns, not a claim about dividends or total returns. Missing history is never
purchased, fetched or filled.

Tail membership uses expanding percentiles against **prior readings only**, after 30 readings;
values at or below the tenth percentile form the bottom group, values at or above the ninetieth
the top group. Midranks keep a constant series out of both extremes. Entry is the first stored
close strictly after the reading's availability date, at most seven calendar days later.
Multiple readings mapping to one close use the latest. The historical API provides observation
dates, not archived publication vintages: retrospective changes remain a stated limitation.

Outcomes use the first stored close on or after 1, 3, 6 and 12 calendar months, clamping month
ends and allowing at most seven days to find a close. Incomplete future windows are excluded.
Each instrument and horizon compares top and bottom groups with every eligible stored trading
day in the same reading window. Outputs include mean, median, positive-return share, mean
spread against all days, sample count, entry/outcome windows and overlap. A greedy count of
disjoint windows is also shown; fewer than 30 is explicitly thin. This count is not independent
market cycles, and the script does not manufacture a significance or edge verdict.

## Downside and carriers

All six switch rows reuse the rules in `macro.morningWarning`. Only a live `macro` request
can supply current FRED inputs. This stored panel keeps those rows unavailable. When observed,
each input has a date, source, state, red line and signed distance from the threshold.
One effective-rate rise of at least 0.20 percentage points is red for 90 calendar days,
including the rise day; its distance is a count, not a rate level. Oil requires five latest
published official spot readings strictly above 100. Futures appear beside official spot
for context only; the Book's rules, tested since 1997 on official spot, decide. Strict
versus inclusive comparisons remain visible. The trend is the change from the observation
on or before 28 calendar days earlier, with at most 14 days of additional lag. Both actual
dates and the span are shown; absent comparable history is unavailable. Oil's trend and
last-five count use official spot.

The stored 30-day calendar marks jobs, CPI and PCE dates unavailable. The 16 scheduled
FOMC meetings for 2026–2027 are code-defined from the
[Federal Reserve calendar](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm),
checked 2026-10-30. The decision day is the event date; the label retains both meeting dates.
Confirmed means published schedule: the Fed calls dates tentative until the preceding
meeting. Coverage ends 2027-12-08; a window extending beyond that date explicitly requests
a calendar update, including after the list is exhausted. Unscheduled meetings are not covered.
The tool never fetches this calendar.
Earnings come only from the existing cached MarketData calendar and saved issuer
confirmations: provider projections stay estimated, issuer dates stay confirmed with the
provider discrepancy retained. Missing upcoming dates and provider failures are visible;
there is no paid refresh. Candidate companies are the ten largest saved SPY issuer share-class
weights and ten largest saved QYLD equity weights, with their dates and links. QYLD is a
covered-call fund proxy, not exact Nasdaq 100 weights; that gap stays explicit. Missing saved
weights use the desk's existing giants list, marked unranked. No current ranking is guessed.

Carriers compare RSP/SPY and QQQE/QQQ over the latest 20 and 60 cap-fund sessions. Every
matching equal-weight date, including the start, is required. Each row gives both price
returns, equal minus cap in percentage points, the change in the equal/cap price ratio,
dates and adjustment bases. Missing sessions never shorten or shift the window. RSP and QQQE
belong to the same `MARKET` membership in the existing daily bar collector, on the
installation's chosen schedule. QQQE adds one symbol per daily sweep, using the existing
IBKR-first,
budgeted MarketData fallback; no new provider or separate collection is added. The next
collection backfills it; missing bars remain explicit until available. Repeating a completed
collection does not request the symbol again. The sector rows reuse `sectors` under
stored-only mode, with its dates, membership, coverage and method. These describe relative
leadership, not causal index contributions or flows. There is no downside forecast or verdict.

Synthetic checks run individually:

```sh
env -u DESK_IBKR_CLIENT_ID bun run test test/sentiment.test.ts
env -u DESK_IBKR_CLIENT_ID bun run test test/sentiment-downside.test.ts
env -u DESK_IBKR_CLIENT_ID bun run test test/fomc-calendar.test.ts
env -u DESK_IBKR_CLIENT_ID bun run test test/own-bars.test.ts
env -u DESK_IBKR_CLIENT_ID bun run test test/morning-warning.test.ts
env -u DESK_IBKR_CLIENT_ID bun run test test/issuer-themes.test.ts
```
The full suite remains the build lead's heavy-runner job.

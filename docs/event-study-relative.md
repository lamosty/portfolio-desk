# Relative-return event study

`event_study({preset:"relative_regime",rspMaxRelativePct:-4,spyHighWithinPct:3})`
uses local SPY, RSP, IWM and TLT history only. The default condition is RSP's
20-session price return minus SPY's return at or below −4 percentage points,
with SPY's close within 3% below its rolling 252-session reported daily high.
Dated evidence includes both RSP and IWM relative returns. This is an ETF proxy,
not a reconstruction of historical themed-universe breadth.

The trailing relative calculation needs all 21 observed SPY-session closes for
SPY/RSP/IWM, all 252 SPY highs, and all four ETF event-day closes. Conditions
use unrounded inputs and only information available at the event close. `from`
and `to` filter event dates, not forward outcomes. The benchmark is explicitly
SPY regardless of the desk's configurable benchmark. No dividends are added.

`sample` contains event-day and consecutive-episode counts and dates.
`unconditionalSample` contains every date meeting the same trailing-data and
base-close eligibility, over the same requested date range, without either
condition. Each `instruments[]` row has `symbol`, `horizons[]`, and
`unconditional.horizons[]`. Horizons are 5/20/60 sessions. Each contains
`fullForwardWindows`, `incompleteForwardWindows`, raw/relative count, median,
mean, positive hit rate, interpolated p10/p90, and overlap counts. Missing
interior closes invalidate the window; they never compress elapsed sessions.

Each horizon also contains `independentClusters`: first in-range entry of each
consecutive episode, thinned chronologically so retained forward intervals do
not overlap. Unconditional entries are similarly thinned without episode
selection. Entry selection precedes checking forward availability; incomplete
selected entries stay in the denominator. This removes overlapping windows,
not all statistical dependence. All-day results retain every event. Filtered
samples retain each episode's original `clusterStart`. `detail:true` pages dated
cases (default 100, maximum 500); summaries always use the full sample.

`coverage` states the actual eligible period and latest dated evidence;
`limits.historyBySymbol` states actual per-ETF dates and session counts. The
fixed surviving ETFs, unavailable historical membership, price adjustment
basis and dividends remain explicit limitations. Results give no verdict.

## Collector backfill

The existing collector accepts `--from YYYY-MM-DD` on a fresh owned store.
Each run saves at most three calendar years per symbol, then subsequent runs
resume from its latest owned close with an overlap. Omitting `--from` preserves
the default one-year initial window. Explicitly requesting a start earlier
than an already-owned series requires a fresh store, preventing a misleading
claim that missing older history was retrieved.

IBKR remains first: serial, bounded one-year requests using existing pacing and
timeouts. If unavailable, MarketData retrieves at most 1,095 calendar days
(fewer than 1,000 trading sessions), costing one credit per symbol window.
Provider access/plan restrictions are surfaced as unavailable; no synthesized
history fills them. Every stored bar retains source, fetch time and adjustment
provenance. Existing overlap checks still require a full revision when the
price basis changes. Dry-run reports only the next bounded/resumable batch.

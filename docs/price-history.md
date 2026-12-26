# Daily price history

How the desk collects, stores and repairs end-of-day prices, and how to import data
from an earlier installation.

## Collecting prices

Collect prices with a plain data job, independent of agent jobs and any previous installation:

```sh
scripts/collect-bars.sh --dry-run
scripts/collect-bars.sh --symbols SPY,QQQ --limit 20
```

Collect after the US session has settled; configure timing in your installation.
Use the same private data configuration and a distinct
`DESK_IBKR_CLIENT_ID`. No orders are sent. The script uses the job runner's per-job `flock`
convention and a six-hour cap; schedule it directly so its final
summary reaches the board. Detailed output stays in the private collection log. It does not
need an agent subscription. All pending symbols are selected by default. New histories start
with one year; imported histories retain their original range. Rerunning skips completed
symbols and repairs remaining gaps. `--limit`
bounds all symbols in a run and can select a larger initial batch, `--symbols` selects a batch, and `--through YYYY-MM-DD` selects an
already settled date. Normal collection includes every stored history symbol, configured themes/proxies,
held stock names and option underlyings, open-idea symbols, and the benchmark. Dry-run uses dated local holdings and makes no
broker or provider requests; live collection also checks current broker holdings.

## Scheduled collection

Use Coplora **quiet-shell** jobs with an explicit timezone; these examples do not install or
disable jobs. Schedule collection after the US session has settled; configure timing
in your installation, accounting for any broker gateway maintenance window. Replace
`/path/to/checkout` in both commands:

```sh
umask 077; DESK_DATA_DIR="$HOME/.oml-desk" DESK_ENV_FILE="$HOME/.oml-desk/.env" DESK_IBKR_CLIENT_ID=96 /path/to/checkout/scripts/collect-bars.sh
```

Schedule prior-session Flex account and trades before morning research; configure timing
in your installation:

```sh
umask 077; DESK_DATA_DIR="$HOME/.oml-desk" DESK_ENV_FILE="$HOME/.oml-desk/.env" "$HOME/.bun/bin/bun" /path/to/checkout/scripts/fetch-flex.ts all > "$HOME/.oml-desk/logs/fetch-flex.log" 2>&1
```

Use an unused broker client ID for the bar job. All stored symbols remain in daily maintenance,
including imported wide names outside current themes and symbols of open calls. Priority is
the configured benchmark and all market/wealth comparators, holdings, then open ideas
(pending or live, including option underlyings) and the latest weekly plan's metadata symbols.
Foreign closes are not treated as permanently final on their first publication. Each sweep
re-reads the last three observed sessions and an older anchor through the existing broker
route, bypassing a warm fallback cache. Revisions may replace that recent window when the
older anchor agrees and the adjustment basis is unchanged. A changed anchor or adjustment
basis still requires the existing full-history correction checks. Every replacement of
retained closes keeps the original canonical file in the history-replacements directory.
Older observations and raw responses remain available. This does not invent a foreign
holiday calendar or relax the publication boundary, source validation or spending cap.

IBKR reads are serial. Any run that establishes a broker connection keeps a fixed
**150-credit cap per sweep**, also respecting the desk allowance and provider reserve.
Only an explicit TCP connection refusal at the configured broker host and port, together
with a live provider balance, permits whole-universe refill up to **2,000 credits across all sweeps in that provider day**
(identified by its reset header). Only these expanded collection charges are recorded
separately from analysts' rolling 24-hour spending; the provider balance must retain the
reserve floor plus their full rolling allowance. Missing or expired balance headers prevent
expanded refill. In-flight and interrupted requests count toward the ceiling. All collection
spending, including ordinary fallback and legacy daily-candle debits, counts toward that
provider-day ceiling; repeat runs cannot restart it. A lost balance in a known window stops
expanded requests; only a genuinely unknown window permits one bootstrap request. Later
outage or restoration messages on an established connection never enable expanded spending.
Accepted TCP connections, API-handshake timeouts and all other startup outcomes keep the
ordinary cap. Before every paid request above 150, the collector makes another plain TCP
check (at most one second, socket closed immediately, no API traffic). Anything other than
explicit refusal permanently stops paid spending for that run; the remaining paid work is
deferred until the next run, without reconnecting the historical API mid-run. Status records
`paidFallback.mode` as `ordinary`, `expanded` or `expanded_stopped`; `expansionStopped`
records the reason, time, endpoint outcome and credits spent before stopping. The terminal
sentence states the stop reason and count. Free cached responses remain usable.
Hitting either bound leaves visible gaps without failing the job. Benchmark and held
contracts go first, then open ideas and weekly candidates, then symbols with the oldest complete history. Latest
explicit amendments define open calls; owner hold instructions and completed windows are excluded.
Cached responses cost nothing and remain usable after the cap.
Expected endpoints come from the clock and published NYSE closures (2026–2028), independently
of the last saved benchmark bar. Missing settled sessions stay visible in symbol, market,
scoreboard and collector coverage; weekends and scheduled holidays are excluded. Earlier
history uses observed session evidence. The observed close date remains separate from the
expected endpoint, and missing dates never become prices or NAV observations.
Dry-run reports open-idea counts and the priority group's fallback estimate, including known
whole-history basis revisions. Insufficient
allowance/provider coverage leaves dated gaps rather than invented fresh bars; reruns resume.
The wrapper keeps its full output in `dataDir/logs/collect-bars.log` and prints one final
plain sentence to the terminal with the update date, updated count, known-gap count and new
gaps by symbol. Do not redirect the command above: that sentence is the board tile result.
A completed sweep exits zero, including new coverage gaps and paid-cap deferrals. Its
saved status retains those findings for the desk. An overlapping collector also skips
successfully. Only inability to run or save the sweep, or its six-hour timeout, exits
nonzero. Nothing in a collection finding is sent to the owner's phone.
The status retains complete membership, actual newly missing names, new coverage gaps,
paid-cap deferrals, elapsed milliseconds and the sweep's own paid credits;
compare those run measurements before scheduling post-close research. Each unknown/incompatible
basis needs additional yearly replacement windows;
newly observed split/price revisions can add further requests. Agent calls share that allowance.

## Breadth coverage

The market, washout watch, daily page and breadth event studies require at least 95% of
the current themed universe to have every close in the 50-session window. Below that
threshold the percentage and washout verdict are unavailable, while literal counts,
minimum coverage and excluded symbols with missing dates remain visible. Shared-date
comparisons must meet the same threshold. This is a desk basket, not an exchange census.
A rejected observation never arms, resets or sends a washout alert; repairing the same
close permits a retry without replaying earlier accepted sends.

The washout watch reads breadth once the settled sweep has filled the bars, so on its own it
is blind at the close. `scripts/close-breadth.ts`, run just after 17:00 New York, fetches the
new session's daily bar from MarketData's bulk candles for every member whose history ends
one session earlier, at one credit per symbol (about 1,220 for the whole basket), and writes
it exactly as the sweep does, which later fetches it again as its overlap and checks it.
The private `breadth.closeCollect.maxCredits` caps a run; 0, the default, turns it off, and
a run that needs more than the cap or the remaining daily allowance refuses and names the
shortfall. Rows the provider dates to an earlier session are not written. The run saves its
reading, day and coverage in `breadth-close-reading.json` beside the watcher's status; the
site and sentiment read show it as the close reading, and the 07:00 poll stays the one place
that arms and sends. Every surface states the 50-day percentage only for the latest completed
session at full coverage, and otherwise says unknown with the session date and covered of members.

## How bars are stored

Each bar retains its source and original fetch time. The collector requests regular-session,
split-adjusted prices with dividends unadjusted, never a total-return series. Incomplete
current sessions and invalid OHLC are excluded. Incremental requests include the last stored
close as one overlap: a price correction or adjustment change triggers a full owned-history
refetch before replacing the file. Every rebase window bypasses the provider cache so an old
price basis cannot be spliced into fresh adjusted history. An incomplete rebase retains the
previous whole series. Year-sized requests, per-symbol atomic writes and the
existing credit reservation make runs bounded and resumable. A changed overlap can cost
additional requests. Missing volume is left absent, not zero.

IBKR requests are serial and at least one second apart, with the configured timeout. A 2105
historical-farm disconnect, lost connection, pacing error or timeout switches the remaining
batch to fallback. With Yahoo [enabled](setup.md#configuration-and-data-sources), recent US windows of at most 90 calendar days first try the same
Yahoo chart source used by the site and level watcher. It must identify the symbol,
USD currency and New York venue, return real regular-session OHLC and every expected
date, and pass the same overlap/basis checks. Raw quote prices are used, never adjusted
close total-return prices. The normal shared ten-second HTTP pacing and source cooldowns
apply. The six-hour wrapper bound allows a full paced fallback sweep to complete.
The daily endpoint can leave its latest close null overnight even while the same
source has complete minute data. For the most recent window, the collector first
uses regular-session minutes. Every minute is required for an aggregate. A dated
regular quote in the closing minute may instead supply the final day range and
close, with its observed opening minute and consistent observed ranges. Extended
hours are excluded. Gaps, missing openings, future clocks and inconsistent ranges
remain unavailable; aggregate minute volume stays unknown. Older daily rows are
used when the minute window is incomplete. A historical minute close that differs
from the stored closing auction is checked against the free daily reference before
considering a price-basis revision. All rows still pass the normal overlap
and price-basis checks, and existing settled bars are not rewritten.
The budgeted MarketData route can still run for long or new histories, and when the
public price source is unavailable. With Yahoo off, even a short gap left by IBKR can
consume paid credits if your key and allowance permit the request. Review
`selectedFallbackCredits` and the [refill rules](setup.md#configuration-and-data-sources)
before starting the collector.
When an older repair is blocked, a separately verified recent tail may still
advance; the older gap and its original coverage boundary stay visible.
MarketData daily candles cost one credit per up-to-one-year symbol window;
the existing allowance and provider reserve apply. Unavailable or lagging results retain
dated gaps, and paid deferrals remain visible. A completed sweep exits zero; only a failed
or timed-out sweep exits nonzero. Existing files remain available. Non-US holdings use broker
contract identity/currency when available; a US MarketData ticker is never guessed as their
fallback. A sold non-US stock or fund (a non-USD comparator included) keeps its identity from
the newest saved account reading that held it in the history's currency, otherwise from a single
statement `conId` for its trades; a watchlist batch never takes it. The status file's
`stalledHistories` lists this run's held, comparator and standing-plan symbols whose last
complete bar is more than 7 days before `through` (or that have none); the summary names them.
The health sweep shows each with a bar as a stopped `stalled-history:<symbol>` row, and each with
none as an empty `no-price-history:<symbol>` row that it reports once.
Dry-run reports the full workload, the selected batch, credits and a pacing time
lower bound; response latency adds time. Session counts use observed benchmark dates where
available, otherwise an explicitly labelled weekday upper bound.

Readers prefer the whole owned history for a symbol and use a valid legacy file only when
owned history is absent/unreadable. This avoids joining different price-adjustment bases.
Legacy-only names remain readable during migration. The initial one-year history can be
shorter than the previous history. Older observations are unavailable once the desk owns that symbol.

## Retiring a legacy installation

After merging the desk code, run this once with the existing private configuration still pointing
at the old source directory. It makes copies, never moves or deletes the old files:

```sh
DESK_DATA_DIR="$HOME/.oml-desk" bun scripts/import-legacy.ts
```

It writes `dataDir/.env` with mode 600, keeping only the nine credential/connection names listed
in [setup](setup.md#step-by-step). Process env and existing desk credentials take precedence. Output contains names
and lengths only. Owned bar files and Flex statements are never overwritten or spliced with
legacy history. Theme membership, raw provider option-chain history and usage observations are
also copied so breadth and stored IV history remain readable. Usage copies are archives, not synchronization.
Private configuration keeps its benchmark, budgets and owner preferences; file paths become
desk-owned. While the legacy `data/` or shared usage directory exists, `omlDir` stays on that source:
both producers must append to ONE shared observation stream, including its first observation.
A same-date owned/shared usage-file collision must be byte-identical; otherwise import refuses
before changing private files or the active source. Identical replay skips the copy and never
adds its charges again. Later legacy debits remain visible even when the owned archive is older.
An empty source without those directories selects `dataDir/legacy-empty`; `legacyDisabled`
describes that selection, not whether any producer process has been retired.

Import does not perform an operational cutover. Only after old producers and all in-flight data
requests are stopped can an operator reconcile the final shared ledger into the desk and point
all clients at an empty `omlDir`. Divergent snapshots require explicit reconciliation; do not
delete the newer observations or force an empty `OML_DIR` during coexistence. This coordination
and full-universe readiness remain unproved. Explicit env overrides still win. No secrets or
private market/account data enter Git.

Copied prices retain their original provenance and dates; import does not assert an adjustment
basis. The collector checks every owned row, including files already current. Unknown or
incompatible bases trigger a fresh price-only history refetch. A clipped response may merge
only when its overlaps agree with retained closes; omitted bars retain their original provenance.
A contradicting clipped revision or a response without an overlap leaves the old file readable.
Compatible owned histories remain incremental, and re-import never
overwrites them. The original legacy archive remains unchanged.

## Earlier collection timers

Legacy installations may have used separate core and wide-history timers. The desk maintains
imported and current wide coverage in one daily pass rather than intraday slices. Collect
after the US session has settled; configure timing in your installation. Fetch both Flex
statements before morning research using the bounded two-step Web Service request.
Account generation waits 15 seconds; the larger trades query waits 120 seconds, matching the
old timer's generation allowance. Each does one retrieval, without polling or retries.
Native Cash Transactions and Change in NAV must still be included in the Flex query for
cash-flow-aware results. Missing sections remain named explicitly.
Fresh trades, full-universe completion within the job cap, and future options-history observation
cadence remain unproved; preserving an archive does not maintain that cadence. No old producer
has been retired by this code or proof.

## Stage an earlier history prefix

`bun scripts/stage-history-prefix.ts --manifest /absolute/manifest.json --stage-root /absolute/private-stage`
is a manual, broker-only Phase A staging command for RSP and TLT, July 20, 2021 through
August 19, 2025. It makes at most ten historical attempts, with zero paid fallback,
one-second start spacing, a 30-second/configured/remaining-time step cap and one
eight-minute monotonic workflow deadline. Cancellation owns connection and pending waits;
blocking local I/O cannot be preempted by JavaScript timers.

The version-1 manifest supplies exactly those two items, each with an explicit
`retainedFile`, `expectedFirstDate` and dated original resolved broker `identity.details`,
plus confirmed split-only/dividends-unadjusted adjustment evidence. It also supplies
dated observed SPY regular-session dates; weekdays alone are not a holiday calendar.
The input shape is defined in [stage-history-prefix.ts](../src/data/stage-history-prefix.ts).
Missing identity, currency, basis, dates or twenty complete agreeing overlap sessions
quarantines the proposal; closes may differ by at most 0.05% of the retained close.
Raw evidence and separate proposals use private files. Accepted proposals retain every
original tail row and provenance. Artifacts keep the requested coverage boundary, including
clipped-response diagnostics. The command never modifies retained files, promotes data or installs a schedule.
Acquisition and later promotion require separate operator authorization.

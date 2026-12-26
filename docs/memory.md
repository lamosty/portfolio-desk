# Owner context and research memory

What the agent reads at the start of every session, the owner's confirmed weekly rules, how
background notes are revised, and the separate research archive.

## Calls, fills and the diary

Delivery records accept optional `ideaIds`; `scripts/telegram-send.ts` accepts
`--idea-ids '["existing-idea-id"]'` before its link-button pairs. Alarm delivery
bookkeeping retains its idea IDs automatically. Old messages are never linked by
their prose or manually backfilled. A retained alarm's structured symbol and
agreed level may resolve an unambiguous idea; everything else stays unscorable,
with `unlinked: n` in the diary summary. Morning calls come only from the published
note's linked ideas. Fills come only from scoped saved account and Flex evidence.

`scoreboard.diary` totals 5, 21 and 63 US-session outcomes versus cash, keeping sold
shares, the configured `wealth.comparators.nasdaq` symbol and currency, and
**QQQ, dollar stand-in** separately. The configured fund is used whether held today
or not. Missing fund windows are unavailable, never replaced by QQQ. Saved endpoint
FX converts comparisons into dollars. Calls start at the next session's close.
A fill uses its native execution price only when it lies inside the execution
day's adjusted low-to-high range; otherwise it uses the execution-day adjusted
close, labelled close-to-close. Missing ranges also use close-to-close. The
scoreboard records each observation's entry basis. This convention does not
reconcile splits or replace account performance. Unconditional share calls and share fills
are scorable; pending conditions, absent option marks, unsupported instruments or
missing evidence stay explicitly unscorable. These equal-unit sums and means are
call diagnostics, not portfolio returns; a call on two channels is two observations.

Owner purchases and sales get `ownerFill` from the mirror's existing directional
date-window match: `seen`, `not-seen`, or `unknown`. A seen match is a candidate,
never proof of causality. No match means not-seen only after the whole matching
window is covered. The scoreboard and wild list re-match this field from saved
evidence on every read, so later Flex arrivals resolve it, and their grading
excludes owner trades without a seen fill. Other views keep the price path, since
the field stored at logging is only that moment's snapshot.
Wild-ticket spend uses exact matching USD option premiums when available and the
logged reservation otherwise. A fresh scoped account snapshot (at most ten minutes
old) showing no holding suppresses that name's sell-line alarm and records a lead
finding. Missing or stale snapshots cannot suppress it.

## Owner context

`whats_new.now` comes first and contains the generated current page's `text` and
`generatedAt`, or an `unavailable` reason. It uses saved data only and regenerates
when missing or older than the newer of the latest saved account reading and the
end-of-day statement. Its own row and word limits keep it below 900 words within
the existing compact response ceiling.

Keep personal context in `owner.md` under the desk data directory (default `$HOME/.oml-desk/`):
currency, accounts, residency and dated tax assumptions, capital purpose, preferences and
behavioral history, in the owner's words. It is private and never committed. `whats_new`
returns it whole as `ownerContext` on every call, including background `peek` calls;
missing context returns `null`. Agents then research generically and ask for the owner's
context. `DESK_DATA_DIR` selects the existing data directory, including this file.

`whats_new` defaults to a compact handoff whose UTF-8 JSON target is the encoded size of
the protected `ownerContext`, `book.first` and `now` parts plus **50,000 bytes**. Peek and non-peek share the projection; only `peek:true`
prevents advancing the last-session timestamp. The owner context and the Book reader's
whole `first` result stay intact. The limit counts encoded UTF-8 bytes, including JSON escaping, rather than JavaScript characters. Inventories and retrieval counts lead the response so saved-result previews remain useful. Nothing is removed from storage.

For a local startup audit, run `bun scripts/measure-startup-reads.ts <transcript.jsonl>`.
It measures the first ten tool calls and model steps separately, including saved-result
payload sizes when available. Provider input includes repeated cached context and tool
definitions; it is not a unique-text token count. The report contains counts, not private bodies.

The default reserves these compact catch-up floors before budgeting supporting detail:

| List | Reserved rows | Fields |
| --- | --- | --- |
| Notes | Every note of the last 24 hours, never cut, then older ones up to 8 rows in all; above 100 in a day, the oldest background notes without a "needs-you" or "plan" tag are left out | Date, title, file and headline when present |
| Logged ideas | Every idea logged in the last 24 hours, never cut, then older ones up to 8 rows in all; above 100 in a day, the oldest background ideas are left out | Date, id, symbol, action and desk view |
| Open ideas | 10 newest, or all if fewer | Date, id, symbol, action and desk view |
| Holding earnings within ten days | All | Symbol, date, confirmed/estimated status and timing, including printed issuer timing |
| Owner trading | All bought and sold names | Symbol names |
| Book chapters | All | Title and path, or an unavailable reason |
| Price watches | All critical items | Identity, symbol, kind, trigger, time, delivery state and outstanding work |
| Record by kind (`recordByKind`) | All graded or open kind and horizon lines, never cut | How to use the record, saved record lines, or an unavailable reason |

Standing plans become short rows with identity, current score, weekly percentage,
this week's status and dated strict purchase/coverage facts. Band sale cash remains a
portfolio percentage; full rules, bands, history and numerical evidence are in detail.
Other watches and supporting activity lists give way before catch-up floors. Every
unresolved alarm/read is listed compactly first; multi-alarm reads retain all their
symbols and levels together. Critical watches include agreed, currently eligible and
close-below watches. Full packets, read completion lines and watch evidence are in detail.

Only if the compact response exceeds its protected parts plus 50,000 UTF-8 bytes may floors shrink. Omit oldest
items first, retaining recent unresolved alarms/reads and critical watches/incidents
ahead of ordinary activity, and earnings until last. The hard ceiling can ultimately
trim these priority rows too. `projection` gives total, returned and omitted counts,
including supporting lists under `projection.lists`, and the full-record retrieval pointer.
If the whole owner context and first page plus required response metadata already exceed
the ceiling, `projection.overTarget` is true; their text is never clipped to make it fit.
Account/earnings/delivery-health warnings remain explicit. Observations never prove
executions or that an installation is armed.

For every full record, call `whats_new` with `detail:true`, the returned `since`, and
`peek:true`. This evidence view has no outer response cap. It returns all matching idea
rows, full notes, complete chapter metadata, all watches, full standing plans, unresolved
delivery packets/history and read completion lines/original evidence. `read_notes` with
`query` equal to a returned note's `file` retrieves its full latest revision;
`source:background`, `since`, `until` and `limit:20` retrieve research pages newest first.
`symbol` retrieves earlier owner decisions. The dashboard opts into full detail.

Agents pass their engine/model in `log_idea.model` alongside the idea's origin. Notes optionally
store `model`, `job`, `persona` and `ideaIds` in frontmatter, returned by `read_notes` and
`whats_new`. Linked idea IDs must exist in the same data directory; old notes remain unattributed.

## Checks, contrarian calls and voice records

A desk buy or add is refused without saved check and review notes and a reviewer
verdict, on the call itself or the latest family evidence. Owner picks, plans
with a live owner agreement, holds, skipped ideas, wild tickets, option
buy-to-close exits and unchanged amendments are exempt; reviewer disagreement
is still recorded.

At most five of the desk's own "buy only when" calls are open at once (`openWaits` in
`src/open-ideas.ts`). A background run is refused a sixth; an interactive session
gets a warning that names the open ones. To make room, first log the weakest again with
`amends` and action `withdrawn`, then log the new call and name in its thesis which one
it replaces and why. A change to an open one and a newer call on the same company pass.
One closes when it is withdrawn or bought, when the desk makes a newer call on the
company, or a week after its date: the event, else the first day it may buy, else its
last day, else ten days after logging. Owner picks, agreed plans, plan steps, wild
tickets and index, bitcoin or standing-plan funds don't count. Nor does an answer to the
owner's own question, logged with `origin: owner` and `deskView: wait`.

A desk share sell or trim within 14 calendar days before company-confirmed or
provider-estimated results is refused without
`businessCase: { growth, guidance, resultsMustShow, sale, why }`, on the call or its
latest family evidence. Each text is one non-empty line of at most 500 characters;
`sale` is `dodges-results` or `judges-company`; owner sells, plans with a live
owner agreement, option actions and unchanged amendments are exempt, and an
unavailable calendar does not block logging.

`log_idea` accepts optional `contrarian: { note, stance, sizePct? }`. The saved
`.md` note must exist, include the call's symbol in its metadata, and differ from
the check and review notes. A single note can cover several calls; pass its
filename on each idea with that call's own stance and optional portfolio
percentage. `flip` means do the opposite (don't buy or don't sell); `keep` means
the call stands. Zero is a valid size. Add the evidence later with an amendment.
An omitted contrarian adds no warning and changes none of the existing check
states. Contrarian evidence is research, never owner consent or an order.

`scoreboard.summary.voices` shows the writer, reviewer and contrarian's right
count, graded N and hit rate, with a split by model. The writer backs the call;
an agreeing reviewer or a keeping contrarian backs it, while a disagreeing
reviewer or flipping contrarian opposes it. The writer's model comes from the
check note's stored metadata, falling back to the idea's model. The other two
models come only from their own notes; absent model metadata is `unknown`.
Missing voices add no observations. Each voice and model row also shows
`sameModelAsWriter`: the number of its graded ideas with a matching known writer
model label, compared without case or surrounding whitespace. Unknown labels
never prove a shared model. Agreement within one model is not independent.

Voice scores use the existing independent grading and amendment exclusions.
Shares count only after the recorded horizon has an observed close; the existing
horizon return takes precedence over later diagnostics. Calls with no horizon
wait for 20 observed sessions. Before then they are open. A stock win requires
its direction-adjusted excess over the configured benchmark to be above zero;
if that comparator return is absent, the existing absolute stock return is used
and counted under `outcomeBasis.absoluteStockReturnFallback`. Settled options
reuse their return on risk, with no invented benchmark subtraction. Zero is not
a win. Model-priced or unusable option results, unfilled calls and owner intents
stay outside graded N. Evidence amendments do not add independent outcomes.
The latest family check/review evidence is used as a unit, while the latest
contrarian field supplies that family's opposing voice. Archive summaries never
borrow note models from live memory; unavailable archived note evidence adds no
reviewer or contrarian observations.

## Idea buckets and the wild-ticket ledger

`log_idea.bucket` accepts `base` for longer-term ideas, `active` for active ideas,
`options` for ordinary option structures and `wild` for speculative bought option
tickets. A wild ticket must contain exactly one bought long call or long put,
with the positive premium, expiry and contract count from `options_calc.forLogIdea`.
Shares, spreads and short options are rejected. Standard contracts cover 100 shares.
`origin: "owner"` identifies the owner's pick; every other origin is a desk pick.

The public `desk.config.json` leaves wild bets off with all `wildBets` values set to
zero. Set `monthlyUsd`, `ownerUsd`, `deskUsd` and `maxTicketUsd` privately to enable
it and assign the two allowances. These are US dollar amounts, independent of
portfolio value. Exceeding either the ticket cap or the picker's monthly allowance
returns a warning and still records the idea. Logging is research, never a purchase
or order. Tickets share the weekly list's single check and review; no pair is
required for each ticket.

A ticket's maximum loss is its premium per share times contracts times the standard
100-share multiplier. A ticket counts in the month of the first US regular session
that can fill it, so one logged after the close or over a weekend belongs to the next
session's month; the budget view uses the same rule for "now". Conditional reference
legs spend nothing; the first priced activation spends once. Later research
amendments add no ticket or spend. Payouts do not replenish a month's budget.
Sizing and spend do not need an account reading or currency conversion.

`scoreboard.wild` compares owner and desk tickets: total tickets, graded count,
hit rate, total intrinsic payoff against total premium, payoff multiple, best
multiple and this month's dollar budget spent and left. Payoff totals cover graded
tickets only. A hit requires payoff strictly above premium. Grading reuses the
existing expiry payoff calculation and requires the underlying's stored close on
the expiry date; missing closes and unusable or model-priced premiums stay out of
graded results. Open tickets remain in ticket counts and monthly spend.
The ledger always compares both pickers across all wild tickets; `origin` and
`limit` filter the ordinary idea view, not the budget ledger.

## Report history and the weekly wild list

`wild_list` discovers reporting companies from the stored MarketData results
calendar, with saved issuer confirmations overriding provider estimates. It uses
the desk universe, routed Favorites and saved holdings. The default window is
next Monday through Friday. Missing calendars, calendars older than seven days,
their ages, and confirmed versus estimated dates stay visible. No calendar
refresh happens merely by calling the tool.

Before preparing a list, explicitly run `bun scripts/collect-wild-calendar.ts`.
It refreshes uncovered symbols and calendars older than seven days through the
existing MarketData reserve path, with a default cap of 1,500 credits per run.
`--credit-cap <N>` changes that run's cap; `--symbols SYN,SYNA` limits its scope.
It skips individual MarketData 400/404 failures, stopping after three consecutive
symbol failures. Any other failure stops provider work immediately. It retains
prior evidence and records every skipped symbol and reason privately under
`wild-lists/calendar-collections/`.

`bun scripts/collect-report-dates.ts` maintains private
`report-dates/<SYMBOL>.json` files. The collector maps tickers with SEC's
company-ticker index, reads submissions and necessary older pages, and retains
8-K Item 2.02 acceptance times. Mutable indexes refresh daily; historical pages
refresh when SEC's page descriptor changes. `--since YYYY-MM-DD` bounds history;
by default it covers the earliest stored bar, or six years when there are none.
`--reuse-sec <directory>` imports existing decoded or wrapped SEC downloads;
the existing desk SEC cache is always checked first. `--offline` makes no
requests. All downloads go through `scripts/sec-get.ts`. Missing pages remain
explicit; failed refreshes retain previously stored report dates. Foreign
issuers using other forms, funds and unmapped tickers can have no 8-K history.

The pure report calculation uses an independent stored benchmark session axis
and exact stock closes. Before 09:30 New York, it measures the preceding close
to that session's close; at or after 16:00, that session's close to the next.
Non-session releases use the previous and next session closes. Intraday
acceptance on a session date is ambiguous and excluded. Earliest acceptance per
issuer and New York date wins, including an ambiguous first filing. Acceptance
can lag the actual release. The as-of date is exclusive for both reports and
reaction closes; missing closes never turn into a longer reaction window.
Statistics include N, mean/median/75th-percentile absolute moves and signed
5/10/15/20/25% threshold counts and frequencies, with all graded reports as the
frequency denominator. Quantiles use linear interpolation.

For each shown candidate, the list requests one cached both-side option chain
through the shared reserve budget, with no broker calls. It selects the first
listed expiry strictly after results within ten US sessions, and the nearest
listed OTM call and put at each requested distance. Real moneyness is shown;
one contract may appear at several distances when strikes are sparse. Market
odds use the bet card's volatility selection and terminal probability. Prices
are indicative USD per share; a standard contract multiplies them by 100.

Directional median and 75th-percentile scenarios use past reactions in that
direction. The fixed history-value rule instead applies **every signed past
reaction** to the current chain spot, averages expiry intrinsic, and shows its
ratio to the ask as information only. At least eight reactions known before the
as-of date are required. Gross payoff multiples divide intrinsic by positive ask;
they are not profit multiples. ATM implied move uses a same-strike call-plus-put
bid/ask midpoint. Missing, crossed or old quotes withhold price comparisons.
The list never applies archived raw strikes to today's adjusted closes or
infers corporate-action conversion factors. Closing chain spot is checked against
the same stored session close; a difference above 2% withholds the candidate
rather than guessing at a split adjustment. One-day report moves remain a
scenario proxy, not measured report-to-expiry returns or a proven edge.

Each list carries the owner/desk paper record and configured monthly USD budget
left, its untested label, and the warning that most tickets expire worthless.
The default shows up to five candidates in a compact answer around 15 KB;
`coverage.nextOffset` continues the list, and `limit` bounds requests per page.
Credits spent, source timestamps and omissions remain visible. Saved pages live
privately under `wild-lists/`, including complete missing/stale symbol lists.
The history-value ratio is descriptive, with no price recommendation or
cheapness flag. The weekly list gets its single check and review;
the tool does not choose or transmit trades. No schedule is created by either
collector or the tool.

## Private unusual-flow grading

The flow log is a private measurement experiment. It has no MCP tool, no note or
owner-page output, no trade call and no alerts. The installation chooses its
after-US-close schedule; this repository does not create one.

`bash scripts/collect-flow.sh` runs the locked collector and sends its output
only to the private collection log. It selects companies reporting in the next
two US sessions from the stored calendar, plus routed Favorites and saved
holdings. Calendar gaps and ages are retained in each run. It never refreshes
the calendar or calls the broker. Each name gets one cached-mode, both-side
MarketData chain request for every standard expiry from session 0 through
session 10, through the existing shared credit reserve. The request explicitly
selects that session's end-of-day chain, retaining same-day expiries after close.
It saves the session-close snapshot time separately from the download time,
and rejects a locally cached response fetched before that close.
The default run cap is 400 credits; `--credit-cap <N>` changes it. Every skipped
name and reason is appended, including cap and provider failures. Provider
work skips individual MarketData 400/404 failures, stopping after three consecutive
symbol failures or immediately on any other request failure, without retries.
The wrapper allows 80 minutes for the existing provider pacer and does not run
grading itself.

Rule version 1 is fixed in `src/calc/flow.ts`: volume at least five times open
interest, at least 100 contracts, strike at least 15% out of the money from the
chain spot, expiry within 0–10 US sessions, and volume times bid/ask midpoint
times 100 at least USD 10,000. Zero open interest is valid and marked, without
division by zero. Missing or invalid fields are not zero. Crossed quotes,
inconsistent spot units and stale-session observations cannot produce flags.
Call and put identify the contract type; neither buyer/seller intent nor
whether trades hit the bid or ask is inferred.

Private `flow/YYYY-MM-DD.jsonl` files are append-only: run starts, every contract
flag and completed no-flag sweep, skipped names, and run-end counts. Sweeps are
appended as each name finishes, so a timeout does not erase paid observations;
reruns skip completed names for that date and rule. Each flag retains its
contract fields, midpoint, spot, chain time, calendar-day and session DTE, and
results-inside-expiry label. Zero-session contracts are retained separately.
Every no-flag name remains in the raw control log, with evaluable/incomplete
contract coverage. Empty or unusable chains and failed requests are skips,
never controls. A no-flag control means no observed qualifying contract; partial
chains remain a measurement limitation, reported in the record.

Results labels use the calendar evidence saved at the sweep, retaining confirmed
or estimated status. The interval is strictly after the chain snapshot through
expiry-session close. A report strictly between the boundary dates is inside;
before-open on expiry day is inside and after-close on expiry day is outside.
Unknown clocks at either boundary, or missing/stale upcoming calendar coverage,
stay unknown. A same-day contract is already expired at the after-close sweep,
so its future-results interval is empty. These are scheduled live labels, not
the archive test's retrospective SEC acceptance proxies.

`bun scripts/flow-record.ts` prints a private JSON comparison, with optional
`--as-of YYYY-MM-DD`. It reads saved sweeps and daily closes only, spending no
credits and making no broker or provider requests. It grades stock price returns
from the flag-day close to 1, 5, 20 and 60 sessions later, signed up for calls and
down for puts. The same windows and direction apply to unflagged controls and
SPY. Every close in each stock/SPY window must be complete; missing dates never
shift the horizon. Each window shows N, distinct names, distinct symbol-date
observations, hit rate, mean and median directional return, and matched SPY
statistics. A hit is strictly positive. Below 30 distinct symbol-date
observations is thin, not a significance test or proof of an edge.

Every raw contract flag is retained, but the overall stock unit is one symbol
times sweep date times direction. Results-inside/outside/unknown and same-day
versus later-expiry splits deduplicate independently. A name can appear in
several splits, so their counts must not be summed as independent observations.
Any flag removes that name's entire direction from that date's controls, across
all runs and results strata; its opposite direction can remain a control.

## Private positioning record

The positioning record keeps, every US session, each name's option positioning
and its evening and pre-market trading as history, read back as context with no
tested edge. It makes no model call and sends nothing to a phone. The installation schedules
its three passes; this repository does not create one.

`bash scripts/collect-positioning.sh --pass close|evening|preopen|backfill` runs the
locked collector, with optional `--credit-cap <N>` and `--symbols A,B` (which
replaces the set). Each run builds its set fresh and every pass walks it: the
US-dollar share holdings in the saved account book, their peers and the single-stock leveraged funds on either
(`config/leveraged-funds.json` plus private `positioning.funds` rows), in that
priority order. A holding's six peers are the best correlation of daily returns
over 120 stored sessions among its themes' members, or private
`positioning.peers`; Favorites and the themes' other members are not collected.
The set is saved as `positioning/set.json`, and the bar collector adds its names
to its candidates.

- **close**, after the regular close: one undated cached-mode chain per name,
  expiries to 70 days out. It is stored only when its newest quote is at or
  after that session's close (early closes included); otherwise the evening
  pass asks again. A name without options is recorded as empty.
- **evening**, after extended hours: 30-minute candles with extended hours for
  every name, then the chain for every name still without one. Then FINRA's
  twice-monthly short interest: of the newest 12 published settlement dates, up
  to three a run that some name still lacks, kept in `positioning/short/`, with
  a name absent from a cycle stored as not covered. FINRA costs no credits, so
  this step runs after a credit stop too.
- **preopen**: the same candles for every name, storing the pre-market bars so
  far.
- **backfill**, run by hand (`--pass backfill`, cap 2,000): one 88-day candle
  request per name, split into the sessions not yet stored (a request that
  adds no row leaves an empty marker, and the name is not asked again for 7
  days), then dated chains for the 60 sessions before the pass's own session,
  newest first: holdings first, then their peers and funds for the newest 20
  sessions, then for the older 40. Rows are marked `backfill` and `history`. A name whose chain
  comes back empty, or that failed, is not asked again in that run; rerunning
  resumes. The provider fills in deltas some time after a session, so a chain
  for a session less than 7 days back with no delta on any row is not stored,
  counts as not fresh and is asked again on a later run.

`symbol` reads the record back as `positioningRecord`: plain lines on option
volume, the priced move, puts against calls, the evening and pre-market
trading, short interest and, for holdings, their own funds and their peers,
each against the name's own stored history. Its label says it is context with
no tested edge. `detail` adds the tables behind the lines.

Private `positioning/options/<SYMBOL>.jsonl` keeps one row per session of
computed measures, not the raw chain: call and put volume and open interest in
total and per expiry; the move options price by the next two end-of-week
expiries and the first monthly after them; puts against calls at the same
distance on the end-of-week expiry nearest 30 days out, whose history is read
only among sessions measured within 7 days of the same distance; and the five
busiest contracts by estimated premium
(a day's total per contract, not single trades). `positioning/extended/` keeps
the bars before the open and after the close. Files are append-only and the
last row for a session wins. `positioning/runs.jsonl` and
`logs/positioning-status.json` keep counts, the stop reason and any warning
about the set's sources (such as no saved account book), no symbols;
the health sweep watches the status.

Before every request a run stops at its credit cap (close 1,100, evening
1,300, preopen 300, backfill 2,000 by default; a dated chain reserves 10
credits and a backfill candle request 2), when the desk's 24-hour use would pass 1,000
under the usage report's warning line, when the provider's credits left would
fall within 1,000 of the configured reserve. A 400 or 404 skips the name; it
counts toward a stop only for a name already stored for that kind of request,
and three such in a row stop the run, while a success or a stored name resets
the count. Any other request failure stops the run at once. Either failure
stop sets `failureStop` on the status, and the health sweep then shows the
record as stopped. Rerunning a pass skips every stored name. A day
costs about three credits per name: the close chain and the evening and
pre-market candles.

## Standing plans

Keep owner-confirmed weekly rules in private `standing-plans.json` under the data directory
(mode 0600); [the synthetic example](../config/standing-plans.example.json) uses invented money
and an invented symbol. Week start is 0 for Sunday through 6 for Saturday. Rows include their
lower bound and exclude their upper bound; the final bound extends beyond 100 to include it.
`whats_new.standingPlans` shows compact identity, current score, weekly percentage and
this week’s status and strict purchase coverage from saved evidence. `detail:true` returns
the full rule/table, goal progress, totals, measure definition, windows, four recent weeks
and numerical step evidence. Windows count complete bars, without filling date gaps;
the rank includes the current reading and requires 30 readings. Status uses net additions;
fully reversed purchases count as not bought even if their cash flows differ. Bought and sold
units are shown per instrument; totals retain gross purchases, gross sales and net. Execution-day broker FX is
used for statement trades; saved fill FX is a dated estimate. Holdings changes are net estimates
and cannot prove gross purchases or their absence. Incomplete coverage remains unknown.
The configured/first account is the coverage, and goal marks retain the saved reading date.
No plan file means an empty list; malformed files add a setup note. Nothing trades automatically,
and whether to make up a difference stays with the owner.

An optional unique `planId` keeps a rule's identity stable through renames. Existing rules
without it get an opaque identity derived from their name, confirmation/start dates, score
symbol and instruments. Ambiguous duplicate identities cannot select a plan. The base
portfolio percentage is calculated directly from the configured weekly base and a compatible
saved account reading/FX, including pause and review rows; its reading date stays visible.

`indicativeSteps` freezes the last observed complete close and offers model geometry alongside
bounded local observations from the unchanged forward scorer. These are estimates, not exact
global ranges, executable limits or automatic conditions. Every table row and native product
stays present; missing source, aligned units, common exposure or numerical evidence means
unavailable. `detail=true` includes the bounded probe trace. Strict `purchaseFacts` separately
report original-side buys/sales, undated observations, conversion and actual day coverage.
Unknown original sides and old execution reads without affirmative coverage cannot prove
buying or absence; a report date cannot certify the unfinished remainder of the current day.
Strict report evidence also requires its original generation clock with an explicit offset
or UTC; missing, unzoned, future or contradictory clocks remain unavailable.
The existing ledger, status and totals remain unchanged.

## Background note revisions

Background note revisions are scoped to one runner-owned job run, title and desk calendar day.
Live readers and published job listings show the latest revision; all earlier files stay on disk.
`read_notes` with an earlier saved filename (or `notes/` path) resolves the latest revision.
Identical saves within that run append metadata without rewriting the body. Different runs,
owner/interactive notes and notes without established run identity stay separate. Existing
structured run records establish older revisions only when their linked files and timestamps
agree; ambiguous records do not fold notes.

## Research archive

`read_notes` and `scoreboard` default to live memory. Pass `source: "archive"` to read a
separate private research archive; nothing is imported into the live idea log. Set `archiveDir`
in your private `desk.config.json`, for example `"archiveDir": "/path/to/private/archive"`.
Relative paths resolve from the desk data directory; `~/` expands to your home. The empty
public default uses `$HOME/.local/share/oml-desk-proof/archive`. No archive is bundled;
a missing index returns `missing: true`, not live results.

The archive is plain files plus `index.jsonl`: one JSON object per content-deduplicated item
with `kind`, `path` (absolute readable file or folder), `sha256`, `createdTime`,
`createdTimeBasis`, `sourceRunCopy`, `engine`, `model`, and `symbols`. Optional `kinds` preserves
multiple classifications; `sources` preserves copied-run aliases. Idea rows use `kind: "idea"`
and `loggedFields` containing the original idea fields, ID, timestamp, amendment links, model,
entry conditions and option legs. Optional `persona` can be recorded in `loggedFields` or the
index; absent personas are reported as `unknown`. Notes may carry `noteMetadata.title`.
Store the complete original evidence at `path`; keep it private and out of git. Symlinks must
resolve to durable files, rather than temporary copies. This reader does not build an archive.

After importing selected ideas, run `bun scripts/archive-parents.ts` while the original data
copies still exist. It follows each amendment's full parent chain in that same copy's
`ideas.jsonl`, even across a date cutoff or copied-live-baseline filter. It adds content-deduplicated
ancestor objects and run provenance without changing source logs or other index records.
Missing, ambiguous or cyclic source parents are reported and make the command exit nonzero.
Repeating it is idempotent. Restored ancestors carry `dependencyOnly: true`: they supply grading
context but are excluded from authored paper counts; no model is inferred from their descendants.

Example tool arguments:

```json
{"source":"archive","query":"revenue","symbol":"TESTCO","kind":"note","since":"2026-09-01","until":"2026-09-30","model":"Example model","limit":5}
```

`read_notes` searches index metadata and text files, newest first. Dates are inclusive ISO
timestamps or UTC `YYYY-MM-DD` bounds. Symbol is exact; model is a case-insensitive substring;
kind matches any indexed classification. Results have excerpts of at most 500 characters,
full paths, omitted counts and unreadable-path counts. Open a result's path for complete
evidence. Date provenance and unknown authorship remain explicit.

`scoreboard({"source":"archive"})` uses the same grading and summary code as live ideas,
grouped by recorded model, origin and persona. Optional `origin`, `model` and `persona` filter
the paper results; `period` remains a live actual-trading option. The default includes ten recent
records, with omitted and ungraded-reason counts; `limit` retrieves more. Archive results contain no
account performance, wealth or trade matches. Smoke/measurement/proof fixtures, records
without author metadata and incomplete logged ideas are excluded with counts. Explicit
`recordContext: "proof fixture"` also excludes a fixture. Missing personas are never inferred
from model names. Amendments join only within overlapping recorded run/copy provenance;
missing or ambiguous parents remain visible and outside independent return averages.

Share entries remain prospective common closes; pending conditions and option expiry payoffs
retain their live semantics. Local source bars provide observations; missing prices stay
ungraded. Observations are retained separately under `dataDir/grades/archive`, keyed by the
archived content hash. Archive files stay read-only. Fresh paper calls often have no later
session yet, and a small sample does not establish an investment edge.

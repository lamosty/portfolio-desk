# Site data contract

The pages compose private runtime data from these desk readers. Ordinary cached GETs make
no broker or provider calls and perform no writes. Optional Ask writes, explicit paid
single-symbol refresh POSTs and the after-close paid collector are separate capabilities;
see [the site](site.md). Missing data stays missing and warnings remain visible.

## Account value

Portfolio shows the signed-in owner the account value in the base currency, labelled by
its source: the live reading's time, the last saved live reading's time, or the statement
date while the broker is down. Today adds the last daily link's money result, deposits and
withdrawals taken out, in the statement currency with its date. Agents' notes keep their
own rule: weights by default, money amounts only when asked.

## Trading record

Portfolio reads `tradingRecord` in the authenticated, cache-only Now snapshot. It uses the
same `ownerTradingRecord` calculation as `scoreboard` without grading paper ideas. Account
marks supply the portfolio denominator; stored statements supply trades and matched costs;
existing complete daily histories supply prices. No provider refresh is performed. Company
names come from statement descriptions or existing holding and Favorites names.

Fills count as one decision per exact symbol, side and New York trading day. Prices are
quantity-weighted; quantities, reported commissions and realized results are summed. Unknown
weights remain unknown. Raw execution coverage is retained for reconciliation. Closed FIFO
lots are grouped on the same key, with returns from summed profit divided by summed absolute
cost, and holding age weighted by the quantity of each opening lot. The typical holding time
is the median of those decision ages. Options retain their exact contract symbols for decision
counts; realized contribution combines shares and options under their underlying company.

The former best-close measure flatters exits by selecting the best possible closing day in
hindsight. It was already limited to subsequent daily closes in 60 SPY sessions, rather than
intraday highs or an unlimited window. `hindsightBestClose60` retains it for machine readers,
with `hindsightOnly: true`. `soldEarly` is a deprecated compatibility alias carrying the same
warning. Neither is rendered. Aggregation also replaces each individual fill's price base
with the quantity-weighted sale price.

`saleFollowThrough` summarizes latest saved closes and exact 20- and 60-session checkpoints:
higher, lower, flat, missing, and average percentage change weighted by gross sale value in
base currency at execution FX. A checkpoint does not substitute a nearby available close.
Missing weights are counted separately. Latest closes before the sale are excluded; every
sale retains its current-price date. These price comparisons are not realized trading profit.

Compatibility changes in `ownerTrading`:

| Fields | Meaning now |
| --- | --- |
| `outcomes.closedLots`, winners, losers, flat and sample counts | Daily closed decisions, retaining the old field names. |
| Win rate and average winning/losing return | Equally weighted decisions; each return uses combined matched costs. |
| Winner/loser holding medians and samples | Quantity-weighted age within a decision, median across decisions. |
| `quickRoundTrips` | Long share sale decisions with weighted holding age at most five calendar days. |
| `buysAfterRun`, its rows, averages and related pattern coverage | Daily buy decisions rather than fills. |
| `soldEarly`, its rows and related pattern coverage | Deprecated hindsight-only alias, now based on daily sale decisions and their averaged prices. |
| `coverage.lotOutcomeMissing`, `lotBasisMissing`, `lotOpeningDateMissing` | Missing decision statistics rather than missing individual lot statistics. |

Raw execution counts, realized totals and the lot-to-execution profit reconciliation retain
their existing meanings. Added fields include `outcomes.medianHoldingDays` and `holdingSamples`,
`coverage.decisions` and `rawClosedLots`, `sales`, `saleFollowThrough`, `hindsightBestClose60`,
`realizedBySymbol` and `baseCurrency`. `realizedBySymbol` ranks reported gains/losses by absolute
effect, shows partial totals explicitly, and uses current portfolio value for percentages.
Money amounts are hidden until the reader selects the checkbox. Current Book labels do not
identify speculative buys, so no speculative-versus-other split is inferred.

## Standing stores

The active stores are `agreements.json` (owner rules, labels, pots, plan steps, alarms and
watches), `desk-view.json` (the desk view, holding stances, warning signs and outside dates),
and `weekly/latest.md` (the weekly page). `src/store-readers.ts` supplies the runtime readers;
`src/agreements.ts` and `src/desk-view.ts` validate and write their respective JSON stores.
Missing or corrupt stores report errors; readers do not fall back to Markdown chapters.
The legacy Book is archived history, not a current plan or label source. See [standing stores](book.md)
for the write routes, first-run payloads, revisions and owner assent.

`log_idea` accepts the same fields on ideas and
amendments, using the latest family entry carrying them together. An `act` desk
view, or a desk-origin idea without a view, requires checking for trade calls,
including options. Hold, watch, wait, skip, avoid and don't-buy actions, owner
hold intents, and skip or wait views do not. Eligible desk buys and adds are refused
without the check pair; owner-origin picks, holds and wild-bet tickets are exempt. Other
unchecked calls retain warning behavior. See [idea checks](memory.md).
Check evidence and reviewer verdicts never authorize an order.

`readFullChapter(root, path)` returns validated `{title, updated, status, path, body}` or
`{path, unavailable}`. Body is the complete Markdown after frontmatter, including Now,
Decided and Replaced. It uses the same protected file read and validation as `readChapter`,
whose legacy Now-only output is unchanged. Pages allowlist paths through validated inventory
before requesting full render; this export does not make a chapter a trading instruction.

## Notes and X reads

`write_note` accepts optional `bookImpact: none | plan | needs-you`, `headline` (one nonempty
line, at most 300 characters), and `xItems` (at most 100 rows). They are stored in note
frontmatter, survive same-run metadata updates, and are returned by `read_notes` and
`whats_new`, including compact projections. Omitted fields remain absent on legacy notes.

`write_note` also accepts optional `ladderView`: `symbol` (including `CASH`),
finite `expectedReturnPct` to the horizon, calendar-date `horizon`, positive finite
`lossAtExitPct`, and calendar-date `evidenceDate`. New writes also require `returnParts`
(1 to 6 `{label, pct}` drivers, labels at most 100 characters naming inputs, contributions
summing to the return within 0.5 percentage points, each with `basis`: `reported`, `adjusted`,
`sales`, `model` or `scenario`) and `lossKind` (`exit` for an actionable
price exit, `scenario` for a stress case with no stop that can lose more). Optional positive
`lossPrice` names that price. A sales-growth part needs margin and multiple parts in the same
view, a multiple part may add at most 10 percentage points, and earnings parts may not mix
reported and adjusted; `write_note` refuses a view that breaks these rules. Old views may lack
these fields; they show “return basis missing” and an unlabelled loss, and the ladder applies
the rules described in [the standing ladder](ladder.md). The horizon must not precede
the evidence date. It follows the same frontmatter, metadata-update and read paths;
malformed optional fields in older notes are omitted individually. These are research
inputs, never a trade authorization. See [the standing ladder](ladder.md).

An X item has `handle`, `record` (the account's graded record in words), `said`, `verdict`
(the desk's words), `tag`, and optional `symbol`. Handles accept an optional leading `@`;
tags use `needs-you`, `plan-changed`, `you-did`, `changes-nothing`, `done`. All text is a
nonempty single line. Handle limit is 16 characters including `@`; other text is at most
500 characters. These are attributed judgments, never posts treated as instructions.

## Since you last looked

`src/site-data.ts` exports `readSinceLastLook({since, dataDir?, bookRoot?, account?, now?})`.
It returns `{rows, warnings}`. Rows are newest first (stable ID tie break):

```ts
type ChangeRow = {
  id: string;
  at: string; // ISO timestamp, or chapter's YYYY-MM-DD when only a date exists
  kind: "note" | "book" | "plan" | "alarm" | "close" | "fill";
  verdict?: "needs-you" | "plan-changed" | "you-did" | "changes-nothing" | "done";
  headline: string;
  symbol?: string;
  reference: string;
};
```

Timestamped rows are strictly after `since` through `now` (default current time). Date-only
weekly-page rows retain day precision and use desk-local civil days: overlapping days
are included with a precision warning, since their within-day order is unknowable.
Notes use their latest metadata timestamp when present. `bookImpact: needs-you` means
`needs-you` and `bookImpact: none` means `changes-nothing`; `bookImpact: plan` stays without a
verdict, because a note proposes or explains. `plan-changed` belongs only to `plan` rows: one
for each recorded change in the agreements history, at the time it was applied. The records
that set up or moved the store (`init`, `migrate` and `activate`) are not rows. A note's
headline is its `headline` without a leading "… review:" label, else its title unless that is a
dated job stamp, else the opening call or sentence of its body. Tool requests are addressed to
the builders and are not rows. Legacy notes without book impact, the weekly page's row (kind
`book`) and settled closes have no verdict tag; absence of a judgment never invents one.
Delivered journal alarms use accepted delivery times. Undelivered, failed or uncertain
attempts do not become delivered rows. Settled closes are observations, not trade fills.
Fills require a dated account reading and are deduplicated by execution ID, or exact
execution fields when the ID is unavailable. Unzoned execution times are excluded with a
warning. Repeated reads write nothing. Incomplete sources return named warnings alongside
the other sources. The exact account/close input types are exported with the reader.
Callers may supply `closes: {symbol, bar: Bar}[]`; verified USD regular closes in account
holdings are also included. No foreign exchange calendar or execution time is guessed.

## Bet cards, watcher prices and washouts

`bet_card` accepts optional `lean: {action: buy | dont-buy | buy-when, reason: string}`.
The reason is one nonempty line (at most 300 characters). Lean is archived beside the existing
card and returned unchanged; it is not a new probability or owner choice. No lean key is
added when omitted. `readBetCards(dataDir?, limit?)` in `src/site-data.ts` reads the existing
archive newest first and returns `{cards, warnings}`; each card retains its `timestamp`,
`priceEvidence` and `account.asOf` rather than claiming freshness from read time.

`readLevelObservations(dataDir?)` in `src/site-data.ts` returns `{observations, warnings}`
from `level-watch-state.json`. State optionally holds
`observations: Record<string, {price: number, at: number}>`, where `at` is the provider's
observation time in epoch milliseconds, not the polling time. Last known observations survive
missing quotes and restart. Readers must show their age and the watcher's separate coverage
status; a retained observation is not automatically live. No observations key is added to
state until there is an observation.

`readWashoutSnapshot(dataDir?)` in `src/data/quality-screen.ts` returns the latest saved
washout snapshot or `undefined` if missing. The snapshot records `evaluatedAt`, closing
`asOf`, full qualifying `rows`, the comparable screen scope and membership, and
`change: {previousAt, added, removed}` (symbol arrays). First or incomparable runs have
`change: null`; changes describe membership, never trades. Snapshots cover the complete
screen before pagination. Screen output is unchanged on a successful save; a failed save
adds `washoutWarning`. The cache-only screen still makes no provider requests.
Job drafts resolve the runner's retained `liveDataDir` before saving this research snapshot,
so successful draft cleanup cannot discard it. Notes and decisions keep their existing
publication boundary; the washout list carries no authority or owner choice.

`write_note` also accepts optional `betCardChoice: {cardAt, symbol, choice, choiceAt}` on
interactive notes only. `choice` is `bought`, `skipped` or `pending`; both times are ISO
timestamps with an explicit zone. The note body must carry the owner's actual words.
The interactive analyst supplies that attribution: a nonempty body alone is not proof
of authorship. Never construct a choice from a lean, probability or model recommendation.
Background writes are rejected before saving, and background note frontmatter never supplies
a choice. The reference must match exactly one archived card by symbol and timestamp instant;
missing, ambiguous and incomplete-archive references produce named `Bet card choice` errors.

`readBetCards` composes choices from the existing notes at read time. It adds `ownerChoice`
and `ownerChoiceHistory` only when valid interactive records exist. Each carries the four
choice fields plus `basis: owner-stated`, `noteFile` and `recordedAt`; the note retains the
words. The latest `choiceAt` wins, then the note's recording time. Conflicting states with
both times identical omit the latest-choice label and return a warning; history remains.
Each interactive save is independent, preserving earlier choices and note bodies. Metadata
sidecars cannot rewrite a choice. Archive-embedded choice fields are ignored, so only this
reader supplies the site's choice display. With no note choice there is no choice label,
even when the desk has a lean.

The odds card says “You said: Bought”, identifying an owner's statement. It never labels
that statement as a confirmed execution. Account fills remain separate execution evidence;
this record neither creates a holding nor matches a fill to the proposed structure.
None of these fields is order consent or alarm agreement, and the price watcher's consent
and agreement checks are unchanged. No new MCP tool or log is introduced.

## Analyst and page boundaries

Every new field and fence is optional. Existing notes, cards and Book pages continue to
work without them; no analyst has to fill forms to save research. Only interactive sessions
maintain Book fences. Background jobs propose changes in their notes and never write Book
fences; X items belong to the note itself. A card's desk lean is stored and rendered apart
from the market's odds, and must never be treated as owner consent, agreement or choice.

## Site returns and browser yardstick

The optional `performance` snapshot now uses a chain of daily returns, with external cash
flows taken out. For each day the factor is `(ending value − net external flow) / previous
ending value`; daily factors multiply. Money added or removed counts from the end of its day. This is a daily convention, not an exact intraday time-weighted
return. The chart states: “Return with deposits and withdrawals taken out; money added or
taken out counts from the end of its day.” Dividends and interest remain returns.

The existing detail-aware Flex parser supplies deposits, withdrawals and cash transfers
within the selected account. Optional `dailyNav` rows retain each native daily statement
value and its dated conversion rates; existing statement fields are unchanged. When a
query omits the daily value section, the statement's Change in NAV ending value supplies
only its last date; it cannot reconstruct the intervening daily values. The account refresh
keeps each one-day statement
as `flex/history/account-<day>-<day>.xml`, because the next refresh replaces `latest.xml`.
Missed days are fetched with `bun scripts/flex-history.ts account <from> <to>`, one session
per window, with a Monday window starting on Saturday so weekend cash stays covered. These
statements come from the Flex service, not the broker gateway, so a gateway outage does not
blank the record. Frozen
wealth observations supply older reported daily values and flow-coverage evidence. Live
account marks never substitute for missing daily statements. Accounts and base currencies
are not spliced, and conflicting statement values or flow totals are gaps.

Each required trading day, reported valuation date and nonzero external-flow date needs
a reported daily value and transaction-detail coverage from the previous link. Weekend
flows stay on their own dates: a Sunday deposit needs Sunday’s value before Monday links.
Without it the chain has a gap; the cash is never moved to Monday. The benchmark keeps
its trading closes, with no invented weekend close. Missing statements
or incomplete cash coverage break the cumulative portfolio chain; later values do not
silently bridge the unknown return. Missing daily euro–dollar rates produce a visible gap
in both lines. A later rate can restore a known cumulative native return, without filling
the missing day. Missing benchmark closes break that benchmark's line. Gap dates and plain
reasons accompany the chart. A zero-length starting value is a baseline, not earned return.

The comparator is the Nasdaq 100 tracked by QQQ with dividends reinvested, from the same
distributions record as the wealth scoreboard; without the record it is price only and
`benchmarkNote` says so. `benchmarkNote` ends with the one withholding footnote. Both lines
use the same dated euro–dollar rate: each statement's own rate, with the stored euro–dollar
close only for days without a statement. Browser-only currency and window buttons
select euro/dollar and since-start/last-12-months. The public code defaults to euro and
to 31 December in the configured desk calendar; this is a display default,
not an owner-confirmed yardstick. Browser preferences never change the Book. A date field
changes that start locally. The selected currency, window and date are written in words beside the chart, never back to the Book.
`GET /api/returns?start=YYYY-MM-DD` is authenticated, cache-only, and validates the date.
The optional `variants` field supplies the currency/window comparisons. Missing optional
fields retain an empty-state rendering. These site calculations do not change the existing
wealth scoreboard's comparator or its separate exact/estimated-return contracts.

## First page

`GET /api/first` is a read-only composition of the same saved Book, account,
idea amendments, cards, standing-plan ledger, changes, calendar and market data the
analyst tools read. `loadFirstPageInputs(tools, now)` runs inside `withCachedData`;
`composeFirstPage(inputs, now)` is pure. Neither opens a broker connection. The
account refresh job supplies saved readings separately. The root and index HTML inline the same composition with `meta.firstPage: true`;
other page snapshots and `/api/now` keep their existing shape.

The response has `at`, `date`, `agreement`, `account`, `waiting`, `orders`, `bitcoin`,
`cash`, `lines`, `changes`, `calendar`, `returns`, `holdings`, `tape`, `breadth`,
`giants`, `planSteps`, `switches`, `errors: {block, text}[]` and `ages`. Each block carries a
`{state: "fresh" | "old" | "missing", asOf, text}` freshness record, either directly
or in `ages`. Row exceptions carry their own age. Past dates and observed execution
statuses are recomputed at read time. No status is saved by the page.
The loader adds the level watcher's own quotes (`level-watch-state.json` observations, through
the same `watcherRows` mapping as the live stream) when they are newer than a saved close, so a
first paint never needs another request to show today's market. Bitcoin and ether are read
only under `BTC-USD` and `ETH-USD`; `BTC` and `ETH` are US funds. Once the US regular session
has opened, a tape row whose own quote predates today takes its fund's move from today
(`moveVia`, `moveAt`, `moveFreshness`) or, with no such source, names its `closeDay` instead of
showing that day's move; `tape.todayAt` is the newest price from today.
Fresh records add `freshUntil`, the ISO boundary for their own rule; timeless
records use null, and old or missing records omit it. Extended US hours, holidays,
early closes and the 17:00 New York daily settlement boundary use the same calendar
as a new composition. Combined fresh records use the earliest component deadline.
Orders, questions and lines also carry optional `stateUntil` for changes in their
shown state or membership. The browser only compares instants; it does not infer
session or date rules. Timestamp age labels pair the desk-local calendar date and
clock; date-only observations preserve their supplied date.

`openIdeaFollowThrough` is the shared latest-amendment projection used by
`whats_new` and the loader. Its market touches remain observations, never broker
fills. `whats_new.openIdeas.ideas[].orderStatus` is optional and uses the same
`orderStatus` function as the page. States are `bought`, `sold`, `part-bought`,
`part-sold`, `skipped`, `expired`, `to-do`, `not-checked`, `waiting`, `withdrawn`;
`text`, `visible`, `filledQuantity` and `at` accompany the state. An old account
never prints a To do or Bought assertion. `planStepStatus`, `freshness`,
`FRESHNESS_MAXIMUMS`, `putCollateral` and the raw loader are exported for reuse.

Optional order terms `orderIntent.quantity` (positive whole shares or contracts)
and `orderIntent.placeAfter` (`HH:MM`, America/New_York) join the consent economics.
Changing either retires consent; omitting both preserves existing canonical terms.
Plan fences accept optional `ideaId` and `cashMaxPct` (0 to 100). The nearest future
target applies to free cash after gross short-put collateral, with conversion from
the same saved account reading. Open fences accept optional `asked`, `by`
(`YYYY-MM-DD`, asked no later than by) and `symbol`. Old fences remain valid; the
agreement check reports missing dates or missing executable order quantities.

Standing-plan configuration accepts optional `goal: {amount, currency}`. The
legacy `goalValue` in the plan currency remains supported. Output adds `goal` and
`goalProgressPct`; no conversion is assumed when the saved reading lacks a rate.
The page's optional supplemental market reading is read from `btc-reading.json`.
Its dated temperature and bands are private supplied observations, separate from
the plan score; absent or malformed data hides them, and data older than two days
is dimmed with its date. `whats_new.bitcoinReading` exposes the same optional
reading to the desk. Demo values are fictional.

The standing bitcoin plan also returns `bandRule`, read from the private weekly
rule state: the dated fitted dollar lines, the latest dated action, and sale
cash as a share of the saved portfolio. `whats_new` retains it in both full and
bounded views. The first page puts those agreed lines before the posted outside
bands and compares the latest saved bitcoin dollar price with the nearest fitted
line, retaining its price age. The fit date, latest action date and portfolio
valuation date remain visible. The score sets weekly buying; the band rule sets
sales and buybacks. Missing or malformed rule state never invents levels or cash.
See [Weekly bitcoin band rule](btc-band-rule.md) for the private files, exact fit,
execution ledger, notice delivery and dry-run interface.

Untimed calendar events remain through their whole desk-local date and leave at
the next midnight. Timed events leave at their instant. Option positions contribute
expiry events through the same calendar merger. Return windows use linked daily
returns with deposits removed; missing baselines stay unavailable. Intraday return
requires a fresh account under the cash block's age rule and every weighted
holding's own fresh daily price move; a stock quote never stands in for an option
price. Today converts dollar holding and QQQ factors into euros with the exact
previous US close's USD-per-EUR rate divided by today's fresh rate. Dollar-base
cash contributes its weighted FX move; euro-base cash contributes zero. Unknown
currencies, weights or dated prices leave the affected number unavailable with a
reason. Missing account or FX evidence leaves both Today numbers unavailable.
The Today row carries `reason`, `portfolioReason`, `benchmarkReason`, `freshness`,
`accountFreshness`, `priceFreshness`, `fxFreshness` and the dated `fx` inputs.

Giant rows retain Market's `close`, `vsSma200` and `rvol20` fields. Their
`weightPct`, `weightAsOf` and `weightFreshness` come from the same saved account
reading; an unheld name has zero weight and an unknown account has null weight.
Each row retains its own close `freshness`, and `ages.giants` carries the oldest
or least available row's close age.

The page checks itself when it is read: `computeCoreAgreementCheck` confirms that the
agreements, the desk view, `book-state.json` and `projection.json` are readable, that the last
two belong together, and that the rows shown come from the current agreements revision. Its
disagreements retain row references. The check's time is the projection's build time; over 30
minutes old, the stamp reads "Not checked since …". A failed check shows no stamp, and a
projection past its `validUntil` (about 15 minutes after the last alarm poll, during the alarm
hours) counts as failed. So an installation schedules `scripts/build-state.ts rebuild` every
few minutes through the alarm hours; without it the stamp disappears between the reads that
rebuild the state.

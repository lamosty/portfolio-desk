# Private market site

The default page is Now, with hash routes `#now`, `#portfolio`, `#plan`, `#market` and
`#ideas`. Company detail uses `/co/:symbol`; `/book` and `/desk` are restorable sheets.
The passkey gate applies to these pages, APIs and static assets. See [site login](../docs/site.md).
Without private login config, only loopback clients and loopback Host headers are accepted.

The first HTML response includes escaped Now markup and a redacted JSON snapshot; the browser
then adds navigation and touch/keyboard chart inspection. The server never writes the Book.
Structured private fields are optional; see [site data](../docs/site-data.md).

| Route | Read-only result |
| --- | --- |
| `/api/now?since=<ISO time>` | Account weights, dated holdings and history, current Book call/fences, change feed, saved watches, X judgments and odds cards. The account-value line is explicitly unadjusted for deposits and withdrawals; the same-currency benchmark stays unavailable without matching FX evidence. |
| `/api/company/:symbol` | Account mark, 90 saved sessions, company Book, owner intent, watches, option strikes, saved earnings, X items and cards. |
| `/api/book?chapter=<Book-relative path>` | Book inventory, or the full body of a validated inventory chapter. No arbitrary filesystem reads. |
| `/api/plan` | Optional plan/questions/events fences and saved weekly plan percentages and purchase evidence. |
| `/api/market-book` | Market/watch/people Book chapters and the latest saved washout list. |
| `/api/site-ideas` | Saved cards, graded scoreboard and dated Decided sections. |
| `/api/desk` | Dated account/bar sources, budget observations, recorded jobs and notes. |

The installable shell uses a manifest and a service worker. Its explicit static asset allowlist
uses stale-while-revalidate. It never caches authenticated HTML, API responses or login/session
responses. A loaded screen retains its in-memory snapshot offline and shows its age; a cold
offline start asks the reader to reconnect. This preserves the passkey gate's no-store policy.
The selected public economic schedule is in `web/calendar.json`; it carries check/coverage dates and primary source links. Plan dates, issuer confirmations and provider estimates merge at read time. US timed releases use their actual Eastern offset; ambiguous issuer clocks remain as printed.

Live prices and Ask remain visibly reserved for later work. All displayed observations retain
their own dates; a recent page read never makes an old price live.

## Compatibility API and renderers

The following endpoints and standalone legacy renderers remain covered by their existing tests. Their old navigation descriptions do not describe the new shell.


Run `bun run src/web/server.ts`; default `http://127.0.0.1:3000`.
`DESK_WEB_PORT` changes the port; a non-loopback bind requires private login configuration.
Private site configuration enables passkey authentication; otherwise access is loopback-only.
Static files come from `web/`.

For key-free screenshots: `DESK_DEMO=1 bun run src/web/server.ts`.
This generates a fresh synthetic directory, ignores inherited data/source paths and bypasses
IBKR. The server and the pages keep the clock of the evening the data was made for
(`src/demo-clock.ts`), so ages and dates stay right for as long as the demo runs. Every response identifies synthetic mode, including familiar ETF/crypto symbols.
Demo and private data require separate fresh processes; a synthetic directory cannot be served as private data.
HTTP output redacts credential values, account identifiers and private home paths, including in note/error text.
To generate files separately: `bun run scripts/demo-data.ts <new-empty-directory>`.

Every JSON response is `{meta, data}`. `meta` has `demo`, `generatedAt` (read time),
`dataAccess` (`cached` or `explicit-symbol-refresh`) and a coverage note. Provider dates,
quote times and EOD sessions live inside the original MCP payloads: never label read time
as quote time. Missing numbers are absent/null, not zero. A component lacking cached coverage
returns `unavailable`/`reason`; original tool coverage/error fields are also retained.
Ordinary snapshot GETs are cache-only, even when a cache has expired (the streaming `/api/prices` and `/api/ask/events` routes below are exceptions); no provider or broker requests or persisted cache/grade updates.
Panel data is composed from the exported MCP functions, without alternative scoring math.

| GET route | `data` shape |
| --- | --- |
| `/api/live-state` | `account` (dated holdings with weights and mark dates, cash/invested weights and explicit account scope), `restingOrders` (saved broker rows, their own `asOf` and complete/unavailable/unknown coverage, always `current:false`), `plannedOrders.rows[]` (latest open deadline-bound desk decisions, entry bounds, extra conditions, fill-by dates and explicit limits), `watches` (`installationEnabled` from the existing runner gate; `rows[]` with the existing saved price-watch projection, armed yes/no, gates, precise price conditions and separately dated observations), `ownerMode` (current mode, inclusive expiry and expired instruction when present). Each section can be independently unavailable. Existing exact supported Favorites labels or cached SEC issuer names precede tickers; absent names are null. Decision/evidence identifiers, agreement text, receipts, broker contract references, private owner context and note paths are omitted. |
| `/api/overview` | `account` (dated EOD holdings, cash/invested weights, no budgets), `scoreboard` (wealth, hypothetical idea summary/byModel, recent grades, ownerTrading all), `tradingPeriods` (`30d`, `90d`), `wealthHistory[]` (`date`, `twrPct`, `dailyFlowAdjustedEstimatePct`, `primaryPct`, `nasdaqPct`, `secondaryPct`; max 400 native statement points, each using the same statement TWR and comparator calculation; `primaryPct` and `nasdaqPct` are the US funds with dividends reinvested, `secondaryPct` a price return). Account scope stays as reported by MCP; compact Flex `account.asOf` dates are normalized to ISO `YYYY-MM-DD`. |
| `/api/ideas` | `openIdeas` (same latest-amendment follow-through as whats_new; each row also has `model` and `thesis` from its original logged id, even outside recentIdeas; null when not recorded), `recentIdeas[]` (newest 30 original records including model/thesis/structure), `scoreboard` (summary/byModel and recent 30 grades), `holdingEarningsNext10d[]`, `holdingEarningsUnavailable[]`. Ideas are proposals; grades are hypothetical, not executions. Private owner.md is not included. |
| `/api/notes` | `notes[]` (`title`, `createdAt`, `source`, `symbols[]`, `sources[]`, `body`, `file`, optional `model`, `job`, `persona`, `ideaIds[]`), `alerts` count, `alertConvention`. Agent notes titled `Alert:` or with source `alert` lead only when strictly newer than the latest morning report, excluding that report itself; newest first within current alerts and all remaining notes. Explicit job metadata identifies reports before legacy title conventions. Without a morning report, alerts lead. The same helpers classify alerts in Today. `alerts` counts all retained alert notes, including earlier ones; latest 100 notes, no generated alerts. |
| `/api/market` | `market` (dated proxy rows, crypto, breadth; each tape row adds `closes30[]`: up to 30 local `{date, close}` observations, oldest first, empty when unavailable), `sectors` (all configured theme rows through the existing presentation interface, with matching total/returned counts and no next offset), `macro` (series, net/global liquidity, release calendar/coverage). Original MCP calculations; closes never trigger a provider request or fabricate missing history. |
| `/api/theme-strength` | Same paged payload as MCP `theme_strength`: default current cached recomputation, or immutable saved observations with `view=observed`. Basket summaries by default; exact `basket` selects full member rows. Includes method, source scope/dates, comparison coverage, breadth counts, missing reasons and pagination. Observed changes use adjacent compatible saved sessions only; current cached repairs never become observed deltas. See arguments and response details below. |
| `/api/favorites` | Complete saved membership in source order, without scan hit limits or ranking: `name`, `sourceDate`, `omissions[]`, `expectedThrough`, `total`, `returned`, `supported` (US route identities), `routeGaps`, `entries[]` (`label`, `sourceSymbol`, `venue`, `currency`, safe optional `symbol`, `status`, `reason`, `asOf`, and supported-history `completeBars`, `missingSessions[]`, `incompleteDates[]`). Reuses the guarded watchlist reader, coverage and existing screen eligibility. Missing/invalid membership returns an explicit unavailable state and empty entries without disrupting other panels. Foreign, unresolved and conflicting identities never carry a US drilldown symbol. Source note filenames, hashes and membership IDs are omitted from this view. |
| `/api/jobs` | `runs[]` (newest first; `job`, `start`, `startBasis`, `end`, `engine`, `model`, `outcome`, `exitCode`, `marketDataCredits`), `total`, `returned`, `omitted`, `unreadable`, `coverage`. At most 50 structured `logs/runs.jsonl` records when present; otherwise legacy log metadata. Read-only and cache-only. Missing end/model/engine/exit/credits are null; outcome is `unknown` when unrecorded. |
| `/api/discovery` | `symbols[]`, `insiderClusters`, `stakes`, `events`, `shortInterest`, `rvolLeaders`, `optionsActivity`, `coverage`. Uses the configured theme universe; not market-wide. Listings show first 20; options uses first 20 candidate names. RVOL leaders use last-session volume/20-session average, not time-of-day RVOL. Stored options activity retains its actual expiry range and quote times, separately from requestedExpiryRange. Coverage failures remain visible. |
| `/api/symbol/:ticker` | `symbol` (technicals, levels, themes, heldWeightPct, fundamentals including fiscal quarters/evidence, earnings, intradayVolume), `bars[]` (up to 400: `date`, `close`, observed `open/high/low/volume` where present), `quote`, `earnings` (surprise/reaction/revisions), `optionRelativeValue` (dated stored IV history, 20/60-day RV, IV−RV, skew, term structure). Missing OHLC is never fabricated. |

Live state opens at `#/live-state` from the sidebar or phone's Live tab. All returned
rows remain visible in wrapping cards. Planned orders use the latest decision, even if
a saved market observation touched its entry level; only the broker can establish a fill.
Their effective fill-by date is the earliest recorded entry deadline, explicit limit
deadline, plan horizon or option expiry. A `wait` verdict can describe a conditional entry
and does not withdraw an otherwise open buy/add decision. Closed actions, withdrawn limits
and expired windows are excluded.
Watch armed state requires both the existing projection's agreement/alarm gate and the
runner's `priceAlertsEnabled(cfg, now)` installation check. Disabled alerts, an unavailable
alert brief or a missing, invalid or unverified cadence keep every watch unarmed. Only the
sanitized boolean is exposed, without schedule details or private paths. The separate
eligible-price-observation flag is not proof of delivery or execution. Extra unconfirmed
entry conditions still block execution even when an enabled alarm can report a touch.
Process health and actual delivery are not inferred. Foreign-currency holdings do not borrow US issuer
names from ticker collisions. Owner-mode expiry is displayed without acknowledging it
or writing a replacement instruction.

Today previews three rows per long table (one leading row on phones, five for grade/trading summaries), one background note, one alert and one tool
request, preserving the stated order. Plain “Show all (N)” disclosures reveal the remaining
rows already returned by the API. Filing lists are newest first; holdings, volume and short-interest
lists show largest first. Long reports/alerts preview their first two complete rendered Markdown blocks (usually paragraphs),
with “Expand note” for the full body. Note tables become stacked rows with column labels at widths of
390 pixels and below; desktop retains the usual table. Stored Markdown is unchanged.
Links, emphasis and tables stay intact; unusually long
blocks are clipped visually after rendering. Recorded note model/job/persona appear in headers;
legacy notes retain title-based job labels and “model not recorded”. Linked ideas open their
Ideas rows, including rows inside a collapsed Show all disclosure. These optional frontmatter
fields follow the note metadata contract; no attribution is inferred from prose. Discovery previews the first three source panels in the
existing order; “Show all (6 sources)” reveals options activity, volume spikes and short interest.
No records are removed. Existing API coverage limits still apply.
Favorites coverage appears after Market, with the same compact table and Show all disclosure.
It retains every saved entry, source date and transcription omission. History availability,
short history, stale closes, internal missing sessions and incomplete observations are data
coverage, not recommendations. All configured themes likewise remain available in Show all.
Below 640 pixels, Favorites rows stack their company, full coverage reason, instrument/venue
and latest complete close within the phone width. Coverage reasons are never line-clamped;
desktop retains the table. Other panels keep their existing presentation.
This source change requires a reviewed web-process refresh before its API is live. An existing
old-dashboard domain does not become a route to this desk automatically; private ingress and
loopback Host handling need a separate approved installation change and actual phone proof.
Today leads with the report's first bold line (or legacy Call line / first sentence), without
combining paragraphs. The complete call is retained in the headline's title; display is bounded
to two lines. Only alerts strictly newer than the latest morning report appear as current;
older alerts remain under “Earlier alerts”. Crypto shows the last cached spot/change and its
provider observation age; absent spot readings produce one “crypto not cached” label.

Jobs are read from `logs/job-<job>-YYYY-MM-DDTHH-MM.log` (or `.jsonl`), at most
32 KiB from each end. The filename provides a UTC start to minute precision unless explicitly
logged. Codex/Claude CLI headers provide engine/model; note metadata and agent prose are not used.
When present, JSON lines with `event: "job_start"` / `"job_end"` supply `startedAt`, `endedAt`,
`engine`, `model`, `exitCode`, and `marketDataCredits` (an optional matching `job` is checked).
Exit 0 = `ok`, 3 = `alert`, 124 = `timeout`, other recorded exits = `failed`.
A terminal `ALERT:` also reports `alert`, following the runner's existing convention.
Legacy logs often omit end/status/credits: these remain unrecorded, never inferred from file
modification times, written notes, shared ledger usage or remaining provider credits.

## Explicit per-symbol refresh

`GET /api/symbol/:ticker/refresh?kind=options` previews cost only:
`{symbol, kind, maxNewRequests, maxNewCredits, planAllowanceRequestsPerDay, budget, note}`.
Kinds and conservative upper bounds: `quote` 1, `options` 1, `earnings` 3,
`fundamentals` 1, `rvol` 5. Demo bounds are zero. Cache hits are free; existing desk
budget/reserve limits apply. These are API data actions, not settings or trading controls.

Only after showing that preview, send `POST` to that exact URL with
`Content-Type: application/json` and body `{}`. Response:
`{costPreview, result, budget}`; Thrown refresh failures use HTTP 502 with coverage text; MCP functions that return
per-row provider/budget gaps retain those gaps in their HTTP 200 payload.
`options` refreshes one cached both-side IV chain; `rvol` uses two historical minute sessions.
Earnings may also read the configured benchmark's daily closes for the same reaction window
(included in its three-credit bound); unrelated symbols cannot be refreshed.
No basket paid refresh, no trading routes, no idea/note/settings writes. Demo POST reads its
synthetic data and cannot contact providers. Non-GET panel requests are HTTP 405; unknown
routes 404; bad refresh arguments 400. No CORS; cross-origin/form refreshes are rejected.

## Historical samples through MCP

`event_study` is a cached/local-only MCP capability, not a new HTTP route. It accepts either
`events: [{symbol,date}]` or `preset` (`earnings_surprises`, `insider_clusters`, `new_highs`,
`large_gaps`, `breadth_regime`) with optional `symbols`, `from`, `to` and the documented preset parameters.

The stable payload is `{preset, benchmark, creditsUsed:0, source, sample, parameters, method,
limits, coverage, horizons[]}`. Each horizon has `sessions`, `fullForwardWindows`,
`incompleteForwardWindows`, `from`, `to`, `raw`/`relative` statistics, `overlappingEvents`,
`overlappingPairs`, and `unavailableCounts`. Statistics are `{count, medianPct, meanPct,
hitRatePct, p10Pct, p90Pct}`; empty statistics have count zero and null numeric values.
Relative numbers are percentage-point excess returns, without FX conversion.

`limits` reports current/caller universe basis, possible survivorship bias, unavailable
historical membership, non-point-in-time cached event sources, actual `historyBySymbol[]`
(`symbol`, `sessions`, `from`, `to`) and overlap/price-basis limitations. History covers
event-bearing symbols, or all requested names for bar presets. `coverage` counts absent
source caches, unknown release timing, missing surprises and missing/parsed SEC filings.

`detail:true` adds `cases[]` (`symbol`, `date`, `baseDate`, `evidence`, `returns` keyed by
1/5/20/60) and `{offset,limit,total,nextOffset}` pagination. Each complete outcome has
`through`, `rawPct`, `benchmarkPct`, `relativePct`; incomplete outcomes have only an
`unavailable` reason code. Summary statistics always use all cases, independent of paging.


`breadth_regime` extends `event_study` at zero credits. See
[the regime arguments and fields](../docs/event-study-regimes.md). Its `symbols` select outcome
instruments (default SPY/RSP/IWM/TLT); the breadth universe stays the current theme membership.
It uses `instruments[].horizons` (5/20/60) instead of pooled top-level `horizons`, plus
`bySpySma50` splits, `sample.eventDays`/`consecutiveClusters`, sample breadth-denominator ranges,
per-horizon `fullForwardClusters`, and `coverage.breadthRegime`'s actual available period and
latest dated inputs. All qualifying days remain; overlap and incomplete windows are explicit.

### Relative-return proxy event study

MCP `event_study` also accepts `preset: "relative_regime"`,
`rspMaxRelativePct` (default −4 percentage points) and `spyHighWithinPct`
(default 3). Fixed outcomes: SPY/RSP/IWM/TLT; no theme-member or provider reads.
The result contains `sample` (eventDays/consecutiveClusters/from/to),
`unconditionalSample` (same eligible date range, without conditions), and
`instruments[]` with `symbol`, `horizons[]` and `unconditional.horizons[]`.
Each 5/20/60-session horizon returns full/incomplete windows, `raw`/`relative`
statistics (count/medianPct/meanPct/hitRatePct/p10Pct/p90Pct), overlap counts and
`independentClusters` with the same statistics for chronological non-overlapping
entries. `coverage.latest` includes asOf, rsp20Pct/spy20Pct/rspVsSpy20Pct,
iwm20Pct/iwmVsSpy20Pct, spyHigh252/spyFromHighPct and qualifies. Actual eligible
and per-instrument history dates are fields. `detail:true` pages cases.
See [precise eligibility and sampling](../docs/event-study-relative.md).

### Theme strength

`GET /api/theme-strength?view=observed&limit=10` pages basket summaries.
`GET /api/theme-strength?view=observed&date=2026-12-02&basket=memory&offset=0&limit=50`
illustrates a member page; that date is an example, not a claim of saved coverage.
Use the returned session as `date` for subsequent observed pages.

Arguments are `view=current|observed` (default current), `date=YYYY-MM-DD`
(optional, observed only), `basket=<exact key>`, `offset` (nonnegative integer,
default 0) and `limit` (integer 1–100, default 10 summaries or 50 members).
Unknown, repeated or invalid query arguments return 400. POST and other methods
return 405. Missing dates/history return a dated unavailable payload; unknown
basket keys follow the existing cached-unavailable error boundary.

`data` contains `available`, `view`, `basis`, `kind`, `asOfDate`, `observedAt`,
`history`, and `offset/limit/total/returned/nextOffset/rows`. Available reads add
`context` (full method, settled-through date, calendar basis, comparison coverage,
warnings and retained membership metadata), `comparison`, and `changeDates`.
Summary pages add `sessions` and `comparisonCohort`; each row retains basket scope,
dated sources, exclusions, counts, scores/ranks, leaders/laggards, breadth and
`change`. Member pages instead add the selected `basket` summary and full member
rows, including all five `metrics` and `percentiles`, close, missing reasons,
`aboveSma` states and `change`. Member pages omit global rankings, other baskets,
full cohort and full session arrays. Follow `nextOffset` until null; no member
rows or inputs are truncated.

`basis=current_cached_recomputation` never reports observed differences and has
null `observedAt`. Its `versusLatestSaved` retains the saved session, both cohort
counts and a formula/cohort incompatibility reason. Even matching identities do
not prove equality to repaired cached values. `basis=immutable_saved_observation`
reports only saved values. `change` carries both session dates, prior/latest
score and rank, signed `scoreDelta` and `rankImprovement`, and unavailable
reasons. The full formula, exact global complete cohort, basket membership and
ranked members must match. Basket ranks also require an unchanged competing
ranked basket set and membership; their separate `rankReason` can withhold rank
change while score change remains available. The selected observation's immediate
saved predecessor is always used, including an incompatible predecessor. Missing
the preceding expected trading session withholds changes; weekends and exchange
holidays need no observation.
One observation or malformed history never produces acceleration. History
errors leave current strength readable and observed reads unavailable. Every
read is cache-only and never captures, fetches membership or prices, reads
accounts or writes storage. See [theme-strength.md](../docs/theme-strength.md)
for the scoring and capture contracts.

## Ask and streaming prices

`GET /api/ask` returns `{data: ...}` with the saved Ask conversation and availability.
When Ask is configured, `POST /api/ask` accepts JSON with a unique `id` (16–80 letters,
digits, underscores or hyphens), `words` (up to 4,000 characters), and required page `context`,
for example `{"id":"synthetic_ask_001","words":"What changed?","context":{"page":"/#now"}}`
(see `src/web/ask-context.ts` for the accepted context shapes), queues the question and
returns HTTP 202 `{data: {accepted: true}}`. Keep the same id when acceptance is uncertain.
It writes private conversation state and invokes the configured model; it is not a cache-only read.
`GET /api/ask/events` streams the conversation as server-sent events. These routes use the
site's authentication and Ask's configured access; a disabled installation refuses sends.

`GET /api/prices` is a server-sent event stream, not the `{meta, data}` snapshot envelope.
Each `data:` event contains an array of price rows with symbol, currency, price, observation
time, source and label. Subscribers share collection work; disconnecting the last subscriber
stops polling. This route can contact providers and the broker, and after the close can spend
paid credits on eligible USD holdings plus the 11 funds listed in [setup](../docs/setup.md#paid-site-prices).
Demo rows have source and label `Synthetic`; simulated changes are not live market observations.

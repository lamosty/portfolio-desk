# Theme strength and first observations

This separate view measures relative daily price strength. It is not the
whole-field fundamental ranking, a trading recommendation or a forecast.

## Membership

The 31 approved slots are defined in `config/theme-etfs.json`. Fund baskets read
`sources/issuer-universes.json` directly. The old private universe override never
supplies membership to this view. Existing broad proxies keep their scope notes.
An unavailable basket keeps its slot and reason.

The Magnificent Seven is the fixed public list AAPL, MSFT, GOOGL, AMZN, META, NVDA
and TSLA. Memory and Photonics are explicitly desk-curated public lists. Each
member's business reason and primary source are beside the membership in the
configuration. Ciena adds optical networking, Fabrinet optical module
manufacturing and Corning data-center fiber to Photonics.

Favorites replaces custom. Only the existing guarded `readWatchlist()` reads the
private runtime list. Every saved entry remains visible, including unsupported
identities without a routed symbol. A missing or malformed file leaves Favorites
unavailable without breaking public baskets. No private list is copied into
configuration, the repository or public builder output.

Run `bun scripts/build-themes.ts` explicitly to refresh public fund membership.
Cached projections and observation capture never refresh it. SPDR retains its
official XLSX route. Global X is off by default. When [enabled](setup.md#configuration-and-data-sources), it uses the public download control.

- [Global X fund pages](https://www.globalxetfs.com/funds/aiq/): discover the
  current Download Full CSV action reference from the issuer's public page, then
  send the same public request as the button with the fund ticker as its only
  argument. No deployment reference is pinned. The returned CSV must match the
  full holdings dialog's complete row count and every ticker, name and SEDOL.
  Its published date and dated filename must agree. Check the page before and
  after download and reject a changing date or membership. Retain the actual
  original CSV, its issuer notice and both date pages. A legacy dated issuer CSV
  link is still supported when the fund page publishes one.

Global X's current CSV has no date or fund header, so those independent page
bindings are required. An HTML denial, unsupported public action, truncated data,
unknown footer, missing full dialog or wrong fund cannot become membership.
Public action references stay out of source metadata and reports. The page and
CSV are decoded as data; scripts are never executed. The download uses no
authentication, private-session cookies or alternate provider. "Stock - Foreign"
is the issuer's security classification, including US ADRs, rather than proof of
the listing venue. Keep literal US-style stock tickers only, exclude foreign
ticker formats and non-equity security types with counts, and require verified
daily-history identity separately. No overseas-to-US substitution is made.

Other issuer routes are:

- [Roundhill OZEM](https://www.roundhillinvestments.com/etf/ozem/): the issuer's
  dated all-fund CSV, filtered to Account OZEM. Its published website subtracts
  one calendar day from the row Date. Both dates survive; the published date must
  agree with the filename. Only missing dated files use the issuer's bounded
  15-day fallback. Denial responses do not trigger another route.
- [Invesco TAN](https://www.invesco.com/us/en/financial-products/etfs/invesco-solar-etf.html):
  the public JSON used by its Complete Holdings CSV control. The fund identity,
  effective dates and full returned holding count must agree. USD fund valuation
  currency does not establish the listing's currency.
- [REX DRNZ](https://www.rexshares.com/drnz/): its native public CSV POST. The
  CSV has no date, so the adjacent holdings-section date is checked before and
  after download. Both original pages are retained. A missing or changing date
  leaves the source unavailable. The basket includes broad defense suppliers.

These three added sources use a conservative US-style equity subset: literal
stock-shaped ticker and a nine-character North American security identifier
starting with three digits; Invesco also requires local currency US Dollar.
Foreign and ambiguous identifiers, cash, money-market holdings and derivatives
are excluded with counts. This deliberately omits some otherwise routable foreign
companies. It does not claim that a ticker or identifier verifies an exchange;
daily price provenance must separately pass the US currency/calendar checks.
There are no overseas-to-US or ordinary-share-to-ADR substitutions. Original files
retain every issuer identity. Published dates, URLs, exclusions and scope notes
remain visible.

An optional added source failure does not break unrelated valid baskets. A prior
complete source for that same issuer is retained with its original date and a
visible refresh failure. Without one, the basket is unavailable. A required source
failure preserves the previous generated file, as before. A multi-fund basket is
never published from only the successful subset.

For a first build where some older issuer routes are unavailable, explicitly run
`bun scripts/build-themes.ts --allow-unavailable`. This applies the same visible
retain-or-unavailable policy to every source, allowing independent verified
baskets to be saved. It does not bypass a denial or publish a multi-fund basket
with missing fund membership. The ordinary command retains its required-source
all-or-nothing behavior.

## Calculation

`computeThemeStrength()` is pure. `buildThemeStrength()` reads only cached daily
histories, public membership and runtime Favorites. Neither imports acquisition,
account, quote, options or order code.

One settled session aligns every row. The latest session covering at least 80%
of distinct routed members is selected, including members with missing history
in that denominator. If none reaches that threshold, use the newest verified
settled date with at least 98% of the best coverage among the last 20 expected
sessions. This avoids both an old maximum pinning the view and a half-arrived
session advancing it. Partial coverage is warned and missing symbols remain in
the snapshot. Coverage and the latest settled US session are separate. The
capture command fails while its selected date lags that settled session.

Expected dates come from the desk's published US calendar for 2026–2028. Earlier
dates require verified benchmark session observations. No member-date intersection
can remove a missing session. Each required close needs positive price, complete
daily status, USD, regular session, known source, verified US calendar route and
one known adjustment basis across its window. Foreign calendar input is rejected.

The five parts are the 20-, 60- and 120-session price returns and percentage
distance from the 50- and 200-session simple averages. Returns require N + 1
complete expected sessions; averages require N. Inputs round to two decimals,
matching the original default formula. Only members with all five inputs enter
the one shared comparison cohort. Every incomplete or absent member remains
visible with reasons, null score and null rank; no neutral input or row-specific
reweighting is inserted.

Each part's percentile uses tied average positions on a 0–100 scale. A singleton
is 50. Their equal average rounds to two decimals. Final score ties break by
symbol; basket ties by stable basket key. Basket mean, median, member counts,
leaders and laggards use those complete scores. All five raw inputs and percentile
parts remain in the rows.

Breadth is independent of score completeness. For each of 10, 20, 50, 100 and 200
expected sessions, count closes strictly above the unrounded simple average among
members with the full verified window. Each percentage has its numerator,
eligible denominator and total basket membership, including unsupported Favorites.
An empty denominator yields no percentage, never zero percent.

## Capture

Preview actual cached coverage without member names or observation writes:

```sh
bun scripts/capture-theme-strength.ts --preview
```

Capture the actual selected settled session, or retry it without replacing the
original observation:

```sh
bun scripts/capture-theme-strength.ts
```

Capture adds one owner-only file per actual selected settled session beneath
`<dataDir>/theme-strength/observations/`. It retains the first observed membership,
formula/version, exact complete comparison cohort, expected dates, five inputs,
member/basket scores and ranks, source evidence and all breadth counts. Exclusive
atomic publication prevents a same-session rerun or concurrent capture from
rewriting history. A rerun returns the original observation and original time.
Weekend repeats do not create another session. Invalid existing history is refused,
never repaired or overwritten automatically. There is no backfill date option,
fabricated past membership, latest pointer, schedule or new service.

Restoring missing issuer memberships can change the complete comparison cohort.
Keep earlier observations intact. A same-session capture still returns its
original time and cohort; the restored cohort must not be described as a
comparable score or rank change against a different earlier cohort.

The existing `scripts/collect-bars.sh` calls this same command after an ordinary
completed full sweep, while retaining its collection lock. Only a no-argument
invocation ending in the collector's updated summary qualifies. Help, preview,
watchlist-only, explicit batches and backfills do not capture. A completed sweep
with new gaps retains its findings and exits zero; a crash, timeout or failed
sweep does not capture. The capture command selects its real cached session; the
wrapper never supplies or invents a date.

Capture has a separate five-minute timeout and owner-only private
`logs/collect-bars-theme-strength.log` and `.result` files. Its failure remains in
those files without changing the collector's exit status or final readable
summary. Repeating a session remains a no-op. This is a source hook in the
existing job, with no new schedule or service.

## Cached reads and observed changes

The `theme_strength` MCP tool and `GET /api/theme-strength` share the
`readThemeStrength()` projection. They read local storage only. They never
capture observations, refresh membership, acquire bars, read accounts or call a
provider. The HTTP route retains the dashboard's loopback, GET-only, redaction
and cache-only response boundaries.

Both interfaces accept these arguments:

| Argument | Meaning |
| --- | --- |
| `view` | `current` by default: the cached bars and membership recomputed now. `observed` selects immutable saved history. |
| `date` | Optional saved session in `YYYY-MM-DD` form, only with `view=observed`. Without it, use the latest saved observation. |
| `basket` | An exact key from basket summaries. Without it, page summaries; with it, page all members of that basket in saved membership order. |
| `offset` | Zero-based nonnegative whole number, default 0. |
| `limit` | Whole number 1–100; default 10 summaries or 50 members. |

Follow `nextOffset` until it is null. For observed member pages, echo the returned
`asOfDate` as `date` to keep every page on the same immutable observation. A
missing requested date never substitutes another observation. Current pages are
recomputed on each read and may change as local caches are repaired.

Every page reports its `basis`, session, capture time (null for current), history
coverage, method, calendar basis, settled-through date, warnings, pagination
counts and comparison status. Summary pages additionally carry the full expected
session dates and complete comparison cohort. Summaries retain membership scope,
source dates and exclusions, member/observed/ranked counts, score and rank,
leaders/laggards and all five breadth numerators, eligible denominators and total
membership. They omit member arrays. A member page carries only its selected
basket summary and full rows: identities, all five inputs and percentile parts,
rank, score, close, missing reasons and each average's eligibility/above status.
It does not duplicate the snapshot or the global rankings. No rows or cells are
silently truncated. The owning HTTP contract is [web/API.md](../web/API.md).

Only `view=observed` returns changes. Its comparison uses the selected saved
session and its immediate saved predecessor, showing both session dates and
capture times. A missing preceding expected trading session leaves changes
unavailable; weekends and exchange holidays do not require observations. It never
skips an incompatible intervening observation. Rank
improvement is prior rank minus current rank; score change is current score
minus prior score, rounded to two decimals. Positive means improvement. These
are observed differences, not a new score or a forecast. Tied scores retain the
formula's deterministic ranks.

The complete formula and exact global complete cohort must match. Each basket
also requires unchanged member identities and eligible ranked members. A basket
rank change additionally needs the same ranked basket set, with unchanged
membership and eligibility in every competing ranked basket. A basket's score
change can remain available while its rank change is withheld; `rankReason`
explains that separate gate. One observation, missing prior data, an unsupported
formula, incompatible membership or malformed history produces an explicit
reason and null changes. Stored rows, ranks, scores, percentiles, cohort, basket
aggregates and breadth counts are validated together. A broken file is never
silently skipped or repaired.

The current view is explicitly a mutable recomputation and never supplies
observed deltas. `versusLatestSaved` reports the latest saved date, both cohort
counts and any formula/cohort incompatibility. Matching those identities alone
does not establish that repaired cached values equal saved history. To inspect
observed changes, request `view=observed`; no current-versus-saved subtraction is
performed. Invalid history leaves current cached strength readable with an
explicit invalid-history state, while observed reads are unavailable.

## Dashboard

Today's existing Market / Themes and breadth block reads this cached API. It
defaults to current strength, ordered by basket mean-score rank, with every
configured slot retained. The selected settled session, close and scoring
coverage, fallback warnings, membership scope and source publication dates
remain visible. Broad fund proxies and desk-curated lists retain their labels.
Each of the five breadth windows shows its percentage, count above the average,
eligible count and total membership; an empty eligible set stays unavailable.

Choose Saved observations to read immutable values and their observed changes.
The optional date selects an exact saved session; a blank date selects the latest.
Subsequent summary and member pages echo the returned session. Score changes and
rank improvements come directly from the API, with both dates and separate
unavailable reasons when necessary. Positive rank improvement means movement
toward rank 1. The current cache's scored cohort and latest saved cohort are
displayed separately. A repaired cache with a different scored cohort does not
constitute observed acceleration against an earlier saved observation.

Explore all members loads 50 at a time, preserving unranked and unrouted entries.
Load next members continues until the API reports no remaining page; the visible
count distinguishes a partial list from a complete basket. Each member opens to
its score, global rank, close, all five raw inputs and percentile parts, all five
above-average states, membership evidence and actual missing-data reasons. These
labelled groups wrap on phones; no required columns are hidden. Summary reads
also exhaust pagination. Changing view or date discards the old selection and
ignores any late response. If the cached session, coverage or basket summary
changes during member paging, earlier rows are discarded and the view offers to
reload the selection. Current cache pages remain mutable reads, not a new saved
observation or a guarantee that unchanged aggregates imply unchanged inputs.

Loading, failed reads, missing membership, incomplete history and unavailable
comparisons have distinct text. Retry repeats only a cached GET. No refresh,
capture, acknowledgement, download, provider, account or trade action is added.
The bounded browser harness intercepts every asset and API request with synthetic
fixtures; it starts no server and reads no private installation data.

Targeted checks:

```sh
bun run test test/issuer-themes.test.ts test/globalx-public-holdings.test.ts test/theme-strength.test.ts test/theme-strength-membership.test.ts test/theme-strength-sources.test.ts test/theme-strength-observations.test.ts
bun run test test/theme-strength-history.test.ts test/theme-strength-read.test.ts test/theme-strength-transport.test.ts test/theme-strength-collector.test.ts
bun run test test/theme-strength-dashboard.test.ts test/web-coverage.test.ts
bun run typecheck
```

For isolated visual checks, run `bun test/fixtures/theme-strength-browser.mjs`
with three explicit arguments: a proof output directory, an installed
`playwright-core` module path, and a Chromium executable path. For example:

```sh
bun test/fixtures/theme-strength-browser.mjs /tmp/themes-proof /path/to/playwright-core/index.mjs /path/to/chromium
```

The harness checks 320, 390 and 1440 pixel widths and saves synthetic screenshots
and results. It discovers no owner-specific paths and does not override HOME.

# Breadth regime samples

Call the existing `event_study` MCP tool:

```json
{"preset":"breadth_regime","breadthMaxPct":30,"spyHighWithinPct":3}
```

This selects every observed session when the desk themed universe's fraction above its
50-session average is at or below 30%, while SPY closes within 3% below its rolling
252-session daily high. The 30% default is a sample selector, not a trading rule.
Omit `spyHighWithinPct` for breadth alone. `spySma50WithinPct` optionally selects SPY's
absolute percentage distance from its 50-session average; both filters apply if supplied.
Percentages are inclusive, range 0–100, and are accepted only with this preset.
`from`/`to` select event dates without clipping future return windows or earlier indicator
history. An event is observed at the close; returns start at that same close.

Outcomes default to SPY, RSP, IWM and TLT. Optional `symbols` changes the outcome instruments,
not the breadth basket. The basket always matches `market`: deduplicated current theme
memberships, excluding underscore groups and `inverse`. Local full histories supply older
windows; no provider refresh, broker call or data credits are used.
Each selected session requires complete 50-session windows for at least 95% of that
basket, the same minimum as `market`. Undercovered days are unavailable and cannot
be selected as washouts. Coverage reports the minimum explicitly.

`instruments[]` replaces the pooled top-level `horizons` for this preset. Each instrument
contains `eventDays`, `consecutiveClusters`, `breadthDenominator` (sample min/max), event-date
`from`/`to`, and `horizons` for 5, 20 and 60 benchmark sessions. Each horizon has the existing
raw/benchmark-relative count, median, mean, positive share (`hitRatePct`), p10/p90, complete
and incomplete window counts, date range, unavailable reasons and overlap counts. Relative
returns are differences in percentage points. `fullForwardClusters` counts consecutive
qualifying runs represented by the complete observations at that horizon.

`bySpySma50[]` repeats the same statistics for `below`, `at_or_above` and `unavailable`.
Equality is not below. No missing average is inferred. Runs are consecutive qualifying
benchmark sessions and are evaluated before date filters, so a first selected day may have
an earlier `clusterStart`. All qualifying days remain: these counts are not independent
trials. Overlapping forward intervals are separately counted, even across different runs.

`sample.events` counts instrument/day observations; `sample.eventDays` counts unique days.
`coverage.breadthRegime` reports full calendar and breadth/evaluable periods, universe size,
eligible-denominator min/max/latest, and latest dated breadth and SPY indicator values.
`limits` includes actual benchmark/instrument/SPY history and member-history size bounds.
`detail:true` adds all member history ranges and paged cases with dated breadth numerators,
denominators, SPY values, below-average status and `clusterStart`. Paging leaves statistics
unchanged. Empty samples retain zero counts and null statistics.

A member's SMA50 requires every named benchmark-session close, including the current close;
a gap excludes that member from that date's denominator. Thresholds compare the unrounded
count ratio. SPY's SMA50 also requires all 50 closes. The high filter requires all 252 dated
reported daily highs; closing prices do not replace absent highs. Instruments require every
close in the full forward window on the same calendar. No dates are filled or compressed
for a missing instrument session.

The universe is today's membership restated historically, with possible survivorship bias
and changing eligible denominators, not an exchange-wide historical board. Available bars
and observed benchmark dates define the period; a missing benchmark date cannot establish
an exchange session. Returns use stored prices without adding dividends, FX or independently
verified corporate-action adjustments. No scores or market verdicts are produced.

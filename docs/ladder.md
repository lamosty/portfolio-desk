# The standing ladder

The read-only `ladder` tool ranks the current uses of the covered account's money. Research notes supply every expected return and exit or scenario loss; code only stores, dates, compares and sorts them. A line is evidence for a comparison, never permission to trade or an order.

## Research inputs

A writer saves an optional `ladderView` on `write_note`:

```json
{
  "symbol": "SYNTA",
  "expectedReturnPct": 6,
  "returnParts": [
    { "label": "profit growth, 14% next year on dated estimates", "pct": 14, "basis": "adjusted" },
    { "label": "multiple from 26 to 25.54 times profit, about 2 percentage points of drag", "pct": -2, "basis": "adjusted" },
    { "label": "25%: orders slip and shares fall to 82", "pct": -6, "basis": "scenario" }
  ],
  "horizon": "2032-04-12",
  "lossAtExitPct": 18,
  "lossKind": "scenario",
  "lossPrice": 82,
  "evidenceDate": "2031-04-12"
}
```

The return is the expected percentage change to the horizon. It may be negative. New views require 1 to 6 `returnParts`, each with a nonempty single-line `label` of at most 100 characters naming a driver and its input, a finite `pct` contribution and a `basis`: `reported` or `adjusted` earnings, `sales`, `model`, or `scenario` for a probability-weighted or stress case. Their sum must reproduce `expectedReturnPct` within 0.5 percentage points. Explain the dated inputs and calculation in the note; code checks the sum and the like-for-like rules below, not the forecast.

So that every line compares like with like, `write_note` refuses a view when:

- a sales-growth part has no margin part and multiple part beside it;
- a multiple part adds more than 10 percentage points (a negative multiple part has no limit);
- its earnings parts mix `reported` and `adjusted` (dividend, buyback and dilution parts carry no earnings measure and are left out).

A sales-growth part is one with basis `sales`. Margin and multiple parts have no basis of their own and are recognised by label words: `margin`; `multiple`, `valuation`, `rerating`, `P/E`, `EV/sales`, `equity-to-sales`, `peer gap`, or a figure such as “20 times $6.00” or “3x 2027 sales”. When a label names several, the earliest word decides.

The loss is a positive percentage of that line's capital, with no 100% ceiling for instruments that can lose more. New views require `lossKind`: `exit` means an actionable price exit, while `scenario` means a stress case with no stop and potentially greater losses. Optional positive `lossPrice` names that exit or scenario price. A scenario is shown as a loss in a fall to that price, “a scenario, not a cap”; even exits can gap. Dates must be real calendar dates and the horizon cannot precede the evidence date. `CASH` identifies the free-cash view. No return or hurdle symbol is supplied by public defaults.

To withdraw an earlier estimate that no longer holds, save `ladderView` as `{ "symbol": "SYNTA", "status": "withdrawn", "reason": "..." }` with a one-line reason of at most 200 characters and no numbers; leaving the field out withdraws nothing. While a withdrawal is the newest view, the line is unranked as “Estimate withdrawn on <date>: <reason>” and never falls back to the earlier number, until a later numeric view ranks it again.

Older views remain readable without the new fields: they show “return basis missing” and an unlabelled loss, and parts without `basis` are read by label. New writes require the fields even when updating an older note's metadata.

The newest saved note for each symbol supplies its view. Its state is `checked` when it is the check note of an idea family or Book step with a valid independent review and an agree verdict. A valid disagree verdict gives `disagrees`; absent or invalid review evidence gives `unreviewed`. Independent conflicting verdicts on the same note retain disagreement. A missing view gives `no view`. Standing holds can have checked evidence even when no trade call requires a gate. A newer unreviewed view does not inherit an older note's checked state.

## Lines and comparisons

There is one holding line per share or fund symbol, one option line per underlying, separate sold-put lines per underlying, one line for each open symbol-bearing Book step (`next`, `gate`, `waiting`), and one cash line. Plan weights are proposed sizes, not current positions. Missing account coverage or exchange rates remains visible.

Weights use the last saved, account-scoped reading. Shares and ordinary options use absolute marked values converted to base currency. Sold puts use gross contractual collateral, from the same pure `putCollateral` function as the first page. Free cash is that saved gross cash minus the money behind sold puts; the cash line also shows gross cash. When collateral cannot be established, cash falls back to gross with an explicit flag and affected sold-put weights stay unknown. Long puts do not automatically release collateral. Free cash describes current money, before proposed Book steps.

Per-year return compounds the horizon return: `((1 + expectedReturnPct / 100) ^ (365 / max(horizon − evidenceDate in days, 30)) − 1) × 100`. A horizon loss beyond the whole stake stays straight-line. Every line shows `horizonReturnPct` and `horizon` beside `perYearPct`. The tool retains the view, return parts, loss kind and the labelled loss as a share of the portfolio (`weightPct × lossAtExitPct / 100`). Annualizing a short horizon is a comparison convention, not a repeatable forecast.

A line is ranked only when its view has a downside part: a part with basis `scenario`. A view without one is a point forecast; it is listed as “Not yet checked” with no rank and no hurdle comparison. The cash line is exempt, because its return is a known rate rather than a forecast; the refusal rules still apply to it. Saved views without basis tags count as point forecasts when they have no parts, or when a part's label takes its number from consensus, a data provider's estimates or a model (`consensus`, `estimates`, `analyst`, `model`, `FactSet`, `MarketScreener`, `Finanzen`, `BusinessQuant`, `Finviz`, `Superworth`, `Trefis`, `LSEG`) and no part weighs odds (“40%: …”, “Bull 25%: …”, “55% x +25%”, “20% chance”, “40% weight”). A saved view that breaks a write rule is listed “Refused” with its reason, and a saved multiple part above 10 points is clipped to 10, its total lowered by the same amount, with a `capped` note on the line.

The order is: ranked fresh lines from highest to lowest per-year return, then ranked stale lines the same way, then unranked views with their reason, then lines without views. Unreviewed and disagreeing views retain their visible state; rank alone does not clear those flags.

Configure `ladder.hurdleSymbol` in the private `<dataDir>/desk.config.json`. Its newest note establishes the hurdle even if the instrument is not held, and its per-year number stays the hurdle even when its own view is unranked, which the hurdle reports. Every ranked line has a strict per-year comparison with the hurdle; ties do not beat it. An absent hurdle view produces unknown comparisons. The hurdle also retains its review and stale state.

The bottom rung is the lowest-ranked fresh current holding, option or sold-put line, excluding unranked lines, proposed steps and cash. Only when no such line is fresh does it fall back to the lowest-ranked stale one. Its funding-source comparison does not propose or authorize selling it. For a share line, the oldest still-held FIFO lot's one-year anniversary is shown as `taxDate`. Recorded sells consume the oldest buys, including partial lots. Quantity reconciliation, account scope, coverage gaps or missing openings can make the date unknown. Options have an unknown tax date. This is a holding-period date, not a finding that a sale qualifies for a tax exemption.

A view is stale when its evidence predates the latest past issuer-confirmed results date or provider historical results date in cached evidence. Unreported provider estimates and future dates do not establish past results. Issuer overrides replace provider dates for the same fiscal period. Missing history is flagged; no refresh is attempted.

## Surfaces and backfill

`ladder` returns lines, hurdle, bottom rung, cash measures, flags and counts. `whats_new` retains a compact summary of the top ranked rung, hurdle, bottom rung and tax date, and stale/no-view/unranked counts within its overall character budget. Its top and hurdle views retain the per-year and horizon returns, the return basis and labelled loss. A `log_idea` answer whose family's check note has a view adds that basis and loss with comparisons against the hurdle and bottom rung; an unranked view gives its reason and no comparison, and missing comparators stay unknown.

All ladder reads run inside `withCachedData`, using saved accounts, trade records, notes, the Book and earnings caches. They make no live broker or provider calls and write no research or Book data. See [checks before results](results-prep.md) for standing-check backfill and its durable pair state.

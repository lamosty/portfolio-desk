# Weekly bitcoin band rule

An optional weekly rule beside a standing plan: the plan's table sets the buying, and
the band rule adds sales and buybacks. It prints reminders for the owner to act on;
this script never submits an order or creates a price alarm.

`bun scripts/btc-band-rule.ts` is the weekly entry point. Schedule it once a week, on any
day after the fitted Sunday has closed in UTC. The private ledger records the start date
and the sale cash.

## Setting the steps

The desk has no built-in lines or slice sizes, and the script stops until you set your own
under `btcBandRule` in the private `desk.config.json`. This example is invented to show the
shape. It isn't a recommendation and has not been tested on history:

```json
{
  "btcBandRule": {
    "sales": [{ "percentile": 75, "fraction": 0.05 }, { "percentile": 95, "fraction": 0.1 }],
    "buybacks": [{ "percentile": 25, "fraction": 0.25 }, { "percentile": 5, "fraction": 0.5 }]
  }
}
```

Each percentile is a whole number from 1 to 99 used once, and every buyback line lies below
every sale line. A sale fraction is a share of the bitcoin held; a buyback fraction is a
share of the sale cash left. `buybacks` may be empty. The standing plan's `instruments` name
the product or products the rule covers.

## Fit and signal

Coin Metrics' free community API supplies every PriceUSD daily close from
18 July 2010 through the latest completed Sunday. Its midnight timestamp labels
that day's UTC end-of-day observation. Missing dates, invalid prices, failed
requests and an unavailable Sunday close stop the run rather than reuse old data.

The fit is linear quantile regression of log10 dollar closes on log10 days since
3 January 2009, with an intercept. HiGHS WebAssembly solves independent linear
programs, one for each configured line, and checks their primal and
dual objectives. There is no sorting or repair of fitted crossings. The live fit
is unweighted; the calculation function also accepts aligned, nonnegative weights.
At least four years of history are required.

The highest strictly crossed sale line sets the slice. In the example above, a Sunday close
above the 75th line proposes selling 5% of the bitcoin, and one above the 95th line 10%.
Otherwise, positive sale cash buys back at the lowest line the close is strictly below: a
quarter of it below the 25th, half of it below the 5th. A log-price residual within 1e-9
counts as equality, so a close exactly on a line has not crossed it. The unit tests check
this arithmetic on synthetic data. They are not a historical test of any steps, and steps
chosen with the whole price history in view will look better on it than they did in advance.

## Holdings and sale cash

The newest saved account reading at most three days old, else the end-of-day
statement at most four calendar days old, supplies holdings, marks, exchange rates
and portfolio value. With neither, notices are blocked and the run records a
waiting status with exit zero. An absent configured product has zero holdings.
No broker connection or paid market-data request is made.

Sales use lot dates, oldest first across everything the plan covers. Only
lots with the same opening date split proportionally. Whole-unit allocations
round down. The account reading's native lots are preferred; otherwise the latest
Flex open-position lots supply the broker's holding-period dates.
If a Flex lot total differs from the current holding by at most 10% of that
holding, excess units become the newest lot at the reading date and a shortfall
reduces the oldest lots. Larger differences stop sale sizing. The private history
records that reconciliation; the notice reports the selected units and how many
are past the one-year mark. This is a count of holding age, not a tax assessment.

Each notice is a pending private ledger entry. Matching sells within the five
weekdays starting with the notice day credit the smaller of their actual value
and the proposed slice. Matching buys debit only net additions beyond that week's
normal standing-plan amount, capped at the proposed buyback. Execution-day broker
exchange rates convert values into the account's base currency. The same execution
cannot match two overlapping notices. Partial matches apply only their incremental
change. An unmatched entry lapses only when the trade record covers the whole
window; missing coverage leaves it pending.

## Private display names and files

The private `btc-band-rule.config.json` supplies the fund wording and readable
listing names. For example, an entirely fictional configuration is:

```json
{
  "products": {"AAA": "the fictional bitcoin fund (AAA)"},
  "listings": {"VENUE-A": "First Exchange"}
}
```

Actual symbols, listing identities, holdings and amounts belong only in private
configuration and saved readings. A missing fund name or readable listing name
stops a notice; raw listing codes never become notice wording. Buybacks aggregate
units of the same named fund and leave the listing choice to the owner.

Files under the private data directory's `btc-band-rule/` are:

| File | Purpose |
| --- | --- |
| `daily.json` | Refreshed free daily closes and source date |
| `fit.json` | Current fit Sunday, Sunday close and the exact lines |
| `history.json` | One retained row per fit Sunday, including lot reconciliation when needed |
| `current.json` | Latest weekly action, delivery state and valuation date |
| `ledger.json` | Base-currency sale cash and pending or settled execution matches |
| `run.lock` | Records the run's process; only a proven-dead owner is replaced, and the saved run status says so; a live or unreadable owner blocks the run |
| `run.guard` | Kernel lock held for the run, including replacement of a dead owner's lock; released automatically on process death and never removed |

The leaders list no longer reads only `daily.json`, which is refreshed once a week: the
morning leaders late run keeps its own uncached copy in `leaders/bitcoin-daily.json`, and
the list uses whichever of the two files ends later. The band rule still reads only its own.

State files use mode 0600. A fit and history row are saved even when nothing fires
or the account is too old to send. No-action weeks send nothing. Cash is converted
to a share of the dated portfolio before it reaches the standing-plan response
or page; the private base-currency balance is never included there.

## Delivery and checking

An action reserves its Sunday durably before invoking the existing private
scheduled Telegram sender. The same text is saved as a background desk note with
job `btc-band-rule`. Rerunning a sent Sunday sends nothing. A failed or uncertain
attempt is never retried automatically, because Telegram has no idempotency key.
Recovering a dead owner's run lock does not clear or bypass that notice record.
The CLI records the unresolved delivery with exit zero so an agent can inspect the sender's saved record. A crash or inability to save the run status still exits nonzero.

`bun scripts/btc-band-rule.ts --dry-run` refreshes and fits real data and prints
any notice without writing rule state, notes or sending Telegram. For review,
`--simulate-close <dollars>` and `--simulate-sale-cash-pct <percent>` alter only the
signal after fitting. `--history <file.json>` can use a private retained close
series. Every override requires `--dry-run`.

Tests use synthetic data. Installation verification should compare fitted dollar lines
against its retained reference series; that evidence is separate from the algorithm contract.

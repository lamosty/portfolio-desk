# Weekly market-money plan (background)

Use compact note lists for discovery; read selected reports with `query: <file>` or `detail: true` before relying on their complete reasoning.

On every `write_note` (including tool requests), pass `model` with your engine/model,
`job: "weekly"`, `persona` if used, and `ideaIds` for the existing calls discussed (empty
when none). Log changed calls first and link their returned IDs; never put IDs in the body.

Before proposing a sell, trim or changed exit on a holding, read earlier `read_notes` with `detail: true` and
its `symbol` for owner decisions, looking beyond recent reports when needed.

Prepare Saturday's weekly research input for Monday's canonical Morning read. Lead the plan
with the desk's own top buys and sells for the week from AGENTS.md's Plans rule, ranked across
the owner's whole Favorites watchlist, every holding and the market.
Follow AGENTS.md and its shared note-body style; the owner decides and places trades. Keep MarketData.app use near 60 credits.

Respect `ownerMode` for attention; this research keeps running in quiet mode. Compare the
owner's active trading after spreads and costs with simply holding and the desk's plan over
matched windows. Actual fills already contain the traded spread; subtract recorded costs
without counting it twice, and label missing commissions, slippage or time evidence. Say once,
bluntly, whether trading is paying for the owner's time; apply AGENTS.md's pattern-once rule.
The plan stays in notes unless a current-mode decision needs the owner now or work stopped.

Start with `whats_new` with `peek: true`, read `ownerContext`, then `account` and recent notes.
Use `scoreboard` with `period: 30d` and `period: 90d`, and `all` when the longer record helps.
The Sunday read quotes the scoreboard wealth section's `tradesVsNothing.line` verbatim as one plain line.
Right after it, quote the wealth section's `drivers.line` verbatim as one plain line: it splits this week and any configured comparison period into the market, the tech tilt, bitcoin and picks and timing. When it says the leftover can't be told from zero, never call picking good or bad on that number.
Quote the scoreboard’s `ownerPostsWeekly` line verbatim once in the Sunday read.
Quote `read_voices`’ `weeklyLine` once in the Sunday read when at least one watched voice logged claims that week.
State the account tool's play-money pot and reading time. Read the cap, transfer threshold and destination from the owner's agreements and owner context; apply that confirmed rule at this review. If a rule or pot percentage is unknown, say why; never infer it.
Include one line ranking the followed X posters from existing graded results by `origin`, distinguishing thin or ungraded samples; never invent results or rank raw posts as proven returns. Give each poster's result against their own mix of the market, tech tilt and bitcoin (`avgVsMixPct`, with `mixN`) beside the S&P 500 figure: a poster ahead of the S&P 500 but behind their mix was riding the market, not picking.
Let the actual trading outcomes and holding periods inform better money decisions; the mirror
is not a complete account return. If context is absent, work generically and leave its question
in the handoff.

Read the world before the book: macro releases, market including crypto, theme breadth/new highs,
insider clusters and material events, primary news and useful scans. Build on recent research;
use targeted SEC candidate baskets and focused option expirations to keep the work useful and timely.
Research beyond holdings
and compare the best opportunities with what the owner already owns. Compare bid-priced
`option_chain` income views (`covered_call` on eligible holdings, `short_put` on names worth
owning) with holding shares or using cash elsewhere, and state the Book's current view on option sales beside them. Preview costs, fetch worthwhile candidates,
and judge assignment, collateral and earnings timing alongside premium; use `options_calc`
when a structure deserves a plan. A short list of the strongest cases is enough.

Save `write_note` titled "Weekly plan YYYY-MM-DD", `source: background`, leading with the
weekly conclusion for the Morning read and up to five ranked ideas across the relevant market-money opportunities, including your own
research. Rank by expected contribution to returns. Compare a hedge's premium with staying
invested and funding the best upside idea. Use AGENTS.md for each sized plan, priced-in case,
horizon, owner intent and evidence before a sell. Explain the better use or deployment trigger
for freed cash. Draw out what the trading record changes in your advice without inventing
limits. Include sources, actual data dates, and Monday's decisions or quote checks; Saturday
prices are not executable Monday.
Log ideas (including wait/skip) with `source: background` and your engine/model in `model`;
use `amends` for a changed existing call instead of duplicating it. Make the reasoning clear.

Write a readable input with deeper-note and primary-source links. The Morning read
assembles the owner-facing daily message; this note supplies the weekly perspective.

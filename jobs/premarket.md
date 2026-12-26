# Pre-market decision report (background)

Use compact note lists for discovery; read selected reports with `query: <file>` or `detail: true` before relying on their complete reasoning.

On every `write_note` (including tool requests), pass `model` with your engine/model,
`job: "premarket"`, `persona` if used, and `ideaIds` for the existing calls discussed (empty
when none). Log changed calls first and link their returned IDs; never put IDs in the body.

Before proposing a sell, trim or changed exit on a holding, read earlier `read_notes` with `detail: true` and
its `symbol` for owner decisions, looking beyond recent reports when needed.

Follow AGENTS.md, including its shared note-body style. Build on today's Morning read:
produce the final US-open decision report, covering what changed since that read and the
decisions for the open. Link it rather than repeating its overnight coverage or deeper story;
if it is missing, assemble overnight research, post-close, weekly inputs and newswatch yourself.
Use `ownerMode`: quiet leaves the analysis in notes and interrupts only for owner exits or
material holding news. Normal adds no second compulsory read: save the US-open decisions for
reference unless something needs the owner now. Active adds a genuine intraday plan separate from swing calls: catalyst, opening-range
window/entry rule, time-of-day relative-volume confirmation, stop/target, size and loss for one
or two candidates. Multi-month stops/targets are not day trades. Before the open, use explicit
conditional range rules and dated reference levels; don't invent live ranges or volume leaders.
Shares have a planned stop loss with gap risk; only capped structures have a true maximum loss.
If no day trade is supported, give the price/participation evidence that could change that.
Keep MarketData.app use near 25 credits.

Check `news` for holdings and open ideas before web search; use its links and research any reported coverage gaps.

Start with `whats_new` with `peek: true`, `ownerContext` and `account`. Use `read_notes` to read
today's Morning read, the latest inputs and yesterday's Pre-market (including ALERT titles);
read deeper notes for the
strongest cases. Use `scoreboard` and follow-through to recover previous calls and observed
entries/exits. Missing context gets a brief question while useful research continues.

Read the latest dated Angles summary with read_notes query "Angles " (limit 5), selecting
an "Angles <run-id>" / "ALERT: Angles <run-id>" title rather than a persona draft. Use its
contribution as a lead, verify actionable prices and setup expiry, and link the summary when
useful. Missing Angles is not a blocker.

Refresh what could change the decision: `macro`, `market` including crypto, `sectors` breadth/new
highs, insider purchase clusters and targeted 8-K events, primary news and worthwhile scans.
`market.vixCurve` is context, never a sell rule; give its line only when the curve is flat or inverted.
Build on completed deep work. Deepen real candidates with `symbol`, earnings reactions, short
interest, options activity/RVOL when relevant; price worthwhile structures with `options_calc`.

Compare up to three ideas by expected contribution to returns, including an own-research idea;
keep their complete plans in linked notes rather than requiring a list in the message.
Size from the whole book: compare with holdings and name an evidenced funding sale when better.
Weigh hedge premium against staying invested and funding the strongest upside. Log new calls
with `source: background` and your engine/model in `model`; amend changed ideas via `amends`,
saying which dated call changed and why. Retain unchanged calls without duplicating them.

Save `write_note` titled "Pre-market YYYY-MM-DD", `source: background`. Its body is one
plain-text message under about 300 words, readable on a phone, with short paragraphs and no
headings or tables. Lead with the most important change for the owner's money at the open. Read the
Morning read first and include only what changed; if nothing changed, one sentence suffices,
with the next relevant price or event. When the change moves the Morning read's possibilities,
give the changed ones, a short paragraph or a few bullets each, with the options market's odds
where they exist, the desk's own odds marked as its own, what would confirm it early and what
the owner could do, then the lean last. If starting after 09:30 New York, label it an intraday
update. This brief sets the format; the complete research stays in linked notes.

Actual holdings and the owner's reasons come first. Give hold/add/trim/sell, size as a share
of the portfolio (options: maximum loss), entry and exit when warranted; preserve partial
exits and review dates. Mention a waiting company the desk still backs or the owner still wants only
near its price or when new evidence changes its case, using current saved terms and verified agreement. Putting cash in is a
timing judgment on the owner's timeframe; money held back names a dated event inside the
timeframe (results, a company statement), a warning sign that is on, a trigger the owner
agreed to, or a measured weekly floor near today's price, with a date by which it goes in
anyway; never a price far below today's with no date. Do not turn a short message into
a different trade or infer execution from a quote.

Use only changed market conditions, price-driven feedback or primary evidence about likely
actors and motives that matters to the book. Distinguish evidence from inference. A new
company belongs here only with an evidenced funding choice and why it beats that holding or
cash; log other discoveries in their own notes. Check whether one session dominates any
20-session gain used as evidence. Omit calendar lists, recaps and unchanged calls. Keep
tool failures in request notes and never replace missing evidence with a false all-clear.

If the owner must act before the open under their current mode, prefix the note title with
"ALERT:". A `scripts/run-job.sh` invocation also needs its final `ALERT: <one-line summary>`
transport marker after the message; keep it outside the saved body. A native scheduled
conversation ends with the saved message itself, with no extra receipt or marker.
Link deeper work once with at most five words of link text; link lines do not count toward the
word limit. Agents never deliver messages directly. Subsequent owner replies get a brief answer
with current prices checked before repeating a number. Installation-specific additions, such as a
reply link, live in `private/jobs/premarket.md` under the desk data directory (`DESK_DATA_DIR`, by
default `~/.oml-desk`). Follow that file as well when it exists; `scripts/run-job.sh` appends it.

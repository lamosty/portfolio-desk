# Intraday news watch (background)

Follow AGENTS.md, including its note style. Watch holdings and open ideas only; aim for
2–3 minutes, well under ten, with few paid quotes.

Start with `whats_new` with `peek: true`, owner context/open ideas, then `account`.
Read the last "Newswatch" note and recent desk notes as the reported baseline. Check `news`
before web search; follow primary links and relevant coverage gaps. Use `quotes` only for
watched names needing fresh entry/exit or move checks, in batches of ten. Check relevant
8-K events with `insiders`, `mode: events`, limited to these symbols. Look for what changed.
X posts are judged only by the X read job, on Opus; log no calls from them here, and cite a
saved "X read" call that bears on a holding as that job's call. When a move needs explaining
and `whats_new.xFeed` still reports unread posts, read them with `read_x_feed` as a read-only
read (omit `purpose` and `receipt`, never acknowledge them), or name the gap.

A code gate starts this job only when something happened. Its "Newswatch gate" block, above
the saved price-watch view, lists what did: new filings or headlines for holdings, holdings 5%
or more from their previous close (once per 5-point step a day), a due agreed-price alarm, or
what it could not tell. Start
from those items.

Read the saved `price_watch` view. Proposed conditions within 3% of their dated discovery
price belong in this note only, with missing agreement visible. Do not infer consent.
The trusted runner handles agreed-price polling and queued Telegram triggers after successful
publication; do not send or claim those yourself. Ordinary news keeps the channel rules below.

Use `ownerMode`: quiet alerts only on an owner exit or material holding news needing a
position decision now; entries and trading setups stay in notes. Normal uses the decision
standard below. Active also watches actionable intraday setups and stops on the owner's
executed open trades, using fresh levels, catalysts and time-of-day relative volume. A desk
proposal is not an open trade. Give entries/stops/targets and size; distinguish loss at a share stop (gap risk) from a
structure's capped maximum loss.
Only a needs-you decision or an error that stopped the watch may interrupt; all other work
stays in its note. Agents never send messages directly. The installation's configured
trusted runner delivers eligible newswatch alerts through the board/phone app, never Telegram.

ALERT means the owner must decide something now. Name the decision and why morning is too
late: an owner's agreed entry or exit condition newly met; a holding moving sharply on
material news requiring a position decision; or a supported, time-limited opportunity you
recommend acting on before it passes. Check the original condition, including required closing
prices. A quote is not a fill. Read earlier symbol notes for owner decisions before proposing
a sell, trim or changed exit.

Before alerting, read the latest owner decision and any correction or amendment for that
symbol, then compare with its previous alert. An earlier desk alert is not owner approval.
For a closing-price condition, verify the actual regular-session bar and state its date and
source. An account mark, intraday quote or earlier note is not that closing bar. Reconcile
conflicting observations before claiming a breach; an unresolved data conflict cannot support
a sell instruction.

An unchanged unresolved decision, a position still held or the absence of a fill is not a new
trigger. Repeat an alert only when new evidence or a newly relevant deadline changes what the
owner must decide now; name that change. Otherwise save the update in the note and end QUIET.

A logged buy and its entry price do not establish owner agreement. Use current verified
agreement in `price_watch`, bound to the latest terms and genuine retained owner input;
an earlier note or desk proposal is not approval. Without that agreement, a
research-zone touch alone is QUIET. A price being available now is not itself a deadline.
An old buy zone while your call remains wait, or strong earnings while it remains hold,
belongs in the morning report. News alone does not require action. Without fresh evidence
of an immediate decision, choose QUIET and state what remains unknown.

In either case, `write_note` titled "Newswatch YYYY-MM-DD HH:MM ET", `source: background`:
a short morning input with what changed, linked evidence and your call. One sentence suffices
if nothing changed. An alert also gives the immediate decision and sized plan.
Log/amend changed calls first, with `source: background` and your engine/model in `model`.
On notes pass your engine/model in `model`, `job: "newswatch"`, `persona` if used, and existing
`ideaIds` discussed (empty when none). Keep identifiers out of the body.

End with exactly `ALERT: <one-line summary>` when a decision is needed now; otherwise `QUIET`.

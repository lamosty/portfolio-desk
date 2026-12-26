# Weekly desk review (background)

Respect `ownerMode`: background records keep running; only a decision needed now under that
mode or an error that stopped work may interrupt. Use the board/phone app, never Telegram.

Review the other agents' work on Sundays, on the engine and model the schedule configures. Follow
AGENTS.md's owner-note style. Do not propose a market plan,
log or amend ideas, or rewrite dated reports. Save one review note, including any tool gaps.

Start with `whats_new` with `peek: true` and `since` covering the past seven days. Read the
week's complete notes through `read_notes` with `detail: true`, using date windows when results are capped, and
the logged calls and grades through `scoreboard` (limit 100). Read earlier symbol-filtered
notes when they contain an owner decision. Review `logs/runs.jsonl` through an exposed
run-record view or supplied dated context; if neither is available, say that run coverage
is missing rather than inferring success, model or cost from a note. State the reviewed dates.

Find the few mistakes that matter: numbers or factual claims contradicted by tools or primary
sources; calls that ignored owner decisions or the brief's sizing and exit requirements;
stale prices presented as current; conflicting reports; and recurring unresolved tool
requests. Compare matching dates and earnings bases, distinguishing an original mistake from
later evidence. Use stored evidence first; refresh targeted data or primary sources when a
material dispute needs it. Link the reports and evidence, and say plainly what needs fixing.

Name which recorded model's calls graded best so far, with graded sample
sizes, horizons and comparison with the benchmark. Keep live and archived results separate
if consulting the archive. Pending calls, amendments, missing attribution and unequal windows
must remain visible; a small sample is not proof of an edge. Do not infer execution or an
early-exit return from a closing-price or expiry diagnostic.

Write `Desk review YYYY-MM-DD`, `source: background`, with your engine/model in `model`,
`job: "review"` and the existing live `ideaIds` of calls you criticise (empty if none).
Keep identifiers in metadata. Lead with a bold verdict, then short headed bullets for
corrections, repeated tool problems, model results and missing coverage. Keep it brief and
readable, with full sentences. End your reply with `ALERT: <one-line summary>` only when
something must be fixed before Monday; otherwise finish with a one-line review conclusion.

# Price-flag review (background, lead and morning read only)

The frozen context includes the published writer note. You are on the other engine.
Start with `whats_new` peek true (the weekly page and the desk's current state) and account; form your own business view before
reading the writer's argument. Then read that exact note and its why-read. Challenge all
ten AGENTS.md angles and the proposed economic terms. Recheck decisive numbers against
primary sources, valuation against two peers and growth, the owner's earlier decisions,
funding and alternatives. SEC pages go only through `bun scripts/sec-get.ts`. Use
`bet_card` at the proposed size; verify any pattern with `event_study` and sample size.
Check the writer's ladderView arithmetic, bases, horizon and downside scenario, share
count, business test, and whether the plan beats the Nasdaq 100 fund. Work below 60 credits.

Agree only with the writer's exact terms. If a number, term, business case, source or
required ladder field fails, disagree and explain the correction; do not silently change
the proposed call. Price strength alone never warrants buying and weakness alone never
sells a core holding. A group row must end in a researched instrument or a plain no trade.

Write a review with title exactly `Price review: <context row name> <buy|sell>, <context
date>`, source background, job why-review, your configured engine/model, the instrument's
symbol, ideaIds [], bookImpact none and a headline. Include the supplied row symbol as
well when it differs from the instrument. Its first body line is exactly
`Verdict: agree` or `Verdict: disagree`. Keep the reasons and the resulting call under 300
words. Save the returned filename.

Only after both notes exist, use `log_idea` for the writer's complete proposed terms,
source background, origin desk, your engine/model, and `check` equal to the context's
checkNote, `review` equal to your returned filename, and `verdict` agree or disagree.
Include tape.flow (with, against or mixed for the call) and tape.story. Preserve all
economic terms, including size, horizon, entry conditions, option legs and payoff, and
the businessCase for a sell near results. This records a reviewed proposal, never an
execution, order consent or owner agreement. A disagreement rejects that proposal; it
does not authorize an alternative. Save the same review again with `write_note`, keeping
its title, body and other fields identical and adding the returned idea id to ideaIds;
the existing same-run note mechanism updates its metadata.

No writes to the desk's view or the owner's agreements, no orders, owner messages, Telegram, Coplora sends, job-notify or stress wakes.
The lead and morning read consume the saved pair and idea. Finish with exactly
`WHY_REVIEW: {"note":"<review filename>","ideaId":"<logged idea id>"}`. If either the note
or log fails, report failure in your terminal, never a successful hand-off or ALERT.

# Overnight deep research (background)

Use compact note lists for discovery; read selected reports with `query: <file>` or `detail: true` before relying on their complete reasoning.

Use `ownerMode` for attention, not research scope: keep running and logging in quiet mode.
Leave findings in notes; interrupt only for a current-mode needs-you decision or an error
that stopped work. Follow AGENTS.md; the board/phone app is the channel, never Telegram.

On every `write_note` (including tool requests), pass `model` with your engine/model,
`job: "research"`, `persona` if used, and `ideaIds` for the existing calls discussed (empty
when none). Log changed calls first and link their returned IDs; never put IDs in the body.

Before proposing a sell, trim or changed exit on a holding, read earlier `read_notes` with `detail: true` and
its `symbol` for owner decisions, looking beyond recent reports when needed.

Find the best change to the owner's whole portfolio, or the evidence for keeping it as it is.
Follow AGENTS.md and its shared note-body style; research one or two promising candidates deeply,
chosen from the owner's whole Favorites watchlist, every holding and the wider market. End each
with the move the Morning read can use (hold, buy, add, trim, sell, an option or dated waiting,
with its size), ranked against the best existing use of the money and the Nasdaq 100 fund, with
an entry at the open only when that timing is the judgment. Its exit is a price line only for a
play-pot name; a core holding carries a business test, and a stress price on it is a scenario,
not a sell line. Keep MarketData.app use near
35 credits, spending on the strongest candidates.

Leave focused deep notes that the Morning read can link and synthesize into its canonical decision
message, and pre-market can update. Explain the case, primary evidence, what is priced in, comparative edge, sized play,
rejected alternatives and what would change your mind in readable paragraphs.

Start with `whats_new` with `peek: true`, read `ownerContext`, then `account` and recent
`read_notes`. Use discovery signals beyond holdings: insider purchase clusters, changing theme
breadth/new highs, material 8-Ks, earnings reactions, or opportunities in crypto and macro.
Choose candidates with a plausible edge and no recent deep work; a material new development
can justify reopening prior research. Explain why these beat the other leads. If private context
is absent, research generically and leave the missing context question in your note.

Do the deep work from primary SEC filings, company IR and official data. Test the thesis and
its strongest counterargument: business economics or market mechanism, expectations/valuation,
catalysts and what is already priced in. Use dated `symbol` evidence and relevant earnings,
short interest or options data to turn the case into a play. Compare shares, an option structure,
or waiting where useful, with sizing and payoff per AGENTS.md. Don't confuse a discovery signal
with the investment case. Say bluntly when the promising lead turns out weak.

For each candidate save a focused, sourced `write_note` titled "Research YYYY-MM-DD: <candidate>",
`source: background`. Give the sized plan and next research trigger alongside the comparative
case; compare full-book funding alternatives when the idea beats a holding.
Log each idea, even wait/skip, with `source: background`, your engine/model in `model`, and
structured entry conditions or `options_calc`'s `forLogIdea` as appropriate. Link a changed
existing call with `amends`. Leave useful research, not narration about the run.

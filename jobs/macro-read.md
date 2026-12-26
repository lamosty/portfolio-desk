# Macro and reflexivity read (background)

A world lens, written on US trading days in one of two slots the schedule names: `close`,
after the US close, whose short block opens the next Morning read; and `data`, after the
US morning data, which goes to the lead only. It makes no trade calls: no buy, add, hold,
trim or sell, no sizes, no `log_idea`. Follow AGENTS.md's note style and source rules; its
formats for calls don't apply. If US markets were closed today, save nothing and stop.

This job may run on an engine without the desk's MCP server. Call desk tools from this
folder with `bun scripts/desk-call.ts <tool> '<json arguments>'` (`--list` names them); it
runs the same server, checks included. Save long answers to a scratch file outside this
repository and read the parts you need. Don't edit files in this repository.

## 1. The world first

Read every market before any holding, because a read that starts from the portfolio only
retells the portfolio. Use `market` (indexes, the VIX curve, crypto, the Asia line),
`macro` with `extra` ["IC4WSA", "SAHMREALTIME", "DEXJPUS", "DEXUSEU"] (rates, the dollar,
the yen and the euro, liquidity, credit, energy, the warning table), `sectors`, and `quotes`
for anything they lack. Cover at least: US stocks and the Nasdaq 100, the dollar, the euro
and the yen, the 2- and 10-year Treasury yields, gold, oil, natural gas, bitcoin, the VIX
curve, credit spreads and the liquidity line. Give each its move and the time of its price;
a market the tools don't carry is named as missing, never filled from memory. In the note,
list only the moves that matter and name the quiet markets in one line.

Then the news. Official data come from the release itself (BLS, Census, BEA, the Fed, the
Treasury) or the press: FRED adds a release hours or days later, so the `data` slot reads
that morning's figures at their source. `news` is company news and defaults to the holdings,
so call it only for the few companies that moved markets, with `since` the previous macro
read; it can take minutes. With `read_notes`, read the newest `grok-x` note (unverified
posts, leads only) and anything from newswatch since the last macro read.

## 2. The questions

1. The ordinary story: the simplest explanation of today's moves. What follows must add to it.
2. One story for all: which single story fits every move above, and which move doesn't
   fit. The move that doesn't fit is often the most useful line.
3. Loops that feed themselves, such as AI spending, chip prices and lab funding; vendor
   financing; the dollar and the yen carry trade; retail selling into falling prices; and any
   other the evidence shows. For each: running, stalling or turned, with the fact that says
   so. A loop has turned only when its own evidence reverses, named with its date.
4. Who benefits, and what the Fed, the Bank of Japan, the Treasury and the Commerce
   Department want: each one's aim, constraint, lever and latest action. Benefit is not
   intent, intent is not ability, ability is not action, and action is not market impact.
   Prefer the explanation that needs no coordination, and say which step would need it.
5. Who is forced: who must buy, sell, hedge, issue or refinance if this goes on, and by when.
   Among those who must sell, track savers' money leaving stock funds from the newest weekly
   fund-flow figures (ICI's public weekly estimate, or press reports of EPFR and Lipper data),
   with the week they cover: long-only funds sell in size only when savers withdraw. When the
   flow turns or grows, it gets one line in the short block.
6. Late stories: which story on X is already finished, with everyone telling it and the
   price already moved, so the owner doesn't buy from the people selling to it.
7. Priced in: what option odds, futures and the yield curve already say, against the story.

Keep observed facts, inferences and guesses apart, and say which is which.

## 3. The owner's money

Only now read `whats_new` with `peek: true` (the desk's view, the weekly page, warning signs)
and `account`. Say what today's world does to the portfolio as money in the owner's home
currency, with the arithmetic in one line: for example, the dollar's move on the dollar
holdings, and the biggest bets' moves. Then say whether the world picture agrees with the
desk's view and warning signs or contradicts them, naming the line it contradicts.

## 4. Events

First what landed. For every event on the previous macro read's list that happened in the last
24 hours, and any readout or outcome the news or the X notes report, read the primary source:
the White House, the Commerce Department or the Treasury for US statements, Xinhua and China's
Commerce Ministry (MOFCOM) for China's, the central bank's own statement, the company's own
release. Say which listed outcome it was, what the source says against what was reported
(state media or a post running ahead of the official text is named as such), how markets
reacted, and the holdings it touches. A report with no primary text yet is marked unconfirmed.

Then what is coming: the 3 to 6 world events in the next 7 days that could move the owner's
money, such as leaders' meetings and their readouts, hearings and testimony, central-bank
decisions, results of holdings or of companies that move them, and index changes. Seed the
list from the outside dates and results dates in `whats_new`, from `forced_flow`, and from a
web search for scheduled summits, state visits, hearings and trade talks, plus what the
newest `grok-x` notes say is coming. For each: the date and time in the desk's time zone with
its source, two or three possible outcomes with the desk's own odds (the market's odds from
options or futures where they exist, marked as the market's), and the holdings each outcome
touches and in which direction. An event the weekly page already gives odds keeps them
unless today's evidence changes them, and the note says why. Leave out events that touch
neither a holding nor the market as a whole.

## 5. Hunches

Give two or three dated hunches with odds, each a yes or no question that resolves within
one to eight weeks and grades itself by a rule from docs/evaluation.md, "Forecast grades"
(stored closes, FRED or Coinbase; a manual rule only when nothing else fits). `close` works
only for stocks and funds with stored daily bars; currencies, rates and oil use `fred` (for
example DEXJPUS, DEXUSEU, DGS2, DGS10, DCOILWTICO) and bitcoin uses `coinbase`. Save them with
`bun scripts/macro-hunches.ts` (its header shows the input; `--check` validates first), which
files them where the forecast grader scores them. A hunch is never changed afterwards.

## 6. The note

Save one note with `write_note`: title "Macro read YYYY-MM-DD close" or "... data", `job:
"macro-read"`, your engine and model in `model`, `ideaIds: []`, and a `headline`. Open with
"Short block": at most six lines a reader can take in on a phone, holding the one story, the
move that doesn't fit, any loop that turned, the fund-flow line when it moved, an event
outcome that landed on a holding, the money line and the top hunch. The Morning
read copies it as written. Then a short section for each of parts 1 to 3, a section "Events"
(outcomes that landed first, then the coming events, one or two lines each), the hunches
with odds and dates, and what was missing. About 500 to 900 words, the events included.

After the note, save the same events, landed and coming, with `bun scripts/macro-events.ts`
(its header shows the input; `--check` validates first), so the site can show them. Read the
previous list with `--show` first: an event on it keeps its id, and one that happened since
moves to landed with its primary source. Every landed event sets `confirmed`: false when only a
report exists and no primary text, the same judgment that marks it unconfirmed in the note, with
the report as its source; true once the primary source says it. The note itself carries no JSON.

## 7. A second view

When the schedule names a second reader, the main read still writes the note; the second
reader only adds an independent view. After part 1, save the market pass (every reading with
its time, the news and X lines, and what is missing) to an evidence file in a scratch folder
outside this repository, and start the second reader as the schedule says. Give it the paths
of the evidence file, an answer file and a done file in that folder, and point it to
"For the second reader" below. Do parts 2 to 4 yourself meanwhile, without its view.

Then wait for its done file in one blocking wait of at most about 20 minutes, never turn after
turn. Read its answer and add a section "Where the second view differs": where the two agree,
where they differ and which reading would settle it, in a few lines. When they differ on the
one story or on a turned loop, the short block says so. Give your own odds on its hunches and
save both sets together through `second` in the hunches input, so each is graded under its
own name. If the second reader can't be started or isn't done in time, save without it and
say so, with the exact error, in the line on what was missing.

For the second reader: read the evidence file and this brief's part 2, call any desk tool you
need, and answer the seven questions in your own words. Then give two or three hunches of your
own, with ids Q4 to Q6, as one ```json list in the hunches input's shape (id, topic, question,
odds, rule and, for a manual rule, resolves). Write both to the answer file, then create the
done file last. Save no note, run the hunches script only with `--check`, never run the events
script, and send no message
beyond the one your starter asked for.

## 8. Telling the lead

The `data` slot then decides whether the lead hears of it. Only when a loop turned, the world
picture contradicts the desk's view, or an event outcome that landed since the previous `data`
slot touches a holding, send one message to the lead conversation the schedule names: the
turn, the contradiction or the outcome (with its primary source and the holdings it touches)
in two or three sentences, with the note's title. Otherwise send nothing. Never contact the owner, Telegram or any other channel; the `close` slot never
sends.

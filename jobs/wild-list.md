# Weekly wild-bets list (background)

On every `write_note`, pass `model` with your engine/model, `job: "wild-list"` (the reviewer
uses `job: "wild-review"`) and `ideaIds` for the calls discussed (empty when none). Log the
desk's picks first and link their returned IDs; never put IDs in the body.

Wild bets are the owner's small monthly budget for bought far out-of-the-money options before
results. `wild_list` returns the dollar allowance for the owner's picks and the desk's, the per-ticket
cap and what each has left this month. No pick has a proven edge, and the list says so. This
list is the one place where money amounts in dollars are expected, because the budget is set
in dollars. Do not message the owner; the note is the list.

## Writer (Friday after the US close)

Start with `whats_new` with `peek: true`: the weekly page and the desk's current state. Read the latest note
on how options bought before results have done, if there is one. Run `wild_list` for next Monday to
Friday and page with `offset` until every candidate is shown or 40 credits are spent; name the
coverage gaps it reports.

Write one note titled "Wild bets for the week of <Monday's date>":

1. Open with the record so far from the tool, marked untested until the first results season
   is graded; then the line "Most of these tickets expire worthless."; then one sentence from
   the test note; then each picker's dollars left this month.
2. Up to eight candidates, one short paragraph each: the company named first, the report date
   and whether it is confirmed, the ticket (call or put, strike, expiry, ask per contract in
   dollars), the market's odds of finishing beyond the strike, the payoff multiple at the
   stock's typical past report move, and the move the options price against the stock's own
   past report moves with their number. Add one line on what in the business or the event
   could make the move happen. Never call a ticket cheap or likely.
3. The desk's picks: at most two tickets, inside the desk's dollars left and the per-ticket
   cap, with the number of contracts and the dollar cost, and one line on why. "No desk pick
   this week" is allowed with its reason.
4. One line inviting the owner's picks from the same list; the interactive session logs them with
   `origin: "owner"`.

Log each desk pick with `log_idea` using the candidate's `forLogIdea`, your model, `action: "long_call"`
or `"long_put"` from the ticket's `side`, and `legs: [{ action: "buy", right: side, strike, price: ask }]`
from a ticket with a non-null dated `priceBasis`, setting `contracts` within both the per-ticket
cap and the desk's dollars left.

## Reviewer (one hour later)

Start with `whats_new` with `peek: true`. Read the latest "Wild bets for the week of" note and
the test note. Check the numbers against `wild_list` (refresh only a disputed candidate), that
the desk's picks fit its dollars and the per-ticket cap, that the untested label, the
worthless line and the test sentence are present, and that no ticket is called cheap or
likely. Write one note titled "Review: wild bets for the week of <Monday's date>" that starts
with "Verdict: agree" or "Verdict: disagree" and names the few mistakes that matter. Then amend
each desk pick with `check` (the list note), `review` (your note) and `verdict`.

import type { BookPosition } from "./book-state";
import { testDateMark, type DeskViewHolding } from "./desk-view";
import { addDays } from "./mirror";

/** Every single company at this share of the portfolio or more needs a dated business test. */
export const TEST_WEIGHT_PCT = 3;

/** The weekly page's list of those companies, largest first, with what each test says and its date.
 * Code writes it, so a missing test or a date that passed without a verdict can't go unnoticed. The
 * verdict sets the next date, which is why a date more than a day old means none was given. */
export function businessTestList(book: { asOf: string | null; positions: Pick<BookPosition, "symbol" | "weightPct">[] }, holdings: DeskViewHolding[], today: string, isFund: (symbol: string) => boolean): string {
  const tests = new Map(holdings.map(h => [h.symbol.toUpperCase(), h]));
  const large = book.positions.filter(p => p.weightPct !== null && p.weightPct >= TEST_WEIGHT_PCT && !isFund(p.symbol)).sort((a, b) => b.weightPct! - a.weightPct!);
  const lines = large.map(p => {
    const h = tests.get(p.symbol.toUpperCase()), at = `- ${p.symbol}, ${p.weightPct!.toFixed(1)}%: `;
    if (!h?.test) return `${at}NO BUSINESS TEST.${h?.testDate ? ` Only a date, ${h.testDate} (${testDateMark(h)}).` : ""}`;
    const due = !h.testDate ? "NO DATE" : addDays(h.testDate, 1) < today ? `DATE PASSED WITHOUT A VERDICT, ${h.testDate}` : `due ${h.testDate} (${testDateMark(h)})`;
    return `${at}${due}. Test: ${h.test}`;
  });
  const unweighed = book.positions.filter(p => p.weightPct === null && !isFund(p.symbol)).map(p => p.symbol);
  return `Weights from the saved account reading of ${book.asOf?.slice(0, 10) ?? "an unknown date"}; account.md holds this run's own weights. Funds and bitcoin keep their own tests and are left out.\n\n`
    + (lines.join("\n") || `No single company is at ${TEST_WEIGHT_PCT}% of the portfolio or more.`)
    + (unweighed.length ? `\n\nNo weight could be read for ${unweighed.join(", ")}: check each against account.md; one below ${TEST_WEIGHT_PCT}% needs nothing.` : "");
}

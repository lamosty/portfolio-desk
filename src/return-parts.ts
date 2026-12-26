/** Like-for-like rules for ladder return parts, shared by write_note and the ladder.
 *
 * Current parts carry `basis`. Older saved parts name their driver
 * only in the label, so labels are read where basis is absent. Margin and multiple
 * parts have no basis value of their own and are always recognised by label words.
 * Code classifies the analyst's parts; it never supplies a return. */
export const returnBases = ["reported", "adjusted", "sales", "model", "scenario"] as const;
export type ReturnBasis = typeof returnBases[number];
export type ReturnPart = { label: string; pct: number; basis?: ReturnBasis };
export type PartRole = "scenario" | "multiple" | "margin" | "sales" | "earnings" | "yield" | "other";
/** One cap for every line's valuation part, in percentage points of return. */
export const multipleCapPct = 10;

// Saved labels for a probability-weighted case: "40%: ...", "Bull 25%: ...",
// "about 55% x +25%", "20% chance", "40% weight".
const odds = /^\s*\d{1,3}(?:\.\d+)?%\s*:|^\s*(?:bull|base|bear)\b[\s,:]*\d{1,3}(?:\.\d+)?%|\d{1,3}(?:\.\d+)?%\s*[x×]\s*[+\-−]?\d|\d{1,3}(?:\.\d+)?%\s+(?:chance|odds|weight)\b/i;
// The earliest match decides a label's role; on a tie the earlier entry wins, so
// "Sales multiple" and "EV/sales gap" are valuation parts, not sales growth.
// "20 times $6.00" (a multiple on a per-share figure) and "3x 2027 sales" are multiples.
const roleWords: [Exclude<PartRole, "scenario" | "other">, RegExp][] = [
  ["multiple", /\b(?:multiples?|valuation|re-?rat(?:ing|ed|es|e)\b|P\/?E\b|PE\b|EV\/[a-z]+|equity-to-sales|price-to-sales|sales multiple|peer gap)|\b\d+(?:\.\d+)?\s*(?:x|times)\s+(?:\$|(?:\d{4}\s+|forward\s+|trailing\s+)?(?:sales|revenues?|earnings|profits?|cash flow)\b)/i],
  ["margin", /\bmargins?\b/i],
  ["sales", /\b(?:sales|revenues?)\b/i],
  ["earnings", /\b(?:earnings|profits?|EPS|per share|EBIT(?:DA)?|income|cash flow)\b/i],
  ["yield", /\b(?:dividends?|yield|buybacks?|dilution|share count|net share)\b/i],
];
// Saved views before basis tags: a number taken from consensus, a data provider's
// estimate snapshot or a model is a point forecast. Fixed to the providers the
// saved views actually cite; new writes are judged by basis instead.
const pointForecastSource = /\b(?:consensus|estimates|analysts?|model|FactSet|MarketScreener|Finanzen|Business ?Quant|Finviz|Superworth|Trefis|LSEG)\b/i;

function labelRole(label: string): PartRole {
  let best: { role: PartRole; at: number } = { role: "other", at: Infinity };
  for (const [role, words] of roleWords) {
    const at = words.exec(label)?.index;
    if (at !== undefined && at < best.at) best = { role, at };
  }
  return best.role;
}

export function partRole(part: ReturnPart): PartRole {
  if (part.basis === "scenario" || (part.basis === undefined && odds.test(part.label))) return "scenario";
  const role = labelRole(part.label);
  if (part.basis === undefined || role === "multiple" || role === "margin") return role;
  return part.basis === "sales" ? "sales" : role === "sales" ? "other" : role;
}

export const salesWithoutMarginAndMultiple = (parts: ReturnPart[] = []) => {
  const roles = new Set(parts.map(partRole));
  return roles.has("sales") && !(roles.has("margin") && roles.has("multiple"));
};
/** Earnings parts are those tagged reported or adjusted, other than dividend,
 * buyback or dilution parts, which carry no earnings measure. */
export const mixesReportedAndAdjusted = (parts: ReturnPart[] = []) => {
  const earnings = parts.filter(p => partRole(p) !== "yield");
  return earnings.some(p => p.basis === "reported") && earnings.some(p => p.basis === "adjusted");
};
export const multipleAboveCap = (parts: ReturnPart[] = []) =>
  parts.some(p => partRole(p) === "multiple" && p.pct > multipleCapPct);

/** Why a saved view cannot be ranked, or undefined when it can. A view needs a
 * downside part: a negative scenario contribution, including probability-weighted
 * cases on untagged saved parts.
 * The cash line is exempt from the downside rule: its return is a known rate, not
 * a forecast. The refusal rules still apply to it. */
export function unrankedReason(parts: ReturnPart[] | undefined, opts: { cash?: boolean } = {}): string | undefined {
  const reasons: string[] = [];
  if (salesWithoutMarginAndMultiple(parts)) reasons.push("Refused: sales growth counted as return without both a margin part and a multiple part.");
  if (mixesReportedAndAdjusted(parts)) reasons.push("Refused: earnings parts mix reported and adjusted figures.");
  if (opts.cash) return reasons.length ? reasons.join(" ") : undefined;
  if (!parts?.length) reasons.push("Not yet checked: no return parts, so no downside case.");
  else if (!parts.some(p => partRole(p) === "scenario" && p.pct < 0)) {
    if (parts.some(p => partRole(p) === "scenario")) reasons.push("Not yet checked: no negative scenario part, so no downside case.");
    else if (parts.some(p => p.basis !== undefined)) reasons.push("Not yet checked: no scenario part, so a point forecast with no downside case.");
    else if (parts.some(p => pointForecastSource.test(p.label))) reasons.push("Not yet checked: a consensus, provider-estimate or model point forecast with no downside case.");
    else reasons.push("Not yet checked: no scenario part, so no downside case.");
  }
  return reasons.length ? reasons.join(" ") : undefined;
}

import type { BtcBandFit } from "./calc/btc-bands";
import type { BandAction, BandSlice } from "./calc/btc-band-rule";
import { config } from "./config";

const dollars = (n: number) => (Math.round(n / 500) * 500).toLocaleString("en-US");
const share = (n: number, nav: number) => (n / nav * 100).toFixed(1);
export const bandLineName = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
export const bandPercent = (fraction: number) => `${Number((fraction * 100).toFixed(2))}%`;
const PARTS = ["half", "a third", "a quarter", "a fifth", "a sixth", "a seventh", "an eighth", "a ninth", "a tenth", "an eleventh", "a twelfth"];
/** "a quarter" where the fraction has a plain name, otherwise the percentage. */
export function bandPart(fraction: number): string {
  const n = Math.round(1 / fraction);
  return (Math.abs(fraction * n - 1) < 1e-9 ? PARTS[n - 2] : undefined) ?? (fraction === 1 ? "all" : bandPercent(fraction));
}
export type BandDisplayNames = { products: Record<string, string>; listings: Record<string, string> };
export function bandFitDate(date: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).formatToParts(new Date(date + "T00:00:00Z")).map(p => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month}`;
}
export function bandLinesText(fit: BtcBandFit): string {
  return fit.bands.map(b => `${bandLineName(b.percentile)} $${dollars(b.priceUSD)}`).join(", ") + ".";
}

/** All owner-facing notice wording lives here for review. These are agreed-rule
 * reminders; delivery never creates an order or a price alarm. */
export function btcBandNotice(fit: BtcBandFit, action: Exclude<BandAction, { kind: "none" }>, slices: BandSlice[], nav: number, saleCash: number, names: BandDisplayNames, wording: { openLine?: string; youngLotLine?: string } = config().btcBandRule ?? {}): string {
  const line = fit.bands.find(b => b.percentile === action.percentile)!;
  const amount = slices.reduce((n, s) => n + s.valueBase, 0);
  const groups = new Map<string, BandSlice[]>();
  for (const s of slices.filter(s => s.units > 0)) {
    const name = names.products[s.symbol];
    if (!name?.trim()) throw new Error("Bitcoin band rule: a fund display name is missing from private configuration; no notice sent.");
    groups.set(name, [...(groups.get(name) ?? []), s]);
  }
  const quantity = (n: number) => Number(n.toFixed(8));
  const unitWord = (n: number) => quantity(n) === 1 ? "unit" : "units";
  const units = action.kind === "sale" ? [...groups].map(([name, rows]) => rows.map((s, i) => {
    const listing = names.listings[s.listing];
    if (!listing?.trim() || listing === s.listing) throw new Error("Bitcoin band rule: a readable listing name is missing from private configuration; no notice sent.");
    return i === 0 ? `${quantity(s.units)} ${unitWord(s.units)} of ${name} on ${listing}` : `${quantity(s.units)} on ${listing}`;
  }).join(" and ")).join(" and ") : "";
  const tail = ` Lines now: ${bandLinesText(fit)}`;
  const overOneYear = Number(slices.reduce((n, s) => n + (s.overOneYearUnits ?? 0), 0).toFixed(8));
  // The sentence states only the lots' ages; what an age means for tax depends on the installation's
  // jurisdiction, so any tax wording comes from private configuration.
  const age = overOneYear > 0 ? `${overOneYear} of them ${overOneYear === 1 ? "is" : "are"} past the one-year mark.` : wording.youngLotLine?.trim() || "None of them is past the one-year mark yet.";
  const open = wording.openLine?.trim() || "the next open";
  if (action.kind === "sale") return `Bitcoin band rule: sell ${bandPercent(action.fraction)} of your bitcoin this week. Sunday's close, $${dollars(fit.sundayCloseUSD)}, is above the ${bandLineName(action.percentile)} line ($${dollars(line.priceUSD)}, refitted ${bandFitDate(fit.fitSunday)}). That's ${units}, about ${share(amount, nav)}% of your portfolio. Sell at ${open} and tell me when it's done. ${age} The money becomes sale cash for buying back lower.${tail}`;
  const fundUnits = [...groups].map(([name, rows]) => { const n = rows.reduce((n, s) => n + s.units, 0); return `${quantity(n)} ${unitWord(n)} of ${name}`; }).join(" and ");
  return `Bitcoin band rule: buy back ${bandPart(action.fraction)} of your sale cash this week. Sunday's close, $${dollars(fit.sundayCloseUSD)}, is below the ${bandLineName(action.percentile)} line ($${dollars(line.priceUSD)}, refitted ${bandFitDate(fit.fitSunday)}). That's ${fundUnits}, about ${share(amount, nav)}% of your portfolio. Buy at ${open} and tell me when it's done. Sale cash left afterwards: about ${share(Math.max(0, saleCash - amount), nav)}% of your portfolio.${tail}`;
}

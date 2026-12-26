import type { MacroLine, MacroLineId, MacroWatchState } from "../morning-warning";

// Simplified flat-hazard version of the market's standard model, good to a few basis points.
export const CDS_RATE = 0.04, CDS_RECOVERY = 0.40;
const DAY = 86_400_000;
const at = (day: string) => Date.parse(`${day}T00:00:00Z`);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const cdsDays = (from: string, to: string) => (at(to) - at(from)) / DAY;
export function newYorkDay(timestamp: string) {
  const date = new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(timestamp) ? timestamp : `${timestamp}Z`);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid swap execution time");
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(date);
}

export function cdsMaturity(execution: string): string {
  const year = Number(execution.slice(0, 4)), md = execution.slice(5);
  return md >= "09-20" ? `${year + 5}-12-20` : md >= "03-20" ? `${year + 5}-06-20` : `${year + 4}-12-20`;
}
export function cdsAccrual(execution: string) {
  const year = Number(execution.slice(0, 4));
  const nominal = [`${year - 1}-12-20`, ...["03", "06", "09", "12"].map(m => `${year}-${m}-20`)].filter(d => d <= execution).at(-1)!;
  let start = at(nominal);
  while ([0, 6].includes(new Date(start).getUTCDay())) start += DAY;
  const stepIn = day(at(execution) + DAY);
  return { start: day(start), stepIn, days: (at(stepIn) - start) / DAY + 1 };
}
export function cdsAnnuity(execution: string, maturity: string, spread: number) {
  const { stepIn } = cdsAccrual(execution);
  // Net points already exclude accrued coupon; the annuity starts at step-in.
  let previous = stepIn, total = 0;
  for (let year = Number(execution.slice(0, 4)); year <= Number(maturity.slice(0, 4)); year++) {
    for (const month of ["03", "06", "09", "12"]) {
      const payment = `${year}-${month}-20`;
      if (payment <= stepIn || payment > maturity) continue;
      total += cdsDays(previous, payment) / 360 * Math.exp(-(CDS_RATE + spread / (1 - CDS_RECOVERY)) * cdsDays(execution, payment) / 365);
      previous = payment;
    }
  }
  return total;
}
export function cdsNetPoints(execution: string, maturity: string, coupon: number, spread: number) {
  return (spread - coupon) * cdsAnnuity(execution, maturity, spread);
}
export function cdsSpread(execution: string, maturity: string, coupon: number, netPoints: number): { spread: number } | { unavailable: string } {
  if (!Number.isFinite(netPoints) || netPoints <= 0.005) return { unavailable: "The upfront price is near or below the coupon; the file does not show who paid, so this trade gives no reading." };
  let low = coupon, high = 0.5;
  if (cdsNetPoints(execution, maturity, coupon, high) < netPoints) return { unavailable: "The upfront price is outside the model's spread range." };
  for (let i = 0; i < 80; i++) {
    const mid = (low + high) / 2;
    if (cdsNetPoints(execution, maturity, coupon, mid) < netPoints) low = mid; else high = mid;
  }
  return { spread: (low + high) / 2 };
}

export type CdsName = { key: string; name: string; match: RegExp };
export type CdsRow = { key: string; id: string; originalId: string; action: string; executedAt: string; maturity: string; fisn: string;
  notional: string; upfrontType: string; upfrontAmount: string; coupon: string };
export type CdsReading = { key: string; date: string; spreadBp: number; trades: number; maturity: string; coupon: number | number[] };
const median = (values: number[]) => {
  const s = values.sort((a, b) => a - b), middle = Math.floor(s.length / 2);
  return s.length % 2 ? s[middle]! : (s[middle - 1]! + s[middle]!) / 2;
};
const amount = (text: string) => /^[\d,]+(?:\.\d+)?$/.test(text.trim()) ? Number(text.replaceAll(",", "")) : NaN;
export function cdsReadings(rows: CdsRow[]): CdsReading[] {
  const unique = new Map<string, CdsRow>();
  for (const row of rows) if (row.id && !unique.has(row.id)) unique.set(row.id, row);
  const canceled = new Set([...unique.values()].filter(r => r.action === "EROR" || r.action === "CORR").map(r => r.originalId).filter(Boolean));
  const groups = new Map<string, { row: CdsRow; date: string; spread: number; coupon: number }[]>();
  for (const row of unique.values()) {
    if (canceled.has(row.id) || !["NEWT", "CORR"].includes(row.action) || !row.fisn.startsWith("NA/CDS Corp SN Sr")) continue;
    let date: string;
    try { date = newYorkDay(row.executedAt); } catch { continue; }
    const coupon = Number(row.coupon), notional = amount(row.notional), upfront = amount(row.upfrontAmount);
    if (row.maturity !== cdsMaturity(date) || ![0.01, 0.05].includes(coupon) || !(notional >= 250_000) || row.upfrontType !== "UFRO" || !(upfront > 0)) continue;
    const net = upfront / notional - coupon * cdsAccrual(date).days / 360;
    const result = cdsSpread(date, row.maturity, coupon, net);
    if (!("spread" in result)) continue;
    const key = `${row.key}|${date}`, list = groups.get(key) ?? [];
    list.push({ row, date, spread: result.spread, coupon }); groups.set(key, list);
  }
  return [...groups.values()].map(group => {
    const first = group[0]!, coupons = [...new Set(group.map(r => r.coupon))].sort();
    return { key: first.row.key, date: first.date, maturity: first.row.maturity, trades: group.length,
      coupon: coupons.length === 1 ? coupons[0]! : coupons, spreadBp: Math.round(median(group.map(r => r.spread)) * 10_000) };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
}
export type CdsNameView = Omit<CdsReading, "key"> & { key: string; name: string; change20d: { bp: number; fromBp: number; fromDate: string; acrossRoll?: true } | null };
export type CdsView = { unavailable: string } | { label: string; names: (CdsNameView | { key: string; name: string; unavailable: string })[];
  line: string; method: string; source: string; updatedAt: string };
const shortDate = (date: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(at(date)));
export function cdsView(readings: CdsReading[], names: Pick<CdsName, "key" | "name">[], asOf: string, updatedAt: string,
  about = "the credit of the watched issuers"): CdsView {
  const views = names.map(name => {
    const history = readings.filter(r => r.key === name.key && r.date <= asOf).sort((a, b) => a.date.localeCompare(b.date)), last = history.at(-1);
    if (!last) return { key: name.key, name: name.name, unavailable: "No qualifying reported trade gives a reading; prices near or below the coupon have no readable payment direction." };
    const prior = [...history].reverse().find(r => cdsDays(r.date, last.date) >= 26 && cdsDays(r.date, last.date) <= 35);
    return { ...last, key: name.key, name: name.name, change20d: prior ? { bp: last.spreadBp - prior.spreadBp, fromBp: prior.spreadBp, fromDate: prior.date,
      ...(prior.maturity !== last.maturity ? { acrossRoll: true as const } : {}) } : null };
  });
  const parts = views.map(v => {
    if ("unavailable" in v) return `${v.name}: no qualifying trade reading`;
    const change = v.change20d ? `, ${v.change20d.bp >= 0 ? "up" : "down"} ${Math.abs(v.change20d.bp)} in 20 trading days${v.change20d.acrossRoll ? " (across the contract roll)" : ""}` : "";
    return `${v.name} ${v.spreadBp.toLocaleString("en-US")} basis points on ${shortDate(v.date)} (${v.trades} ${v.trades === 1 ? "trade" : "trades"})${change}${cdsDays(v.date, asOf) > 7 ? `; no trade since ${shortDate(v.date)}` : ""}`;
  });
  return { label: `Context, not a trigger: ${about}, beside the high-yield bond spread.`, names: views,
    line: `Five-year credit swaps from reported trades: ${parts.join("; ")}. Context, not a trigger.`,
    method: "These are trades reported to DTCC. Upfront prices are converted to spreads with a simplified standard model.",
    source: "DTCC public swap data, SEC credit file", updatedAt };
}
/** The installation's watch settings (config `creditSwaps`); an empty `names` list turns the watch off. */
export type CdsWatch = { label: string; about: string; alertAboveBp: number; names: CdsName[] };
// The line id follows the first name's key so a saved crossing state stays with its issuer.
export const cdsLineId = (watch: Pick<CdsWatch, "names">): MacroLineId | undefined => watch.names[0] ? `${watch.names[0].key}-cds` : undefined;
/** The macro watch's credit line: the first name alerts above `alertAboveBp` and re-arms 20 basis points
 * below it; the other names ride along as context. No names gives no line. */
export function creditSwapLine(view: CdsView, asOf: string, prior: MacroWatchState, watch: CdsWatch): MacroLine | undefined {
  const id = cdsLineId(watch), first = watch.names[0];
  if (!id || !first) return undefined;
  const lead = "names" in view ? view.names.find(n => n.key === first.key) : undefined;
  const { label, alertAboveBp: alert } = watch;
  if (!lead || "unavailable" in lead || cdsDays(lead.date, asOf) > 7 || lead.date > asOf)
    return { id, label, state: "unavailable", text: `${label}: no ${first.name} trade reading within seven days.`, dates: [] };
  const crossed = lead.spreadBp > alert || lead.spreadBp > alert - 20 && prior.lines[id]?.crossed === true;
  const others = watch.names.slice(1).map(name => {
    const v = "names" in view ? view.names.find(n => n.key === name.key) : undefined;
    return `${name.name}: ${!v || "unavailable" in v ? "no qualifying trade reading" : `${v.spreadBp.toLocaleString("en-US")} basis points on ${v.date} (${v.trades} trades)${cdsDays(v.date, asOf) > 7 ? `; no trade since ${v.date}` : ""}`}. `;
  }).join("");
  const change = lead.change20d ? `; 20 trading days ago it was ${lead.change20d.fromBp} on ${lead.change20d.fromDate}${lead.change20d.acrossRoll ? " (across the contract roll)" : ""}` : "; no comparison from 20 trading days ago";
  return { id, label, state: crossed ? "crossed" : "quiet", dates: [lead.date],
    text: `${label}: ${first.name}'s five-year credit swap is ${lead.spreadBp} basis points on ${lead.date} (${lead.trades} trades)${lead.spreadBp > alert ? `, above ${alert}` : ""}${change}. ${others}Judge it against the Book before telling the owner. Source: trades reported to DTCC, converted from upfront prices with a simplified standard model.` };
}

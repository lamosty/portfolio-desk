import type { BtcBandFit } from "./btc-bands";

export type BandStep = { percentile: number; fraction: number };
export type BandSteps = { sales: BandStep[]; buybacks: BandStep[] };
export type BandAction = { kind: "sale" | "buyback"; percentile: number; fraction: number } | { kind: "none" };

/** The steps are each installation's own decision, so there is no built-in set: a run without them
 * stops instead of proposing a sale nobody chose. docs/btc-band-rule.md has an invented example. */
export function bandSteps(setting: { sales?: BandStep[]; buybacks?: BandStep[] } | undefined): BandSteps {
  const sales = setting?.sales ?? [], buybacks = setting?.buybacks ?? [], all = [...sales, ...buybacks];
  if (!sales.length) throw new Error("Bitcoin band rule: btcBandRule.sales is missing from the private configuration; see docs/btc-band-rule.md.");
  if (all.some(s => !Number.isInteger(s?.percentile) || s.percentile < 1 || s.percentile > 99 || !(s.fraction > 0 && s.fraction <= 1))
    || new Set(all.map(s => s.percentile)).size !== all.length
    || Math.max(...buybacks.map(s => s.percentile)) >= Math.min(...sales.map(s => s.percentile)))
    throw new Error("Bitcoin band rule: each step needs its own whole percentile from 1 to 99 and a fraction up to 1, with every buyback line below every sale line.");
  return { sales: sales.toSorted((a, b) => b.percentile - a.percentile), buybacks: buybacks.toSorted((a, b) => a.percentile - b.percentile) };
}
export const bandPercentiles = (steps: BandSteps) => [...steps.buybacks, ...steps.sales].map(s => s.percentile).toSorted((a, b) => a - b);
export const BAND_EQUALITY_LOG_TOLERANCE = 1e-9;

/** The outermost crossed step wins. A close within the tolerance of a line in log-price space counts as on it. */
export function bandAction(fit: BtcBandFit, saleCash: number, steps: BandSteps): BandAction {
  const compare = (p: number) => Math.log10(fit.sundayCloseUSD) - Math.log10(fit.bands.find(b => b.percentile === p)!.priceUSD);
  for (const step of steps.sales) if (compare(step.percentile) > BAND_EQUALITY_LOG_TOLERANCE) return { kind: "sale", ...step };
  if (saleCash > 0) for (const step of steps.buybacks) if (compare(step.percentile) < -BAND_EQUALITY_LOG_TOLERANCE) return { kind: "buyback", ...step };
  return { kind: "none" };
}

export type BandProduct = { symbol: string; currency: string; conId?: number; name: string; listing: string; quantity: number; unitValueBase: number; unitStep: number };
export type BandSlice = { symbol: string; currency: string; conId?: number; name: string; listing: string; units: number; valueBase: number; overOneYearUnits?: number };
export function splitBandSlice(products: BandProduct[], amountBase: number): BandSlice[] {
  if (!products.length || !Number.isFinite(amountBase) || amountBase < 0
    || products.some(p => !Number.isFinite(p.quantity) || p.quantity < 0 || !Number.isFinite(p.unitValueBase) || p.unitValueBase < 0 || p.quantity > 0 && p.unitValueBase <= 0 || !Number.isFinite(p.unitStep) || p.unitStep <= 0))
    throw new Error("Bitcoin band rule: valid product holdings and unit sizes are required.");
  const total = products.reduce((n, p) => n + p.quantity * p.unitValueBase, 0);
  if (!(total > 0)) throw new Error("Bitcoin band rule: no positive bitcoin holdings in the saved reading.");
  return products.map(p => {
    // Round down each proportional allocation; never spend or sell beyond the slice.
    const units = Math.floor((amountBase * p.quantity / total) / p.unitStep + 1e-10) * p.unitStep;
    return { symbol: p.symbol, currency: p.currency, conId: p.conId, name: p.name, listing: p.listing, units, valueBase: units * p.unitValueBase };
  });
}

export type BandLot = { symbol: string; currency: string; conId?: number; listing: string; opened: string; quantity: number };
/** Oldest holding-period dates first. Same-date lots get
 * proportional allocations; whole-unit rounding may leave a small unsold tail. */
export function oldestBandSlice(products: BandProduct[], lots: BandLot[], amountBase: number, saleDate: string): BandSlice[] {
  splitBandSlice(products, amountBase); // Validate products and the requested amount.
  const match = (p: BandProduct, l: BandLot) => l.symbol === p.symbol && l.currency === p.currency && (p.conId === undefined || p.conId === l.conId);
  if (lots.some(l => !/^\d{4}-\d{2}-\d{2}$/.test(l.opened) || new Date(l.opened).toISOString().slice(0, 10) !== l.opened || l.opened > saleDate || !Number.isFinite(l.quantity) || l.quantity <= 0 || !l.listing || !products.some(p => match(p, l)))
    || products.some(p => Math.abs(lots.filter(l => match(p, l)).reduce((n, l) => n + l.quantity, 0) - p.quantity) > 1e-7))
    throw new Error("Bitcoin band rule: original lot dates, listings or quantities do not match the saved holdings.");
  let remaining = amountBase;
  const selected = new Map<string, BandSlice>();
  for (const opened of [...new Set(lots.map(l => l.opened))].sort()) {
    const sameDate = lots.filter(l => l.opened === opened).map(l => ({ lot: l, product: products.find(p => match(p, l))! }));
    const total = sameDate.reduce((n, { lot, product }) => n + lot.quantity * product.unitValueBase, 0);
    const take = Math.min(remaining, total);
    for (const { lot, product: p } of sameDate) {
      const units = Math.min(lot.quantity, Math.floor(take * lot.quantity / total / p.unitStep + 1e-10) * p.unitStep);
      if (units <= 0) continue;
      const anniversary = new Date(opened + "T00:00:00Z"); anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1);
      const over = anniversary.toISOString().slice(0, 10) < saleDate ? units : 0;
      const key = JSON.stringify([p.symbol, p.currency, p.conId, lot.listing]);
      const row = selected.get(key) ?? { symbol: p.symbol, currency: p.currency, conId: p.conId, name: p.name, listing: lot.listing, units: 0, valueBase: 0, overOneYearUnits: 0 };
      row.units += units; row.valueBase += units * p.unitValueBase; row.overOneYearUnits! += over;
      selected.set(key, row); remaining -= units * p.unitValueBase;
    }
    // Never move into younger lots while any of this date's lots remain unsold.
    if (take < total) break;
  }
  return [...selected.values()];
}

export type BandLedgerEntry = {
  fitSunday: string; noticeAt: string; action: Exclude<BandAction, { kind: "none" }>;
  sliceBase: number; products: BandSlice[]; tradingDates: string[];
  scheduledByWeek: { week: string; through: string; amountBase: number }[];
  delivery: "reserved" | "sent" | "failed"; status: "pending" | "matched" | "lapsed";
  appliedBase: number; noteFile?: string;
  allocations?: { tradeId: string; date: string; valueBase: number }[];
};
export type BandLedger = { version: 1; startsOn: string; baseCurrency: string; saleCashBase: number; entries: BandLedgerEntry[] };
export type BandTrade = { id?: string; date: string; symbol: string; currency: string; conId?: number; side: "BUY" | "SELL"; valueBase: number };

/** Recompute from execution evidence, never from changes in holdings. Partial matches
 * stay pending until the entire window is covered; repeated runs apply only the delta. */
export function reconcileBandLedger(ledger: BandLedger, trades: BandTrade[], coveredThrough: string | null, coveredFrom: string | null = null): BandLedger {
  const out = structuredClone(ledger);
  const consumed = new Map<string, number>(), weekBuybacks: { date: string; valueBase: number }[] = [];
  const repeats = new Map<string, number>();
  const native = new Map<string, string>();
  const rows = trades.flatMap(t => {
    if (!Number.isFinite(t.valueBase) || t.valueBase < 0) throw new Error("Bitcoin band rule: invalid execution value.");
    const signature = JSON.stringify([t.date, t.symbol, t.currency, t.conId, t.side, t.valueBase]);
    if (t.id && native.has(t.id)) {
      if (native.get(t.id) !== signature) throw new Error("Bitcoin band rule: conflicting copies of one execution; sale cash is unchanged.");
      return [];
    }
    if (t.id) native.set(t.id, signature);
    const repeat = repeats.get(signature) ?? 0; repeats.set(signature, repeat + 1);
    return [{ ...t, id: t.id ?? `${signature}:${repeat}` }];
  });
  for (const entry of out.entries.toSorted((a, b) => a.noticeAt.localeCompare(b.noticeAt))) {
    if (entry.delivery !== "sent") continue;
    // Buyback credit subtracts normal purchases for the whole scheduled week,
    // including purchases before a notice sent later in that week.
    const requiredFrom = entry.action.kind === "buyback"
      ? entry.scheduledByWeek.filter(w => w.week <= entry.tradingDates.at(-1)! && w.through >= entry.tradingDates[0]!)
        .reduce((first, w) => w.week < first ? w.week : first, entry.tradingDates[0]!)
      : entry.tradingDates[0]!;
    if (entry.status !== "pending" || !coveredFrom || !coveredThrough || coveredFrom > requiredFrom) {
      for (const a of entry.allocations ?? []) { consumed.set(a.tradeId, (consumed.get(a.tradeId) ?? 0) + a.valueBase); if (entry.action.kind === "buyback") weekBuybacks.push(a); }
      continue;
    }
    const matches = (t: BandTrade) => entry.products.some(p => p.symbol === t.symbol && p.currency === t.currency && (p.conId === undefined || p.conId === t.conId));
    const relevant = rows.filter(t => matches(t) && entry.tradingDates.includes(t.date))
      .map(t => ({ ...t, available: Math.max(0, t.valueBase - (consumed.get(t.id) ?? 0)) }));
    let matched = relevant.filter(t => t.side === (entry.action.kind === "sale" ? "SELL" : "BUY")).reduce((n, t) => n + t.available, 0);
    const weekBudgets = new Map<string, number>();
    if (entry.action.kind === "buyback") {
      matched = entry.scheduledByWeek.reduce((n, w) => {
        const week = rows.filter(t => matches(t) && t.date >= w.week && t.date <= w.through);
        const net = week.reduce((s, t) => s + (t.side === "BUY" ? t.valueBase : -t.valueBase), 0);
        const inWindow = relevant.filter(t => t.side === "BUY" && t.date >= w.week && t.date <= w.through).reduce((s, t) => s + t.available, 0);
        const earlier = weekBuybacks.filter(t => t.date >= w.week && t.date <= w.through).reduce((s, t) => s + t.valueBase, 0);
        const budget = Math.min(inWindow, Math.max(0, net - w.amountBase - earlier)); weekBudgets.set(w.week, budget);
        return n + budget;
      }, 0);
    }
    const amount = Math.min(entry.sliceBase, Math.max(0, matched));
    entry.allocations = [];
    let left = amount;
    for (const t of relevant.filter(t => t.side === (entry.action.kind === "sale" ? "SELL" : "BUY"))) {
      const week = entry.scheduledByWeek.find(w => t.date >= w.week && t.date <= w.through);
      const budget = entry.action.kind === "sale" ? left : week ? weekBudgets.get(week.week) ?? 0 : 0;
      const valueBase = Math.min(left, t.available, budget);
      if (valueBase <= 0) continue;
      entry.allocations.push({ tradeId: t.id, date: t.date, valueBase }); consumed.set(t.id, (consumed.get(t.id) ?? 0) + valueBase);
      if (entry.action.kind === "buyback") { weekBuybacks.push({ date: t.date, valueBase }); weekBudgets.set(week!.week, budget - valueBase); }
      left -= valueBase;
    }
    const delta = amount - entry.appliedBase;
    out.saleCashBase += entry.action.kind === "sale" ? delta : -delta;
    entry.appliedBase = amount;
    const complete = coveredThrough >= entry.tradingDates.at(-1)!;
    entry.status = complete ? amount > 0 ? "matched" : "lapsed" : "pending";
  }
  if (out.saleCashBase < -0.005) throw new Error("Bitcoin band rule: reconciled sale cash would be negative; check trade corrections.");
  out.saleCashBase = Math.max(0, out.saleCashBase);
  return out;
}

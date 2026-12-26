import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SaxesParser } from "saxes";
import type { LiveSnapshot } from "./ibkr";
import { config } from "../config";
import type { StandingPlan } from "../standing-plans";
import type { BandLot, BandProduct } from "../calc/btc-band-rule";
import type { BandDisplayNames } from "../btc-band-notice";
import { bandSourceFresh } from "../btc-band-runner";
import { readingNewerThanStatement } from "./account-readings";
import { statementSnapshot } from "./account-book";
import type { FlexPositions } from "./flex";

export type BtcBandAccount = { kind: "reading" | "statement"; account: LiveSnapshot };
/** The rule's own source: the saved reading when it is fresh and newer than the statement, else the
 * end-of-day statement when it is fresh. A stale reading never blocks a fresh statement. */
export function btcBandAccount(statement: FlexPositions | undefined, reading: LiveSnapshot | undefined, now: string): BtcBandAccount | undefined {
  if (reading && bandSourceFresh(reading.fetchedAt, now) && readingNewerThanStatement(reading, statement?.asOf)) return { kind: "reading", account: reading };
  if (!statement) return undefined;
  const account = statementSnapshot(statement);
  return bandSourceFresh(account.fetchedAt, now) ? { kind: "statement", account } : undefined;
}

/** The same end-of-day statement flexPositions reads: the desk's own copy, else the legacy one. */
export function bandStatementFile() {
  const own = join(config().dataDir, "flex", "latest.xml");
  return existsSync(own) ? own : join(config().omlDir, "data", "latest.xml");
}

export function readBtcBandDisplayNames(): BandDisplayNames {
  try {
    const raw = JSON.parse(readFileSync(join(config().dataDir, "btc-band-rule.config.json"), "utf8")) as BandDisplayNames;
    for (const field of [raw.products, raw.listings]) if (!field || typeof field !== "object" || Array.isArray(field) || Object.values(field).some(n => typeof n !== "string" || !n.trim() || /[\r\n]/.test(n))) throw new Error();
    return raw;
  } catch { throw new Error("Bitcoin band rule: private fund and readable listing display names are unavailable; no notice sent."); }
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const nativeDate = (raw: string | undefined) => {
  const m = raw?.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:$|[T; ])/);
  const date = m ? `${m[1]}-${m[2]}-${m[3]}` : "";
  return date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date ? date : null;
};

export function btcBandProducts(plan: StandingPlan, reading: LiveSnapshot): BandProduct[] {
  if (!plan.instruments.length) throw new Error("Bitcoin band rule: the standing plan must name at least one product or listing.");
  return plan.instruments.map(i => {
    const positions = reading.positions.filter(p => p.symbol === i.symbol && p.currency === i.currency && p.secType === "STK" && (i.conId === undefined || i.conId === p.conId));
    const labels = config().dailyPage?.instruments?.[i.symbol];
    if (!positions.length) return { symbol: i.symbol, currency: i.currency, conId: i.conId, name: labels?.name ?? i.symbol,
      listing: labels?.venue ?? "", quantity: 0, unitValueBase: 0, unitStep: 1 };
    if (positions.length !== 1) throw new Error("Bitcoin band rule: a configured holding is ambiguous in the saved reading.");
    const p = positions[0]!, rate = p.currency === reading.baseCurrency ? 1 : reading.fx[p.currency];
    if (!positive(rate) || !positive(p.marketPrice) || !Number.isFinite(p.quantity) || p.quantity < 0) throw new Error("Bitcoin band rule: a saved product mark, quantity or currency conversion is unavailable.");
    return { symbol: i.symbol, currency: i.currency, conId: p.conId, name: labels?.name ?? i.symbol,
      listing: p.primaryExchange || labels?.venue || (p.exchange !== "SMART" ? p.exchange : "") || "", quantity: p.quantity, unitValueBase: p.marketPrice * rate, unitStep: 1 };
  });
}

export function parseBtcBandLots(xml: string, account: string, products: BandProduct[]): { lots: BandLot[]; asOf: string | null } {
  const parser = new SaxesParser({ xmlns: false }), lots: BandLot[] = [];
  let scoped = false, asOf: string | null = null, statements = 0;
  parser.on("doctype", () => { throw new Error("Bitcoin band rule: invalid lot statement."); });
  parser.on("opentag", tag => {
    const a = tag.attributes;
    if (tag.name === "FlexStatement") { scoped = a.accountId === account; statements++; if (scoped) asOf = nativeDate(a.toDate); }
    if (tag.name !== "OpenPosition" || a.levelOfDetail !== "LOT" || !scoped || a.assetCategory !== "STK") return;
    const p = products.find(p => p.symbol === a.symbol && p.currency === a.currency && (p.conId === undefined || p.conId === Number(a.conid)));
    if (!p) return;
    const opened = nativeDate(a.holdingPeriodDateTime || a.openDateTime), quantity = Number(a.position), listing = a.listingExchange || p.listing;
    if (a.accountId && a.accountId !== account || !opened || !positive(quantity) || !listing) throw new Error("Bitcoin band rule: a matching lot lacks its original date, listing or quantity.");
    lots.push({ symbol: p.symbol, currency: p.currency, conId: p.conId, listing, opened, quantity });
  });
  parser.on("closetag", tag => { if (tag.name === "FlexStatement") scoped = false; });
  try { parser.write(xml).close(); }
  catch { throw new Error("Bitcoin band rule: open-position lot evidence is invalid."); }
  if (statements !== 1 || !asOf) throw new Error("Bitcoin band rule: open-position lot account or date is ambiguous.");
  return { lots, asOf };
}

export type StatementListing = { symbol: string; currency: string; conId?: number; listing: string };
/** Each stock position row's listing exchange in the one statement of this account: SUMMARY rows,
 * or the rows as they are when the statement has no SUMMARY level, as parsePositionRows reads them.
 * A statement position carries no exchange, and the notice needs the listing. */
export function parseBtcBandListings(xml: string, account: string): StatementListing[] {
  const parser = new SaxesParser({ xmlns: false }), rows: Record<string, string>[] = [];
  let scoped = false, found = false, statements = 0;
  parser.on("doctype", () => { throw new Error("Bitcoin band rule: invalid listing statement."); });
  parser.on("opentag", tag => {
    const a = tag.attributes as Record<string, string>;
    if (tag.name === "FlexStatement") { scoped = a.accountId === account; found ||= scoped; statements++; }
    if (tag.name === "OpenPosition" && scoped && (!a.accountId || a.accountId === account)) rows.push(a);
  });
  parser.on("closetag", tag => { if (tag.name === "FlexStatement") scoped = false; });
  try { parser.write(xml).close(); }
  catch { throw new Error("Bitcoin band rule: open-position listing evidence is invalid."); }
  if (statements !== 1 || !found) throw new Error("Bitcoin band rule: open-position listing account is ambiguous.");
  const summary = rows.some(r => r.levelOfDetail === "SUMMARY") ? rows.filter(r => r.levelOfDetail === "SUMMARY") : rows;
  return summary.filter(r => r.assetCategory === "STK").map(r => {
    const conId = r.conid?.trim() && Number.isFinite(Number(r.conid)) ? Number(r.conid) : undefined;
    return { symbol: r.symbol ?? "", currency: r.currency ?? "", ...(conId !== undefined ? { conId } : {}), listing: r.listingExchange ?? "" };
  });
}

/** Gives each stock position of a statement snapshot its row's own listing, matched on the contract
 * id when both carry one, otherwise on symbol and currency. A missing listing stays absent. */
export function withStatementListings(account: LiveSnapshot, listings: StatementListing[]): LiveSnapshot {
  return { ...account, positions: account.positions.map(p => {
    if (p.secType !== "STK") return p;
    const row = listings.find(l => p.conId !== undefined && l.conId !== undefined ? l.conId === p.conId : l.symbol === p.symbol && l.currency === p.currency);
    return row?.listing ? { ...p, primaryExchange: row.listing } : p;
  }) };
}

/** A future account reader may retain native lots. Until then, use the original
 * Flex LOT rows, never invent dates from the day a position appeared.
 * A statement source has no reading file: its own lot rows are the evidence. */
export function savedBtcBandLots(reading: LiveSnapshot, products: BandProduct[], source: BtcBandAccount["kind"] = "reading") {
  if (source === "statement") return statementBtcBandLots(reading, products);
  const file = join(config().dataDir, "account-readings", `${reading.fetchedAt.replaceAll(":", "-")}.json`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Omit<LiveSnapshot, "positions"> & { positions: (LiveSnapshot["positions"][number] & { lots?: { quantity: number; holdingPeriodDateTime?: string; openDateTime?: string; opened?: string; listing?: string }[] })[] };
  const retained: BandLot[] = [];
  let complete = true;
  for (const p of products) {
    const pos = raw.positions.find(r => r.symbol === p.symbol && r.currency === p.currency && r.conId === p.conId);
    if (!pos?.lots?.length) { complete = false; break; }
    for (const l of pos.lots) {
      const opened = nativeDate(l.holdingPeriodDateTime || l.openDateTime || l.opened), listing = l.listing || p.listing;
      if (!opened || !listing || !positive(l.quantity)) throw new Error("Bitcoin band rule: saved account lot evidence is invalid.");
      retained.push({ symbol: p.symbol, currency: p.currency, conId: p.conId, listing, opened, quantity: l.quantity });
    }
  }
  if (complete) return { lots: retained, asOf: reading.fetchedAt.slice(0, 10), source: "saved account reading", reconciliation: [] as LotReconciliation[] };
  return statementBtcBandLots(reading, products);
}
function statementBtcBandLots(reading: LiveSnapshot, products: BandProduct[]) {
  const evidence = parseBtcBandLots(readFileSync(bandStatementFile(), "utf8"), reading.account!, products);
  const reconciled = reconcileBtcBandLots(products, evidence.lots, reading.fetchedAt.slice(0, 10));
  return { ...evidence, ...reconciled, source: "Flex original open-position lots" };
}

export type LotReconciliation = { symbol: string; currency: string; conId?: number; differenceUnits: number; method: "newest-at-reading-date" | "oldest-first-reduction"; readingDate: string };
/** Reconcile a gap of at most 10%
 * of the current holding. Excess units are conservative, newly dated lots;
 * a shortfall consumes oldest lots. Larger gaps are not guessed. */
export function reconcileBtcBandLots(products: BandProduct[], original: BandLot[], readingDate: string): { lots: BandLot[]; reconciliation: LotReconciliation[] } {
  let lots = structuredClone(original);
  const reconciliation: LotReconciliation[] = [];
  for (const p of products) {
    const matches = (l: BandLot) => l.symbol === p.symbol && l.currency === p.currency && (p.conId === undefined || p.conId === l.conId);
    const own = lots.filter(matches), total = own.reduce((n, l) => n + l.quantity, 0), difference = p.quantity - total;
    if (Math.abs(difference) < 1e-7) continue;
    if (Math.abs(difference) > p.quantity * .1 + 1e-7) throw new Error("Bitcoin band rule: open lots differ from the saved holding by more than 10%; sale sizing stopped.");
    if (difference > 0) {
      const listing = own.toSorted((a, b) => b.opened.localeCompare(a.opened))[0]?.listing || p.listing;
      if (!listing) throw new Error("Bitcoin band rule: the newest lot has no evidenced listing; sale sizing stopped.");
      lots.push({ symbol: p.symbol, currency: p.currency, conId: p.conId, listing, opened: readingDate, quantity: difference });
    } else {
      let remove = -difference;
      for (const opened of [...new Set(own.map(l => l.opened))].sort()) {
        const sameDate = own.filter(l => l.opened === opened), quantity = sameDate.reduce((n, l) => n + l.quantity, 0), fraction = Math.min(1, remove / quantity);
        for (const lot of sameDate) lot.quantity *= 1 - fraction;
        remove -= quantity * fraction;
        if (remove <= 1e-7) break;
      }
      lots = lots.filter(l => l.quantity > 1e-7);
    }
    reconciliation.push({ symbol: p.symbol, currency: p.currency, conId: p.conId, differenceUnits: difference,
      method: difference > 0 ? "newest-at-reading-date" : "oldest-first-reduction", readingDate });
  }
  return { lots, reconciliation };
}

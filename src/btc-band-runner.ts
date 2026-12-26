import type { BtcBandFit } from "./calc/btc-bands";
import { bandAction, oldestBandSlice, reconcileBandLedger, splitBandSlice, type BandAction, type BandLedger, type BandLedgerEntry, type BandLot, type BandProduct, type BandSteps, type BandTrade } from "./calc/btc-band-rule";
import { btcBandNotice, type BandDisplayNames } from "./btc-band-notice";

/** readingAt is the account reading's instant, or the end-of-day statement's date when source is
 * "statement". Records saved before the statement fallback carry no source: they are readings. */
export type BandCurrent = { version: 1; planId: string; fit: BtcBandFit; action: BandAction; noticeAt: string | null; saleCashBase: number; baseCurrency: string; readingAt: string | null; navBase: number | null; delivery: BandLedgerEntry["delivery"] | null; source?: "reading" | "statement" };
export type BandRunInputs = {
  now: string; planId: string; fit: BtcBandFit; readingAt: string | null; baseCurrency: string; navBase: number | null; source?: "reading" | "statement";
  products: BandProduct[]; lots?: BandLot[]; ledger: BandLedger; trades: BandTrade[];
  displayNames: BandDisplayNames; steps: BandSteps;
  coveredThrough: string | null; coveredFrom: string | null; scheduledByWeek: BandLedgerEntry["scheduledByWeek"];
  dryRun?: boolean; simulateClose?: number; simulateSaleCashPct?: number;
};
export type BandRunIO = {
  saveLedger: (ledger: BandLedger) => void;
  saveCurrent: (current: BandCurrent) => void;
  saveNote: (text: string, fitSunday: string) => string;
  send: (text: string) => Promise<void>;
};
const plus = (d: string, days: number) => new Date(Date.parse(d + "T12:00:00Z") + days * 864e5).toISOString().slice(0, 10);
export function latestFitSunday(now: string): string {
  const d = new Date(now);
  if (!Number.isFinite(d.getTime())) throw new Error("Bitcoin band rule: invalid run date.");
  // Only completed UTC daily closes. During Sunday, use the preceding Sunday.
  return plus(d.toISOString().slice(0, 10), -(d.getUTCDay() || 7));
}
export function bandTradingDates(noticeDay: string): string[] {
  const days: string[] = [];
  for (let d = noticeDay; days.length < 5; d = plus(d, 1)) if (![0, 6].includes(new Date(d + "T12:00:00Z").getUTCDay())) days.push(d);
  return days;
}

export const BAND_SOURCE_STOP = "Bitcoin band rule: no saved account reading within three days and no end-of-day statement within four days; no notice sent.";
/** A plain date is an end-of-day statement date, compared in calendar days: fresh when it is not
 * after the run's UTC date and at most four days before it. Date.parse of a date is UTC midnight,
 * so Friday's statement would fail a millisecond limit on Monday morning. Any other stamp is a
 * reading instant: fresh when it is not in the future and at most three days old, exactly three included. */
export function bandSourceFresh(stamp: string | null | undefined, now: string): boolean {
  if (!stamp) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(stamp)) {
    const days = Date.parse(now.slice(0, 10)) - Date.parse(stamp);
    return days >= 0 && days <= 4 * 864e5;
  }
  const at = Date.parse(stamp), run = Date.parse(now);
  return Number.isFinite(at) && at <= run && run - at <= 3 * 864e5;
}

/** State and delivery are serialized by the script's private lock. Reserve before
 * invoking the sender: Telegram has no idempotency key. An uncertain attempt is
 * a visible failure and is never automatically repeated for the same Sunday. */
export async function runBtcBandWeek(input: BandRunInputs, io: BandRunIO) {
  if ((input.simulateClose !== undefined || input.simulateSaleCashPct !== undefined) && !input.dryRun) throw new Error("Bitcoin band rule: simulated inputs require --dry-run.");
  if (!bandSourceFresh(input.readingAt, input.now)) throw new Error(BAND_SOURCE_STOP);
  if (!input.navBase || !Number.isFinite(input.navBase) || input.navBase <= 0) throw new Error("Bitcoin band rule: saved portfolio value is unavailable; no notice sent.");
  if (input.ledger.baseCurrency !== input.baseCurrency) throw new Error("Bitcoin band rule: the ledger and saved reading have different base currencies; no notice sent.");
  let ledger = reconcileBandLedger(input.ledger, input.trades, input.coveredThrough, input.coveredFrom);
  if (input.simulateSaleCashPct !== undefined) {
    if (!Number.isFinite(input.simulateSaleCashPct) || input.simulateSaleCashPct < 0 || input.simulateSaleCashPct > 100) throw new Error("Bitcoin band rule: invalid simulated sale cash share.");
    ledger = { ...ledger, saleCashBase: input.simulateSaleCashPct / 100 * input.navBase };
  }
  const fit = input.simulateClose === undefined ? input.fit : { ...input.fit, sundayCloseUSD: input.simulateClose };
  if (!Number.isFinite(fit.sundayCloseUSD) || fit.sundayCloseUSD <= 0) throw new Error("Bitcoin band rule: invalid signal close.");
  const existing = ledger.entries.find(e => e.fitSunday === fit.fitSunday);
  const active = fit.fitSunday >= ledger.startsOn || input.dryRun && input.simulateClose !== undefined;
  const action: BandAction = existing?.action ?? (active ? bandAction(fit, ledger.saleCashBase, input.steps) : { kind: "none" });
  const current: BandCurrent = { version: 1, planId: input.planId, fit: input.fit, action, noticeAt: existing?.noticeAt ?? null,
    saleCashBase: ledger.saleCashBase, baseCurrency: input.baseCurrency, readingAt: input.readingAt, navBase: input.navBase, delivery: existing?.delivery ?? null,
    ...(input.source ? { source: input.source } : {}) };
  if (!input.dryRun) { io.saveLedger(ledger); io.saveCurrent(current); }
  if (existing && !input.dryRun) {
    if (existing.delivery !== "sent") throw new Error("Bitcoin band rule: this Sunday's delivery attempt is unresolved or failed; no repeat sent. Check the private sender record.");
    return { action, notice: null, current, ledger, duplicate: true };
  }
  if (action.kind === "none") return { action, notice: null, current, ledger, duplicate: false };
  const holdingValue = input.products.reduce((n, p) => n + p.quantity * p.unitValueBase, 0);
  const slice = action.kind === "sale" ? holdingValue * action.fraction : ledger.saleCashBase * action.fraction;
  const slices = action.kind === "sale" ? oldestBandSlice(input.products, input.lots ?? [], slice, input.now.slice(0, 10)) : splitBandSlice(input.products, slice);
  const sliceBase = slices.reduce((n, p) => n + p.valueBase, 0);
  if (!(sliceBase > 0)) throw new Error("Bitcoin band rule: the whole-unit slice is too small for a notice; no notice sent.");
  const notice = btcBandNotice(fit, action, slices, input.navBase, ledger.saleCashBase, input.displayNames);
  if (input.dryRun) return { action, notice, current, ledger, duplicate: !!existing };
  const tradingDates = bandTradingDates(input.now.slice(0, 10));
  if (action.kind === "buyback" && (!input.scheduledByWeek.length || tradingDates.some(d => !input.scheduledByWeek.some(w => d >= w.week && d <= w.through))))
    throw new Error("Bitcoin band rule: the standing weekly amount is unavailable for the buyback window; no notice sent.");
  const entry: BandLedgerEntry = { fitSunday: fit.fitSunday, noticeAt: input.now, action, sliceBase, products: slices,
    tradingDates, scheduledByWeek: input.scheduledByWeek, delivery: "reserved", status: "pending", appliedBase: 0 };
  ledger.entries.push(entry); io.saveLedger(ledger);
  current.noticeAt = input.now; current.delivery = "reserved"; io.saveCurrent(current);
  entry.noteFile = io.saveNote(notice, fit.fitSunday); io.saveLedger(ledger);
  try { await io.send(notice); }
  catch { entry.delivery = "failed"; io.saveLedger(ledger); current.delivery = "failed"; io.saveCurrent(current); throw new Error("Bitcoin band rule: private Telegram sender failed or delivery is uncertain; this Sunday will not be resent automatically."); }
  entry.delivery = "sent"; io.saveLedger(ledger); current.delivery = "sent"; io.saveCurrent(current);
  return { action, notice, current, ledger, duplicate: false };
}

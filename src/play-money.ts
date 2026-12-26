import { config } from "./config";
import type { BookLabel, BookPot } from "./agreement-types";
import { loadLabelsForRead, loadPotsForRead } from "./store-readers";
import { savedAccountBook } from "./data/account-book";
import type { LivePosition, LiveSnapshot } from "./data/ibkr";
import { optionFillIdentity } from "./web/first-page";

export type PlayItem = { symbol: string; underlying: string; pct: number | null; reason: string };
export type PlayMoney = {
  status: "within" | "over cap" | "past move line" | "not known";
  asOf: string | null; usedPct: number | null; capPct: number | null; roomPct: number | null; moveAbovePct: number | null;
  /** Which saved picture asOf belongs to, when the caller chose it. */
  accountSource?: "reading" | "statement";
  reason?: string; counted: PlayItem[]; unlabelled: PlayItem[]; notCounted: PlayItem[];
};
export const playPct = (n: number) => Number(n.toFixed(1));
/** The reasons a reading is not known because of the Book itself; the watch reports these instead of going quiet. */
export const PLAY_BOOK_REASONS = {
  labelsUnread: "Book labels could not be read completely",
  noLabels: "no labels in the Book",
  potsUnread: "Book pots could not be read completely",
  noCap: "no play-money cap in the Book",
} as const;
export const playBookReason = (p: PlayMoney) => (Object.values(PLAY_BOOK_REASONS) as string[]).includes(p.reason ?? "") ? p.reason : undefined;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
export const optionPosition = (p: Pick<LivePosition, "symbol" | "secType" | "option">) =>
  p.option ?? optionFillIdentity({ ...p, side: "", quantity: 0 });
export function playFx(s: LiveSnapshot, currency: string) {
  const rate = currency === s.baseCurrency ? 1 : s.fx[currency];
  return positive(rate) ? rate : null;
}

/** Absolute market value for longs, cash commitment for trade-labelled sold puts.
 * Conversion to the account base is equivalent to converting both sides to EUR. */
export function playPositionValue(p: LivePosition, s: LiveSnapshot, labels: Map<string, BookLabel["label"]>): { value?: number; reason: string; underlying: string; unlabelled: boolean; unknown?: true } {
  const isOption = ["OPT", "FOP"].includes(p.secType), option = isOption ? optionPosition(p) : undefined;
  const underlying = option?.underlying ?? p.symbol, label = labels.get(underlying), unlabelled = !label;
  const result = { underlying, unlabelled };
  if (!p.quantity) return { ...result, reason: "no position" };
  if (isOption && !option) return { ...result, reason: "option contract not known", unknown: true };
  let local: number, reason: string;
  if (isOption && p.quantity < 0) {
    if (option!.right === "C") return { ...result, reason: `not counted: ${underlying} call` };
    if (option!.right !== "P") return { ...result, reason: "option right not known", unknown: true };
    if (!label) return { ...result, reason: "unlabelled, not counted" };
    if (label !== "trade") return { ...result, reason: "sold put on a name outside play money" };
    const multiplier = p.option?.multiplier;
    if (!positive(option!.strike) || !positive(multiplier)) return { ...result, reason: "put cash commitment not known", unknown: true };
    local = option!.strike * multiplier * Math.abs(p.quantity); reason = "sold put cash commitment";
  } else {
    if (!isOption && label !== "trade") return { ...result, reason: label ? "outside play money" : "unlabelled, not counted" };
    if (p.quantity < 0) return { ...result, reason: "short share exposure not known", unknown: true };
    if (isOption && !["C", "P"].includes(option!.right ?? "")) return { ...result, reason: "option right not known", unknown: true };
    local = p.marketValue; reason = isOption ? "long option market value" : "trade market value";
  }
  const fx = playFx(s, p.currency);
  if (fx === null || !Number.isFinite(local) || local < 0) return { ...result, reason: "market value or currency rate not known", unknown: true };
  return { ...result, value: local * fx, reason };
}

export function playMoney(s: LiveSnapshot | undefined, labels: { labels: Pick<BookLabel, "symbol" | "label">[]; errors?: unknown[] }, pots: { pots: BookPot[]; errors?: unknown[] }, source?: "reading" | "statement"): PlayMoney {
  const cap = pots.pots.find(p => p.pot === "play");
  const result: PlayMoney = { status: "not known", asOf: s?.fetchedAt ?? null, ...(s && source ? { accountSource: source } : {}), usedPct: null, capPct: cap?.capPct ?? null,
    roomPct: null, moveAbovePct: cap?.moveAbovePct ?? null, counted: [], unlabelled: [], notCounted: [] };
  if (labels.errors?.length) return { ...result, reason: PLAY_BOOK_REASONS.labelsUnread };
  if (!labels.labels.length) return { ...result, reason: PLAY_BOOK_REASONS.noLabels };
  if (pots.errors?.length) return { ...result, reason: PLAY_BOOK_REASONS.potsUnread };
  if (!cap) return { ...result, reason: PLAY_BOOK_REASONS.noCap };
  if (!s) return { ...result, reason: "no saved account reading" };
  if (!positive(s.netLiquidation) || s.netLiquidationAvailable === false) return { ...result, reason: "net liquidation not known" };
  const bySymbol = new Map(labels.labels.map(l => [l.symbol, l.label]));
  let used = 0, unknown = false;
  for (const p of s.positions) {
    if (!p.quantity) continue;
    if (!p.option && !["OPT", "FOP"].includes(p.secType) && p.marketValue === 0 && !bySymbol.has(p.symbol)) continue;
    const item = playPositionValue(p, s, bySymbol);
    const row = { symbol: p.symbol, underlying: item.underlying, pct: item.value === undefined ? null : item.value / s.netLiquidation * 100, reason: item.reason };
    // A statement holding can lack a value (NaN): it is listed with its share not known, never dropped.
    if (item.unlabelled && (p.marketValue > 0 || !Number.isFinite(p.marketValue))) {
      const fx = playFx(s, p.currency);
      result.unlabelled.push({ ...row, pct: fx === null || !Number.isFinite(p.marketValue) ? null : p.marketValue * fx / s.netLiquidation * 100 });
    }
    if (item.value !== undefined) { result.counted.push(row); used += item.value; }
    else result.notCounted.push(row);
    if (item.unknown) unknown = true;
  }
  if (unknown) return { ...result, reason: "a holding's play-money exposure is not known" };
  const usedPct = used / s.netLiquidation * 100;
  return { ...result, usedPct, roomPct: cap.capPct - usedPct,
    status: usedPct > cap.moveAbovePct ? "past move line" : usedPct > cap.capPct ? "over cap" : "within" };
}

/** Without an `s` argument the newer of the last reading and the end-of-day statement is used.
 * An explicit undefined stays "no reading": the play-money watch needs a fresh reading only. */
export function readPlayMoney(rootOrIgnored?: string, s?: LiveSnapshot | "saved", source?: "reading" | "statement", dataDir?: string) {
  let snap: LiveSnapshot | undefined = s === "saved" ? undefined : s;
  if (arguments.length < 2 || s === "saved") { const book = savedAccountBook(); snap = book?.account; source = book?.kind; }
  const dir = dataDir ?? rootOrIgnored ?? config().dataDir;
  return playMoney(snap, loadLabelsForRead(undefined, dir), loadPotsForRead(undefined, dir), source);
}
export function playMoneyText(p: PlayMoney): string {
  if (p.usedPct === null) return `Play money: not known (${p.reason ?? "reading unavailable"}).`;
  return `Play money: ${playPct(p.usedPct)}% of ${playPct(p.capPct!)}%; ${p.roomPct! < 0 ? `${playPct(-p.roomPct!)} percentage points over the cap` : `${playPct(p.roomPct!)} percentage points room`}; ${playPct(p.moveAbovePct!)}% line; ${p.status === "over cap" ? `over ${playPct(p.capPct!)}%` : p.status === "past move line" ? `past ${playPct(p.moveAbovePct!)}%` : "within"}.`;
}

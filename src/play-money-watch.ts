import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { BookLabel, BookSourced } from "./agreement-types";
import { loadLabelsForRead } from "./store-readers";
import { lastAccountReading, readingFillInstant } from "./data/account-readings";
import { flexPositions } from "./data/flex";
import type { LiveFill, LivePosition, LiveSnapshot } from "./data/ibkr";
import { sessionClock } from "./data/volume";
import { ownedText } from "./idea-journal";
import { localClock, inLevelWindow, saveLevelJson } from "./level-watch";
import { readNotes } from "./store";
import { playBookReason, playFx, playPct, playPositionValue, readPlayMoney, type PlayMoney } from "./play-money";

const STATE = "play-money-watch-state.json", STATUS = "play-money-watch-status.json";
const at = z.iso.datetime(), finite = z.number().finite().nonnegative();
const outcome = z.enum(["sending", "accepted", "accepted_without_reply_link", "failed", "uncertain", "suppressed"]);
const attemptSchema = z.object({ id: z.string().min(1), kind: z.enum(["order", "fill", "gains"]), at,
  readingAt: at, text: z.string().min(1), outcome }).strict();
const cap = z.number().positive().max(100);
const episodeSchema = z.object({ started: at, usedPct: finite, capPct: cap, moveAbovePct: cap,
  rearmed: z.object({ at, usedPct: finite, capPct: cap }).strict().optional() }).strict();
const stateSchema = z.object({ version: z.literal(1), asOf: at.nullable(), usedPct: finite.nullable(),
  capPct: cap.nullable(), moveAbovePct: cap.nullable(), episodes: z.array(episodeSchema),
  seenExecutions: z.array(z.string().min(1)), attempts: z.array(attemptSchema) }).strict().refine(s => {
  if (s.asOf === null) return s.usedPct === null && s.capPct === null && s.moveAbovePct === null
    && !s.episodes.length && !s.attempts.length && !s.seenExecutions.length;
  if (s.usedPct === null || s.capPct === null || s.moveAbovePct === null || s.capPct >= s.moveAbovePct) return false;
  let previousEnd: string | undefined;
  for (const [i, e] of s.episodes.entries()) {
    if (e.started > s.asOf || e.capPct >= e.moveAbovePct || e.usedPct <= e.moveAbovePct
      || previousEnd && e.started <= previousEnd || i > 0 && !previousEnd
      || e.rearmed && (e.rearmed.at <= e.started || e.rearmed.at > s.asOf || e.rearmed.usedPct >= e.rearmed.capPct)) return false;
    previousEnd = e.rearmed?.at;
  }
  const open = s.episodes.find(e => !e.rearmed);
  if (s.usedPct > s.moveAbovePct && !open || s.usedPct < s.capPct && open) return false;
  const gains = s.attempts.filter(a => a.kind === "gains");
  return s.attempts.every(a => a.readingAt <= s.asOf!)
    && gains.every(a => a.id === `gains:${a.readingAt}` && s.episodes.some(e => e.started === a.readingAt))
    && new Set(gains.map(a => a.readingAt)).size === gains.length
    && new Set(s.attempts.map(a => a.id)).size === s.attempts.length
    && new Set(s.seenExecutions).size === s.seenExecutions.length;
}, "Invalid play-money episode or rearming evidence");
export type PlayAttempt = z.infer<typeof attemptSchema>;
export type PlayWatchState = z.infer<typeof stateSchema>;
export type PlayWatchStatus = { checkedAt: string; reading: PlayMoney; error?: string };
const initial = (): PlayWatchState => ({ version: 1, asOf: null, usedPct: null, capPct: null, moveAbovePct: null, episodes: [], seenExecutions: [], attempts: [] });

/** A missing file is new; unreadable, linked or contradictory evidence never rearms a send. */
export function readPlayMoneyState(root: string, recovered = () => {}): PlayWatchState {
  try { lstatSync(join(root, STATE)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return initial(); throw e; }
  const s = stateSchema.parse(JSON.parse(ownedText(join(root, STATE))));
  for (const a of s.attempts) if (a.outcome === "sending") { a.outcome = "uncertain"; recovered(); }
  return s;
}
function ownerMode(root: string, now: number) {
  let notes;
  try { notes = readNotes(root); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return "normal"; throw e; }
  const n = notes.filter(n => /^Owner mode: (quiet|normal|active) until \d{4}-\d{2}-\d{2}$/.test(n.title))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.file.localeCompare(b.file)).at(-1);
  const m = n?.title.match(/^Owner mode: (quiet|normal|active) until (\d{4}-\d{2}-\d{2})$/);
  return m && m[2]! >= localClock(now).day ? m[1]! : "normal";
}
const buy = (side: string) => ["BUY", "BOT"].includes(side.toUpperCase());
const sell = (side: string) => ["SELL", "SLD"].includes(side.toUpperCase());
function matchingPosition(s: LiveSnapshot, f: Pick<LiveFill, "symbol" | "secType">) {
  return s.positions.find(p => p.symbol === f.symbol && p.secType === f.secType);
}
/** Reconstruct quantity immediately before each execution, so closing a short option cannot
 * masquerade as buying a long option. Today's whole execution tape is needed, including sells. */
export function playBuyFills(s: LiveSnapshot, labels: BookSourced<BookLabel>[], today: string) {
  const bySymbol = new Map(labels.map(l => [l.symbol, l.label]));
  const fills = s.fills.flatMap(f => { const time = readingFillInstant(f); return time && time <= s.fetchedAt && sessionClock(time).date === today ? [{ fill: f, time }] : []; })
    .sort((a, b) => a.time.localeCompare(b.time));
  const quantities = new Map(s.positions.map(p => [`${p.secType}:${p.symbol}`, p.quantity]));
  const result: { fill: LiveFill; time: string; addedPct: number; laterChangePct: number }[] = [];
  let laterChangePct = 0;
  for (const { fill: f, time } of fills.toReversed()) {
    const key = `${f.secType}:${f.symbol}`, after = quantities.get(key) ?? 0, quantity = Math.abs(f.quantity);
    if (!buy(f.side) && !sell(f.side) || !Number.isFinite(quantity)) continue;
    const before = after + (buy(f.side) ? -quantity : quantity); quantities.set(key, before);
    const position = matchingPosition(s, f);
    if (!position || !position.quantity) continue;
    const markedUnit = position.marketValue / position.quantity;
    const valueAt = (quantity: number) => playPositionValue({ ...position, quantity, marketValue: markedUnit * quantity }, s, bySymbol);
    const oldValue = valueAt(before), newValue = valueAt(after);
    if (oldValue.unknown || newValue.unknown) continue;
    const changePct = ((newValue.value ?? 0) - (oldValue.value ?? 0)) / s.netLiquidation * 100;
    const adjustment = laterChangePct; laterChangePct += changePct;
    if (!buy(f.side)) continue;
    const opening = Math.max(0, after) - Math.max(0, before);
    if (opening <= 0) continue;
    const option = ["OPT", "FOP"].includes(f.secType);
    // A verified position supplies the contract multiplier; an OCC name alone does not.
    if (!option && bySymbol.get(f.underlying || f.symbol) !== "trade") continue;
    const piece: LivePosition = { ...position, quantity: opening, marketValue: position.quantity > 0 ? position.marketValue / position.quantity * opening : NaN };
    const value = playPositionValue(piece, s, bySymbol).value;
    if (value !== undefined && value > 0) result.push({ fill: f, time, addedPct: value / s.netLiquidation * 100, laterChangePct: adjustment });
  }
  return result.reverse();
}
export type PlayPollOptions = { root: string; bookRoot?: string; now: number; signal: AbortSignal; dryRun?: boolean;
  snapshot?: LiveSnapshot; mode?: string;
  send: (channel: "telegram", notice: { text: string }, signal: AbortSignal) => Promise<Exclude<PlayAttempt["outcome"], "sending" | "suppressed">> };

export async function runPlayMoneyPoll(o: PlayPollOptions): Promise<PlayWatchStatus> {
  const checkedAt = new Date(o.now).toISOString(), s = o.snapshot ?? lastAccountReading(flexPositions()?.account);
  const reading = readPlayMoney(undefined, s, "reading", o.root), status: PlayWatchStatus = { checkedAt, reading };
  // Unknown observations are never persisted, including an interrupted-send recovery.
  // A reading unknown because of the Book says so, so the level watch's problems list shows why the warnings stopped;
  // a missing account reading or net liquidation, and the hours outside the window, stay quiet as before.
  const bookReason = inLevelWindow(o.now) ? playBookReason(reading) : undefined;
  if (bookReason) return { ...status, error: `Play-money warnings are off: ${bookReason[0]!.toUpperCase()}${bookReason.slice(1)}.` };
  if (reading.usedPct === null || !s || !inLevelWindow(o.now)) return status;
  try {
    let recovered = false;
    const state = readPlayMoneyState(o.root, () => { recovered = true; });
    if (recovered && !o.dryRun) saveLevelJson(o.root, STATE, state);
    if (o.now - Date.parse(s.fetchedAt) > 15 * 60_000 || Date.parse(s.fetchedAt) > o.now) {
      return { ...status, error: "Play-money warnings wait for a current account reading." };
    }
    const troubled = () => state.attempts.some(a => ["failed", "uncertain"].includes(a.outcome));
    if (state.asOf && state.asOf >= s.fetchedAt) {
      if (troubled()) status.error = "A play-money warning failed or its delivery is uncertain. It will not be retried.";
      return status;
    }
    const labels = loadLabelsForRead(undefined, o.root).labels, labelMap = new Map(labels.map(l => [l.symbol, l.label]));
    const today = sessionClock(s.fetchedAt).date, buys = playBuyFills(s, labels, today);
    const seenExecutions = new Set(state.seenExecutions);
    const newBuys = buys.filter(b => b.fill.execId ? !seenExecutions.has(b.fill.execId) : !state.asOf || b.time > state.asOf);
    const mode = o.mode ?? ownerMode(o.root, o.now), pending: PlayAttempt[] = [], seen = new Set(state.attempts.map(a => a.id));
    const add = (id: string, kind: PlayAttempt["kind"], text: string) => {
      if (seen.has(id)) return;
      const a: PlayAttempt = { id, kind, at: checkedAt, readingAt: s.fetchedAt, text, outcome: mode === "quiet" ? "suppressed" : "sending" };
      state.attempts.push(a); seen.add(id); if (a.outcome === "sending") pending.push(a);
    };
    const cap = reading.capPct!, used = reading.usedPct;
    if (s.restingOrders?.coverage === "complete") for (const order of s.restingOrders.orders) {
      if (!buy(order.side) || order.comboLegs?.length || !["Submitted", "PreSubmitted", "PendingSubmit", "ApiPending", "PendingCancel"].includes(order.status)) continue;
      const option = ["OPT", "FOP"].includes(order.secType), underlying = order.option?.underlying ?? order.symbol;
      if (!option && labelMap.get(underlying) !== "trade") continue;
      if (order.quantity === null || order.filledQuantity === null || order.limit === null || order.limit <= 0) continue;
      const remaining = Math.max(0, order.quantity - order.filledQuantity);
      const position = s.positions.find(p => p.symbol === order.symbol && p.secType === order.secType);
      const held = position?.quantity ?? 0;
      const opening = Math.max(0, held + remaining) - Math.max(0, held), fx = playFx(s, order.currency);
      if (!opening || fx === null || option && (!order.option || !["C", "P"].includes(order.option.right) || !order.option.multiplier || order.option.multiplier <= 0)) continue;
      const before = position ? playPositionValue(position, s, labelMap) : { value: 0 };
      if ("unknown" in before && before.unknown) continue;
      // Buying through a short put releases its whole cash commitment. Retain the
      // marked value of any existing long units and price only new units at the limit.
      const retainedLongValue = held > 0 ? before.value ?? 0 : 0;
      const afterValue = retainedLongValue + opening * order.limit * (option ? order.option!.multiplier! : 1) * fx;
      const projected = used + (afterValue - (before.value ?? 0)) / s.netLiquidation * 100;
      if (projected <= cap) continue;
      // The persisted contract deliberately excludes broker IDs. The agreed content key
      // rule treats a changed order as new and collapses two identical orders.
      const key = createHash("sha256").update(JSON.stringify([order.symbol, order.option ?? null, order.side, order.quantity, order.orderType, order.limit])).digest("hex");
      add(`order:${key}`, "order", `Play money would be ${playPct(projected)}% of your ${playPct(cap)}% after the ${underlying} order (now ${playPct(used)}%).`);
    }
    // Report each new opening execution only once. Earlier fills must leave room for later
    // opening buys, rather than being attributed the entire day's final exposure.
    for (const b of buys.toReversed()) {
      const after = used - b.laterChangePct;
      if (after <= cap || !b.fill.execId || seenExecutions.has(b.fill.execId)) continue;
      add(`fill:${b.fill.execId}`, "fill", `Play money is ${playPct(after)}% of your ${playPct(cap)}% after today's ${b.fill.underlying || b.fill.symbol} buy.`);
    }
    const episode = state.episodes.find(e => !e.rearmed);
    if (used < cap && episode) episode.rearmed = { at: s.fetchedAt, usedPct: used, capPct: cap };
    if (used > reading.moveAbovePct! && !state.episodes.some(e => !e.rearmed)) {
      state.episodes.push({ started: s.fetchedAt, usedPct: used, capPct: cap, moveAbovePct: reading.moveAbovePct! });
      // New put commitments also increase exposure without gains. Undated executions
      // cannot establish the cause of a high reading, so do not attribute it to gains.
      const unclearCause = s.fills.some(f => {
        if (f.execId && seenExecutions.has(f.execId)) return false;
        const time = readingFillInstant(f);
        if (!time || time > s.fetchedAt) return true;
        if (!f.execId && state.asOf && time <= state.asOf) return false;
        const p = matchingPosition(s, f), relevant = labelMap.get(f.underlying || f.symbol) === "trade";
        if (["OPT", "FOP"].includes(f.secType)) {
          if (!p || !p.option || !["C", "P"].includes(p.option.right) || !buy(f.side) && !sell(f.side)) return true;
          return sell(f.side) && p.quantity < 0 && p.option.right === "P" && relevant;
        }
        return relevant && (!buy(f.side) && !sell(f.side) || buy(f.side) && !p);
      });
      if (!newBuys.length && !unclearCause) add(`gains:${s.fetchedAt}`, "gains", `Play money is ${playPct(used)}% of your ${playPct(cap)}% after gains: the part above ${playPct(cap)}% moves to the funds at Sunday's review.`);
    }
    state.seenExecutions = [...new Set([...state.seenExecutions, ...s.fills.flatMap(f => f.execId ? [f.execId] : [])])];
    state.asOf = s.fetchedAt; state.usedPct = used; state.capPct = cap; state.moveAbovePct = reading.moveAbovePct!;
    if (!o.dryRun) {
      saveLevelJson(o.root, STATE, state);
      for (const a of pending) {
        if (o.signal.aborted) a.outcome = "failed";
        else try { a.outcome = await o.send("telegram", { text: a.text }, o.signal); } catch { a.outcome = "uncertain"; }
        saveLevelJson(o.root, STATE, state);
      }
    }
    if (troubled()) status.error = "A play-money warning failed or its delivery is uncertain. It will not be retried.";
    if (!o.dryRun) saveLevelJson(o.root, STATUS, status);
  } catch {
    status.error = "Play-money check failed; retained state must be checked. No uncertain warning will be replayed.";
  }
  return status;
}

export function readPlayMoneyWatch(root: string, _bookRoot?: string) {
  const reading = readPlayMoney(undefined, "saved", undefined, root);
  try {
    const state = readPlayMoneyState(root);
    let status: PlayWatchStatus | null = null;
    try { status = JSON.parse(ownedText(join(root, STATUS))); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (status && (!Number.isFinite(Date.parse(status.checkedAt)) || !status.reading || status.error !== undefined && typeof status.error !== "string")) throw new Error();
    const uncertain = state.attempts.some(a => ["failed", "uncertain"].includes(a.outcome));
    return { reading, checkedAt: status?.checkedAt ?? null, error: uncertain ? "A play-money warning failed or its delivery is uncertain. It will not be retried." : status?.error, attempts: state.attempts };
  } catch { return { reading, checkedAt: null, error: "Play-money warning state cannot be read; no warning will be replayed.", attempts: [] as PlayAttempt[] }; }
}

import { deskTimeZone } from "./config";
import { z } from "zod";
import { sessionClock, usRegularCloseMinute } from "./data/volume";
import { sessionInstant } from "./price-watch-model";

const positive = z.number().finite().positive();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s);
const symbol = z.string().regex(/^[A-Z][A-Z0-9.]{0,14}$/);
const leg = z.object({ expiry: day, right: z.enum(["C", "P"]), strike: positive, ratio: z.number().int().min(1).max(10), side: z.enum(["BUY", "SELL"]) }).strict();
export const orderTermsSchema = z.object({
  ideaId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), mode: z.literal("paper"),
  instrument: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("stock"), symbol, currency: z.literal("USD") }).strict(),
    z.object({ kind: z.literal("option"), symbol, currency: z.literal("USD"), expiry: day, right: z.enum(["C", "P"]), strike: positive }).strict(),
    z.object({ kind: z.literal("combo"), symbol, currency: z.literal("USD"), legs: z.array(leg).min(2).max(4) }).strict(),
  ]),
  side: z.enum(["BUY", "SELL"]), quantity: z.number().int().min(1).max(1_000_000), bound: positive,
  tif: z.enum(["DAY", "GTD"]), endDate: day, allowOpening30Minutes: z.boolean().default(false),
  conditions: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("price"), op: z.enum(["<=", ">="]), value: positive }).strict(),
    z.object({ kind: z.literal("change"), op: z.enum(["<", ">"]), value: z.number().finite().min(-100).max(100) }).strict(),
    z.object({ kind: z.literal("time"), after: z.string().regex(/^\d{2}:\d{2}$/).refine(s => +s.slice(0, 2) < 24 && +s.slice(3) < 60) }).strict(),
  ])).max(6),
}).strict();
export type OrderTerms = z.infer<typeof orderTermsSchema>;
export type OrderQuote = { bid: number; ask: number; at: number; live: boolean; tick: number; increments?: { lowEdge: number; increment: number }[]; last?: number; close?: number; lastAt?: number };
export type OrderPolicy = { enabled: boolean; allowedMode: "paper"; maxOrderPctPortfolio: number; maxTransmittedPerDay: number; maxSpreadPct: number };
export function orderPolicy(raw: unknown): OrderPolicy {
  return z.object({ enabled: z.boolean().default(false), allowedMode: z.literal("paper").default("paper"),
    maxOrderPctPortfolio: positive.max(100).default(10), maxTransmittedPerDay: z.number().int().min(1).max(1000).default(20),
    maxSpreadPct: positive.max(100).default(10),
  }).parse(raw ?? {});
}
export function parseOrderTerms(raw: unknown): OrderTerms {
  if ((raw as { mode?: unknown })?.mode !== "paper") throw new Error("Live orders are refused. This installation supports paper orders only.");
  const t = orderTermsSchema.parse(raw);
  const expiries = t.instrument.kind === "stock" ? [] : t.instrument.kind === "option" ? [t.instrument.expiry] : t.instrument.legs.map(l => l.expiry);
  if (expiries.some(d => d < t.endDate)) throw new Error("Order end date cannot follow an option expiry.");
  if (t.instrument.kind === "combo" && new Set(t.instrument.legs.map(l => `${l.expiry}:${l.right}:${l.strike}`)).size !== t.instrument.legs.length) throw new Error("Duplicate combo legs are refused.");
  if (!Number.isFinite(capitalRequired(t))) throw new Error("Order capital is outside finite bounds."); // Refuse unbounded exposure before an owner can arm a proposal.
  return t;
}
export const localDay = (at: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(at);
export function regularSession(at: number) {
  const c = sessionClock(new Date(at).toISOString()), close = usRegularCloseMinute(c.date);
  return { day: c.date, minute: c.minute, open: close !== undefined && c.minute >= 570 && c.minute < close, closeAt: close === undefined ? 0 : sessionInstant(c.date, close) };
}
export function usableQuote(q: OrderQuote, now: number, maxSpreadPct: number) {
  const mid = (q.bid + q.ask) / 2;
  return q.live && Number.isFinite(q.at) && q.at <= now && now - q.at <= 60_000 && Number.isFinite(q.bid) && Number.isFinite(q.ask)
    && q.bid >= 0 && q.ask > 0 && q.bid <= q.ask && Number.isFinite(q.tick) && q.tick > 0 && mid > 0 && (q.ask - q.bid) / mid * 100 <= maxSpreadPct;
}
export function conditionsHold(t: OrderTerms, q: OrderQuote, now: number) {
  const session = regularSession(now);
  if (!session.open || !t.allowOpening30Minutes && session.minute < 600) return false;
  return t.conditions.every(c => {
    if (c.kind === "time") return session.minute >= +c.after.slice(0, 2) * 60 + +c.after.slice(3);
    if (!(q.live && Number.isFinite(q.last) && q.last! > 0 && Number.isFinite(q.lastAt) && q.lastAt! <= now && now - q.lastAt! <= 60_000)) return false;
    if (c.kind === "price") return c.op === "<=" ? q.last! <= c.value : q.last! >= c.value;
    if (!(Number.isFinite(q.close) && q.close! > 0)) return false;
    const change = (q.last! / q.close! - 1) * 100;
    return c.op === "<" ? change < c.value : change > c.value;
  });
}
/** Round toward the owner's side; a bound between ticks never gets rounded through. */
export function limitPrice(t: OrderTerms, q: OrderQuote, previous?: number) {
  const mid = (q.bid + q.ask) / 2, buy = t.side === "BUY";
  const stepAt = (price: number) => q.increments?.filter(r => r.lowEdge <= price).sort((a, b) => a.lowEdge - b.lowEdge).at(-1)?.increment ?? q.tick;
  const step = stepAt(previous ?? mid);
  const target = previous === undefined ? mid : buy ? Math.min(previous + step, q.ask) : Math.max(previous - step, q.bid);
  const bounded = buy ? Math.min(target, t.bound) : Math.max(target, t.bound);
  const tick = stepAt(bounded);
  const ticks = buy ? Math.floor((bounded + 1e-10) / tick) : Math.ceil((bounded - 1e-10) / tick);
  const price = Number((ticks * tick).toFixed(8));
  if (!(price > 0) || buy && price > t.bound + 1e-9 || !buy && price < t.bound - 1e-9) throw new Error("No positive tick inside the agreed bound.");
  return price;
}
/** Gross put collateral, long premium, and bounded expiry loss; never treat premium received as capital. */
export function capitalRequired(t: OrderTerms, quantity = t.quantity) {
  if (t.instrument.kind === "stock") return quantity * t.bound;
  const mult = t.side === "BUY" ? 1 : -1;
  const legs = t.instrument.kind === "option" ? [{ ...t.instrument, ratio: 1, side: "BUY" as const }] : t.instrument.legs;
  const debit = t.bound * mult;
  let risk = 0, collateral = 0;
  for (const expiry of new Set(legs.map(l => l.expiry))) {
    const group = legs.filter(l => l.expiry === expiry);
    const sign = (l: typeof group[number]) => (l.side === "BUY" ? 1 : -1) * mult * l.ratio;
    if (group.filter(l => l.right === "C").reduce((sum, l) => sum + sign(l), 0) < 0) throw new Error("Unbounded short-call exposure is refused.");
    const payout = (s: number) => group.reduce((sum, l) => sum + sign(l) * Math.max(l.right === "C" ? s - l.strike : l.strike - s, 0), 0);
    risk += Math.max(0, -Math.min(...[0, ...group.map(l => l.strike)].map(payout)));
    collateral += group.filter(l => l.right === "P" && sign(l) < 0).reduce((sum, l) => sum - sign(l) * l.strike, 0);
  }
  return Math.max(collateral, Math.max(0, debit) + risk) * 100 * quantity;
}
export function orderSummary(id: string, t: OrderTerms) {
  const i = t.instrument, name = i.kind === "stock" ? `${i.symbol} shares` : i.kind === "option" ? `${i.symbol} ${i.expiry} ${i.strike} ${i.right}`
    : `${i.symbol} combo (${i.legs.map(l => `${l.side} ${l.ratio} × ${l.expiry} ${l.strike} ${l.right}`).join("; ")}); leg sides are for a BUY combo`;
  const conditions = t.conditions.map(c => c.kind === "time" ? `after ${c.after} New York each day` : c.kind === "price" ? `underlying ${c.op} ${c.value}` : `daily change ${c.op} ${c.value}%`).join(" AND ") || "no extra price trigger";
  return `PAPER ORDER: ${t.side} ${t.quantity} ${name}. ${t.side === "BUY" ? "Buy cap" : "Sell floor"} ${t.bound} USD. ${t.tif}, ends ${t.endDate} (New York). ${conditions}.\nFresh live quotes only; ${t.allowOpening30Minutes ? "opening half-hour allowed" : "wait until 10:00 New York"}. Start at tick-rounded midpoint, move one tick toward the other side about every 30–60 seconds, never past your bound. Each attempt expires after 10 minutes; at most one attempt a day, later days may retry remaining quantity until the end date. Conditions are checked at each poll; fills between polls remain possible.\nReply exactly: yes ORDER ${id}\nAn alarm agreement does not authorize this order. Stop with: stop orders`;
}

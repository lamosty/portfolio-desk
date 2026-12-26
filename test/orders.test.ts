import { useTelegramOwner } from "./fixtures/telegram-owner";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrderStore, type Attempt } from "../src/orders-store";
import { capitalRequired, limitPrice, orderPolicy, parseOrderTerms, type OrderTerms, type OrderQuote } from "../src/orders-model";
import { runOrders, type BrokerBook, type OrderBroker } from "../src/orders-runner";
import type { Decision } from "../src/price-watch-model";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const start = Date.parse("2027-02-10T15:01:00Z");
const idea: Decision = { id: "synthetic", symbol: "SYN", source: "interactive", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic test.", createdAt: "2027-02-10T14:00:00Z" };
function terms(overrides: Partial<OrderTerms> = {}): OrderTerms { return parseOrderTerms({ ideaId: "synthetic", mode: "paper", instrument: { kind: "stock", symbol: "SYN", currency: "USD" }, side: "BUY", quantity: 2, bound: 100, tif: "GTD", endDate: "2027-02-12", conditions: [{ kind: "price", op: "<=", value: 100 }, { kind: "change", op: "<", value: 0 }, { kind: "time", after: "10:00" }], ...overrides }); }
const quote = (at: number): OrderQuote => ({ bid: 98, ask: 99, tick: 0.01, at, live: true, last: 98.5, lastAt: at, close: 101 });
class Fake implements OrderBroker {
  time = start; calls: string[] = []; placeLost = false; quoteLost = false; onQuote?: () => void;
  book: BrokerBook = { paper: true, navUsd: 10000, orders: [], fills: [], stockShares: {} };
  q = quote(start);
  async snapshot() { return structuredClone(this.book); }
  async quotes() { this.onQuote?.(); if (this.quoteLost) throw new Error("fake"); return { underlying: this.q, instrument: this.q }; }
  nextOrderId() { return 100 + this.calls.filter(c => c === "place").length; }
  async place(a: Attempt) { this.calls.push("place"); this.book.orders.push({ ref: a.ref, orderId: a.orderId, status: "open", filled: 0, quantity: a.quantity, price: a.price }); if (this.placeLost) throw new Error("lost ack"); }
  async modify(a: Attempt) { this.calls.push("modify"); this.book.orders.find(o => o.ref === a.ref)!.price = a.price; }
  async cancel() { this.calls.push("cancel"); }
  advance(ms: number) { this.time += ms; this.q = quote(this.time); }
}
const policy = orderPolicy({ enabled: true });
function setup(t = terms()) {
  const root = mkdtempSync(join(tmpdir(), "orders-")); roots.push(root); mkdirSync(join(root, "telegram"));
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify(idea) + "\n");
  const store = new OrderStore(root), id = store.propose(t, start - 10_000);
  const n = store.claimNotice()!; store.delivered(n, start - 5000);
  const message = { direction: "in" as const, time: new Date(start).toISOString(), text: `yes ORDER ${id}` };
  writeFileSync(join(root, "telegram/thread.jsonl"), JSON.stringify(message) + "\n");
  store.ownerMessage(message, start); const broker = new Fake();
  return { root, store, broker, id, message, tick: () => runOrders(store, broker, policy, () => broker.time) };
}
test("distinct delivered ORDER consent; alarm yes, forwards and changed ideas cannot authorize", () => {
  const { root, store, id, message } = setup();
  expect(store.get(id)?.state).toBe("armed");
  expect(store.ownerMessage({ ...message, text: "Yes, set these alarms" }, start)).toBe(false);
  expect(store.ownerMessage({ ...message, forwarded: true }, start)).toBe(false);
  const id2 = store.propose(terms(), start); const m2 = { ...message, text: `yes ORDER ${id2}` };
  writeFileSync(join(root, "telegram/thread.jsonl"), JSON.stringify(m2) + "\n");
  store.ownerMessage(m2, start); expect(store.get(id2)?.state).toBe("proposed");
  store.close();
});
test("one live attempt; one-tick repricing, durable acceptance after lost response, partial remainder next day", async () => {
  const { root, store, broker, id, tick } = setup(); broker.placeLost = true;
  await tick(); expect(broker.calls).toEqual(["place"]); store.close();
  const reopened = new OrderStore(root);
  const run = () => runOrders(reopened, broker, policy, () => broker.time);
  broker.advance(60_000); await run(); expect(broker.calls).toEqual(["place", "modify"]);
  expect(reopened.get(id)?.attempts[0]?.price).toBe(98.51);
  broker.book.orders[0]!.filled = 1; broker.book.fills = [{ id: "exec", ref: broker.book.orders[0]!.ref, quantity: 1 }];
  broker.advance(600_000); await run(); expect(broker.calls.at(-1)).toBe("cancel");
  broker.book.orders[0]!.status = "cancelled"; await run(); expect(broker.calls.filter(c => c === "place")).toHaveLength(1);
  broker.advance(86400_000); await run(); expect(broker.calls.filter(c => c === "place")).toHaveLength(2);
  expect(broker.book.orders[1]?.quantity).toBe(1); expect(broker.book.orders[1]?.ref).toBe(`oml-desk:${id}:2`);
  broker.book.orders[1]!.filled = 1; broker.book.orders[1]!.status = "filled"; await run();
  expect(reopened.get(id)?.state).toBe("filled"); reopened.close();
});
test("missing broker evidence freezes a claimed send across restart; no duplicate", async () => {
  const { store, broker, tick } = setup(); broker.place = async () => { broker.calls.push("place"); throw new Error(); };
  await tick(); broker.advance(86400_000); await tick(); expect(broker.calls.filter(c => c === "place")).toHaveLength(1); store.close();
});
test("stop flag during quote read prevents transmission; flag cancels known and orphan desk orders only", async () => {
  const { root, store, broker, tick } = setup(); broker.onQuote = () => writeFileSync(join(root, "orders.stop"), "");
  await tick(); expect(broker.calls).toEqual([]); broker.onQuote = undefined;
  broker.book.orders = [{ ref: "oml-desk:orphan:1", orderId: 5, status: "open", quantity: 1, filled: 0, price: 1 }, { ref: "manual", orderId: 6, status: "open", quantity: 1, filled: 0, price: 1 }];
  await tick(); expect(broker.calls).toEqual(["cancel"]); store.close();
});
test("stop during an active quote read cancels that same attempt", async () => {
  const { root, store, broker, tick } = setup(); await tick(); broker.advance(60_000);
  broker.onQuote = () => writeFileSync(join(root, "orders.stop"), "");
  await tick(); expect(broker.calls).toEqual(["place", "cancel"]); store.close();
});
test("a stop arriving during transmission cancels the just-created order before leaving the run", async () => {
  const { root, store, broker, tick } = setup(); const original = broker.place.bind(broker);
  broker.place = async a => { await original(a); writeFileSync(join(root, "orders.stop"), ""); };
  await tick(); expect(broker.calls).toEqual(["place", "cancel"]); store.close();
});
for (const phase of ["place", "modify"] as const) test(`a stop still cancels when the ${phase} acknowledgement is lost`, async () => {
  const { root, store, broker, tick } = setup();
  if (phase === "modify") { await tick(); broker.advance(60_000); }
  const original = broker[phase].bind(broker);
  broker[phase] = async a => { await original(a); writeFileSync(join(root, "orders.stop"), ""); throw new Error("lost acknowledgement"); };
  await tick(); expect(broker.calls.at(-1)).toBe("cancel"); expect(store.all()[0]?.attempts[0]?.state).toBe("cancelling");
  expect(broker.calls.filter(c => c === "place")).toHaveLength(1); store.close();
});
test("failed fill reconciliation still cancels open desk orders and never creates another attempt", async () => {
  const { store, broker, tick } = setup(); await tick(); broker.book.reconciled = false;
  broker.advance(60_000); await tick(); expect(broker.calls).toEqual(["place", "cancel"]); store.close();
});
test("covered shares reserve both manual and newly sent stock sells", async () => {
  const { root, store, broker, tick } = setup(terms({ side: "SELL", quantity: 8 }));
  broker.book.stockShares.SYN = 10;
  const id2 = store.propose(terms({ side: "SELL", quantity: 8 }), start - 1000);
  while (true) { const n = store.claimNotice(); if (!n) break; store.delivered(n, start - 500); }
  const message = { direction: "in" as const, time: new Date(start).toISOString(), text: `yes ORDER ${id2}` };
  appendFileSync(join(root, "telegram/thread.jsonl"), JSON.stringify(message) + "\n"); store.ownerMessage(message, start);
  await tick(); expect(broker.calls.filter(c => c === "place")).toHaveLength(1); expect(store.get(id2)?.state).toBe("retired"); store.close();
  const s = setup(terms({ side: "SELL", quantity: 8 })); s.broker.book.stockShares.SYN = 10;
  s.broker.book.orders.push({ ref: "manual", orderId: 8, quantity: 3, filled: 0, status: "open", price: 100, symbol: "SYN", secType: "STK", side: "SELL" });
  await s.tick(); expect(s.broker.calls).toEqual([]); s.store.close();
});
test("an unresolved sell missing from the broker snapshot keeps its share reservation after restart", async () => {
  const { root, store, broker, tick } = setup(terms({ side: "SELL", quantity: 8 })); broker.book.stockShares.SYN = 10;
  broker.place = async () => { broker.calls.push("place"); throw new Error("uncertain send"); }; await tick(); store.close();
  const reopened = new OrderStore(root), id = reopened.propose(terms({ side: "SELL", quantity: 8 }), start);
  while (true) { const n = reopened.claimNotice(); if (!n) break; reopened.delivered(n, start); }
  const m = { direction: "in" as const, time: new Date(start + 1000).toISOString(), text: `yes ORDER ${id}` };
  appendFileSync(join(root, "telegram/thread.jsonl"), JSON.stringify(m) + "\n"); reopened.ownerMessage(m, start + 1000);
  broker.advance(60_000); await runOrders(reopened, broker, policy, () => broker.time);
  expect(broker.calls.filter(c => c === "place")).toHaveLength(1); expect(reopened.get(id)?.state).toBe("retired"); reopened.close();
});
test("any amendment, even a reference repricing, retires consent and cancels a resting order", async () => {
  const { root, store, broker, id, tick } = setup(); await tick();
  writeFileSync(join(root, "ideas.jsonl"), [idea, { ...idea, id: "amended", amends: idea.id, createdAt: "2027-02-10T15:02:00Z", thesis: "Changed price reference." }].map(i => JSON.stringify(i) + "\n").join(""));
  await tick(); expect(store.get(id)?.state).toBe("retired"); expect(broker.calls.at(-1)).toBe("cancel"); store.close();
});
test("a bad legacy consent cannot prevent a later attempt's expiry cancellation", async () => {
  const { store, broker, id, tick } = setup(); await tick();
  const current = store.get(id)!;
  const invalid = structuredClone(current); invalid.id = "badlegacy"; invalid.attempts = [];
  invalid.terms.instrument = { kind: "option", symbol: "SYN", currency: "USD", expiry: "2027-03-19", strike: 80, right: "C" }; invalid.terms.side = "SELL";
  // Deliberately corrupt historical data, beyond what the new proposal parser accepts.
  store.db.query("DELETE FROM consents").run(); store.save(invalid); store.save(current);
  broker.advance(600_000); await tick(); expect(broker.calls.at(-1)).toBe("cancel"); store.close();
});
test("private daily cap counts uncertain attempts and file stop stays latched after removal", async () => {
  const { root, store, broker, tick } = setup();
  await runOrders(store, broker, { ...policy, maxTransmittedPerDay: 1 }, () => broker.time); expect(broker.calls).toEqual(["place"]);
  writeFileSync(join(root, "orders.stop"), ""); await tick(); rmSync(join(root, "orders.stop"));
  broker.book.orders[0]!.status = "cancelled"; broker.advance(86400_000); await tick(); expect(broker.calls.filter(c => c === "place")).toHaveLength(1); expect(store.getSetting("stopped")).toBe("yes"); store.close();
});
for (const kind of ["opening", "delayed", "wide", "missing", "stale", "not-red", "over-price", "live", "cap"] as const) test(`refuses unsafe entry: ${kind}`, async () => {
  const { store, broker, tick } = setup();
  if (kind === "opening") broker.time -= 5 * 60_000;
  if (kind === "delayed") broker.q.live = false;
  if (kind === "wide") broker.q.bid = 70;
  if (kind === "missing") broker.q.ask = NaN;
  if (kind === "stale") broker.time += 61_000;
  if (kind === "not-red") broker.q.close = 90;
  if (kind === "over-price") broker.q.last = 105;
  if (kind === "live") broker.book.paper = false;
  if (kind === "cap") broker.book.navUsd = 10;
  await tick(); expect(broker.calls).toEqual([]); store.close();
});
test("tick rounding respects buy cap and sell floor; short puts use collateral and call spreads bounded loss", () => {
  expect(limitPrice(terms({ bound: 98.503 }), quote(start))).toBe(98.5);
  expect(limitPrice(terms({ side: "SELL", bound: 98.503 }), quote(start))).toBe(98.51);
  const tiered = { ...quote(start), bid: 2.4, ask: 3.1, increments: [{ lowEdge: 0, increment: 0.01 }, { lowEdge: 3, increment: 0.05 }] };
  expect(limitPrice(terms({ bound: 5.9 }), tiered, 2.75)).toBe(2.76);
  expect(limitPrice(terms({ bound: 5.9 }), tiered, 2.99)).toBe(3);
  expect(limitPrice(terms({ bound: 5.9 }), tiered, 3)).toBe(3.05);
  const opt = { kind: "option", symbol: "SYN", currency: "USD", expiry: "2027-03-19", right: "P", strike: 80 } as const;
  expect(capitalRequired(terms({ instrument: opt, side: "SELL", bound: 2 }))).toBe(16000);
  expect(() => capitalRequired(terms({ instrument: { ...opt, right: "C" }, side: "SELL" }))).toThrow("Unbounded");
  const spread = terms({ instrument: { kind: "combo", symbol: "SYN", currency: "USD", legs: [{ expiry: "2027-03-19", right: "C", strike: 110, ratio: 1, side: "BUY" }, { expiry: "2027-03-19", right: "C", strike: 120, ratio: 1, side: "SELL" }] }, bound: 2 });
  expect(capitalRequired(spread)).toBe(400);
  expect(() => parseOrderTerms({ ...spread, mode: "live" })).toThrow("Live orders are refused");
});

useTelegramOwner("7");

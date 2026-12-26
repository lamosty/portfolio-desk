import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { EventName, SecType, OrderAction, OrderType, type IBApi, type Contract, type Order } from "@stoqey/ib";
import { PaperIBKR, paperConnectionSchema, paperLimitOrder } from "../src/data/ibkr-orders";
import { parseOrderTerms, usableQuote } from "../src/orders-model";
import { BrokerRejection } from "../src/orders-runner";
import type { Attempt } from "../src/orders-store";
const account = "DU" + "000000"; // Synthetic broker identity, never owner data.
const terms = () => parseOrderTerms({ ideaId: "synthetic", mode: "paper", instrument: { kind: "stock", symbol: "SYN", currency: "USD" }, side: "BUY", quantity: 2, bound: 100, tif: "GTD", endDate: "2027-02-12", conditions: [] });
class Wire extends EventEmitter {
  optionDate: string | undefined;
  paper = true; comboMissing = false; delayed = false; reject = false;
  sent: { id: number; contract: Contract; order: Order }[] = []; cancels: number[] = [];
  completed = false;
  positions = [10]; manualOrders = false; executionsUnavailable = false;
  connect() { this.emit(EventName.nextValidId, 100); }
  disconnect() {}
  reqManagedAccts() { this.emit(EventName.managedAccounts, this.paper ? account : "not-paper"); }
  reqAllOpenOrders() {
    if (this.manualOrders) for (const permId of [1, 2]) this.emit(EventName.openOrder, 0, { symbol: "SYN", secType: SecType.STK }, { permId, clientId: 0, account, totalQuantity: 4, action: OrderAction.SELL, lmtPrice: 99 }, { status: "Submitted" });
    this.emit(EventName.openOrderEnd);
  }
  reqCompletedOrders() {
    if (this.completed) this.emit(EventName.completedOrder, { symbol: "SYN", secType: SecType.BAG }, { account, orderRef: "oml-desk:synthetic:1", totalQuantity: 2, filledQuantity: 1, lmtPrice: 2 }, { status: "Cancelled", completedStatus: "Cancelled" });
    this.emit(EventName.completedOrdersEnd);
  }
  reqExecutions(id: number) {
    if (this.executionsUnavailable) { this.emit(EventName.error, new Error("synthetic read failure"), 321, id); return; }
    if (this.completed) {
      for (const [secType, execId] of [[SecType.BAG, "bag"], [SecType.OPT, "leg1"], [SecType.OPT, "leg2"]]) this.emit(EventName.execDetails, id, { secType }, { acctNumber: account, orderRef: "oml-desk:synthetic:1", orderId: 100, shares: 1, execId });
    }
    this.emit(EventName.execDetailsEnd, id);
  }
  reqAccountUpdates(sub: boolean) {
    if (!sub) return;
    this.emit(EventName.updateAccountValue, "NetLiquidation", "8000", "EUR", account);
    this.emit(EventName.updateAccountValue, "ExchangeRate", "0.8", "USD", account);
    for (const quantity of this.positions) this.emit(EventName.updatePortfolio, { conId: 1, secType: SecType.STK, symbol: "SYN", currency: "USD" }, quantity, 0, 0, 0, 0, 0, account);
    this.emit(EventName.accountDownloadEnd, account);
  }
  reqContractDetails(id: number, c: Contract) {
    const option = c.secType === SecType.OPT;
    this.emit(EventName.contractDetails, id, { contract: { ...c, conId: option ? c.strike : 1, ...(option ? { localSymbol: `SYN270319${c.right}00100000`, lastTradeDateOrContractMonth: this.optionDate ?? c.lastTradeDateOrContractMonth } : {}) }, minTick: 0.01, validExchanges: "SMART", marketRuleIds: "1", ...(option ? { underConId: 1 } : {}) });
    this.emit(EventName.contractDetailsEnd, id);
  }
  reqMarketDataType() {}
  reqMktData(id: number, c: Contract) {
    this.emit(EventName.marketDataType, id, this.delayed ? 3 : 1); this.emit(EventName.tickReqParams, id, 0.01);
    if (c.secType === SecType.BAG && this.comboMissing) { this.emit(EventName.tickPrice, id, 1, -1); this.emit(EventName.tickPrice, id, 2, -1); }
    else {
      const mid = c.secType === SecType.STK ? 99 : c.secType === SecType.BAG ? 2 : c.strike === 110 ? 4 : 2;
      this.emit(EventName.tickPrice, id, 1, mid - 0.01); this.emit(EventName.tickPrice, id, 2, mid + 0.01);
    }
    this.emit(EventName.tickPrice, id, 4, 99); this.emit(EventName.tickPrice, id, 9, 100);
    this.emit(EventName.tickString, id, 45, String(Date.now() / 1000)); this.emit(EventName.tickSnapshotEnd, id);
  }
  cancelMktData() {}
  reqMarketRule(id: number) { this.emit(EventName.marketRule, id, [{ lowEdge: 0, increment: 0.01 }, { lowEdge: 200, increment: 0.05 }]); }
  placeOrder(id: number, c: Contract, order: Order) {
    this.sent.push({ id, contract: c, order });
    if (this.reject) this.emit(EventName.error, new Error("private broker text"), 201, id);
    else this.emit(EventName.orderStatus, id, "Submitted", 0, 2, 0);
  }
  cancelOrder(id: number) { this.cancels.push(id); this.emit(EventName.orderStatus, id, "Cancelled", 0, 2, 0); }
}
const broker = (wire: Wire, known = new Map<string, number>()) => new PaperIBKR(wire as unknown as IBApi, paperConnectionSchema.parse({ account }), AbortSignal.timeout(5000), known);
test("paper-only identity/port gates and explicit LMT with broker-side ten-minute UTC expiry", async () => {
  const w = new Wire(), b = broker(w); await b.connect();
  const book = await b.snapshot(); expect(book.paper).toBe(true); expect(book.navUsd).toBe(10000); expect(book.stockShares.SYN).toBe(10);
  expect(paperConnectionSchema.safeParse({ account, port: 4001 }).success).toBe(false);
  const a: Attempt = { n: 1, ref: "oml-desk:synthetic:1", day: "2027-02-10", orderId: b.nextOrderId(), quantity: 2, filled: 0, price: 99, startedAt: Date.now(), expiresAt: Date.now() + 600000, changedAt: Date.now(), state: "claimed" };
  await b.quotes(terms()); await b.place(a, terms(), () => {});
  const o = w.sent[0]!.order;
  expect(o.orderType).toBe(OrderType.LMT); expect(o.tif).toBe("GTD"); expect(o.outsideRth).toBe(false); expect(o.goodTillDate).toMatch(/^\d{8}-\d{2}:\d{2}:\d{2}$/); expect(o.orderRef).toBe(a.ref);
  await b.cancel(a); expect(w.cancels).toEqual([a.orderId]);
  const live = new Wire(); live.paper = false; await expect(broker(live).connect()).rejects.toThrow("Live orders are refused");
});
test("BAG uses exact legs, prefers combo bid/ask and falls back to leg-sum with fresh provenance", async () => {
  const t = parseOrderTerms({ ...terms(), bound: 3, instrument: { kind: "combo", symbol: "SYN", currency: "USD", legs: [{ expiry: "2027-03-19", right: "C", strike: 110, ratio: 1, side: "BUY" }, { expiry: "2027-03-19", right: "C", strike: 120, ratio: 1, side: "SELL" }] } });
  const w = new Wire(), b = broker(w); await b.connect();
  const q = await b.quotes(t); expect(q.instrument.bid).toBe(1.99); expect(usableQuote(q.instrument, Date.now(), 10)).toBe(true);
  w.comboMissing = true; const fallback = await b.quotes(t); expect(fallback.instrument.bid).toBeCloseTo(1.98); expect(fallback.instrument.ask).toBeCloseTo(2.02); expect(fallback.instrument.live).toBe(true);
  const a = { n: 1, ref: "oml-desk:synthetic:1", day: "2027-02-10", orderId: 100, quantity: 2, filled: 0, price: 2, startedAt: Date.now(), expiresAt: Date.now() + 600000, changedAt: Date.now(), state: "claimed" as const };
  await b.place(a, t, () => {}); expect(w.sent[0]!.contract.secType).toBe(SecType.BAG); expect(w.sent[0]!.contract.comboLegs?.map(l => l.action)).toEqual([OrderAction.BUY, OrderAction.SELL]);
});
test("completed orders without API IDs reconcile through durable orderRef and BAG legs never double-count", async () => {
  const w = new Wire(); w.completed = true; const b = broker(w, new Map([["oml-desk:synthetic:1", 100]])); await b.connect();
  const book = await b.snapshot(); expect(book.orders[0]?.orderId).toBe(100); expect(book.orders[0]?.filled).toBe(1); expect(book.orders[0]?.status).toBe("cancelled"); expect(book.fills).toHaveLength(1);
});
test("absolute portfolio callbacks replace prior quantities; distinct manual orderId zero sells retain both reservations", async () => {
  const w = new Wire(); w.positions = [10, 7]; w.manualOrders = true; const b = broker(w); await b.connect();
  const book = await b.snapshot(); expect(book.stockShares.SYN).toBe(7); expect(book.orders).toHaveLength(2);
  expect(book.orders.reduce((sum, o) => sum + o.quantity - o.filled, 0)).toBe(8);
});
test("execution-read failure retains the open-order book for cancellation, without certifying fill reconciliation", async () => {
  const w = new Wire(); w.manualOrders = true; w.executionsUnavailable = true; const b = broker(w); await b.connect();
  const book = await b.snapshot(); expect(book.reconciled).toBe(false); expect(book.orders).toHaveLength(2);
});
test("a final write guard or broker rejection prevents a silently successful transmission", async () => {
  const w = new Wire(), b = broker(w); await b.connect();
  const a: Attempt = { n: 1, ref: "oml-desk:synthetic:1", day: "2027-02-10", orderId: 100, quantity: 2, filled: 0, price: 99, startedAt: Date.now(), expiresAt: Date.now() + 600000, changedAt: Date.now(), state: "claimed" };
  await b.quotes(terms()); await expect(b.place(a, terms(), () => { throw new Error(); })).rejects.toThrow(); expect(w.sent).toHaveLength(0);
  w.reject = true; await expect(b.place(a, terms(), () => {})).rejects.toBeInstanceOf(BrokerRejection);
});

test("paper option expiry uses the same strict broker date rule", async () => {
 const t=parseOrderTerms({...terms(),instrument:{kind:"option",symbol:"SYN",currency:"USD",expiry:"2027-03-19",right:"C",strike:100}});
 for(const value of ["20270319", "20270319 16:00:00 US/Eastern", "20270318 16:00:00 US/Eastern", "20270318", "20270319 arbitrary", "20270319 16:00 US/Eastern"]) {
  const w=new Wire();w.optionDate=value;const b=broker(w);await b.connect();
  if(["20270319", "20270319 16:00:00 US/Eastern"].includes(value))expect((await b.quotes(t)).instrument.live).toBe(true);
  else await expect(b.quotes(t)).rejects.toThrow("Paper option definition differs");
  b.disconnect();
 }
});

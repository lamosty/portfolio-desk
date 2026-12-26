import { IBApi, EventName, SecType, OptionType, OrderAction, OrderType, TimeInForce, type Contract, type ContractDetails, type Order, type OrderState, type Execution } from "@stoqey/ib";
import { z } from "zod";
import type { OrderQuote, OrderTerms } from "../orders-model";
import type { Attempt } from "../orders-store";
import { BrokerRejection, type BrokerBook, type BrokerOrder, type OrderBroker } from "../orders-runner";
import { brokerContractDate } from "./ibkr-contract-date";

// This writer has its OWN explicit private endpoint and stable client ID. Never reuse the
// analyst's connection helper: it transparently retries reads after reconnection.
export const paperConnectionSchema = z.object({ host: z.string().min(1).max(253).default("127.0.0.1"), port: z.number().int().min(1).max(65535).default(4002),
  clientId: z.number().int().min(1).max(9999).default(87), account: z.string().regex(/^DU\d+$/) }).strict().refine(c => ![4001, 7496].includes(c.port), "A live gateway port is refused.");
type Connection = z.infer<typeof paperConnectionSchema>;
type Resolved = { underlying: Contract; contract: Contract; legs: Contract[]; detail?: ContractDetails };
const terminal = (s: string): BrokerOrder["status"] => /^(Filled)$/i.test(s) ? "filled" : /^(Cancelled|ApiCancelled|Expired)$/i.test(s) ? "cancelled" : /^Rejected$/i.test(s) ? "rejected" : "open";
const utc = (at: number) => new Date(at).toISOString().slice(0, 19).replaceAll("-", "").replace("T", "-");
export function paperLimitOrder(a: Attempt, t: OrderTerms, account: string): Order {
  return { account, action: t.side === "BUY" ? OrderAction.BUY : OrderAction.SELL, orderType: OrderType.LMT, totalQuantity: a.quantity,
    lmtPrice: a.price, tif: TimeInForce.GTD, goodTillDate: utc(a.expiresAt), outsideRth: false, transmit: true, orderRef: a.ref };
}

export class PaperIBKR implements OrderBroker {
  private id = 72000;
  private nextId = 0;
  private broken = false;
  private readonly resolved = new Map<string, Resolved>();
  private readonly orders = new Map<string, BrokerOrder>();
  private readonly orderClients = new Map<string, number>();
  constructor(private readonly ib: IBApi, private readonly connection: Connection, private readonly signal: AbortSignal, private readonly knownOrders = new Map<string, number>()) {
    ib.on(EventName.error, (_e, code) => { if ([1100, 2110, 502, 504, 326].includes(Number(code))) this.broken = true; });
    ib.on(EventName.info, (_m, code) => { if ([1100, 2110].includes(Number(code))) this.broken = true; });
    ib.on(EventName.disconnected, () => { this.broken = true; });
    ib.on(EventName.orderStatus, (id, status, filled, _remaining, _avg, permId, _parent, _last, clientId) => {
      const matches = [...this.orders].filter(([key, o]) => permId && permId > 0 ? key === `perm:${permId}` : o.orderId === id && this.orderClients.get(key) === (clientId ?? this.connection.clientId));
      // Unbound manual orders can share API orderId zero. An ambiguous status must
      // never release two independent share reservations from one fill callback.
      if (matches.length === 1) { const o = matches[0]![1]; o.status = terminal(String(status)); o.filled = filled; }
    });
  }
  private check() { this.signal.throwIfAborted(); if (this.broken) throw new Error("Paper broker disconnected."); }
  private request<T>(work: (on: (event: EventName, listener: (...args: any[]) => void) => void, done: (value: T) => void, fail: (error?: Error) => void) => void, ms = 5000): Promise<T> {
    this.check();
    return new Promise((resolve, reject) => {
      const listeners: [EventName, (...args: any[]) => void][] = [];
      let ended = false;
      const finish = (ok: boolean, value?: T, error?: Error) => { if (ended) return; ended = true; clearTimeout(timer); this.signal.removeEventListener("abort", abort); for (const [e, fn] of listeners) this.ib.off(e, fn); ok ? resolve(value!) : reject(error ?? new Error("Paper broker request unavailable.")); };
      const abort = () => finish(false), timer = setTimeout(abort, ms);
      this.signal.addEventListener("abort", abort, { once: true });
      const on = (event: EventName, fn: (...args: any[]) => void) => { listeners.push([event, fn]); (this.ib.on as any)(event, fn); };
      on(EventName.error, (_e, code) => { if ([1100, 2110, 502, 504, 326].includes(Number(code))) abort(); });
      try { work(on, v => finish(true, v), e => finish(false, undefined, e)); } catch { abort(); }
    });
  }
  async connect() {
    await this.request<void>((on, done) => {
      on(EventName.nextValidId, (id: number) => { this.nextId = id; done(); }); this.ib.connect(this.connection.clientId);
    });
    const accounts = await this.request<string[]>((on, done) => { on(EventName.managedAccounts, (s: string) => done(s.split(",").map(a => a.trim()))); this.ib.reqManagedAccts(); });
    if (!accounts.length || accounts.some(a => !/^DU\d+$/.test(a)) || !accounts.includes(this.connection.account)) throw new Error("Live orders are refused. Connect the configured paper account only.");
  }
  disconnect() { this.ib.disconnect(); }
  nextOrderId() { this.check(); if (!Number.isSafeInteger(this.nextId) || this.nextId < 1) throw new Error("Paper order ID unavailable."); return this.nextId++; }
  async snapshot(): Promise<BrokerBook> {
    this.check(); this.orders.clear(); this.orderClients.clear();
    const add = (c: Contract, o: Order, state: OrderState) => {
      if (o.account !== this.connection.account) return;
      // Completed-order packets have a permanent ID and orderRef, but this library's
      // decoder intentionally does not supply API orderId/clientId. Bind only to our
      // durable claim, never infer an ID from array position or the next-valid counter.
      const ref = o.orderRef ?? "";
      const permanent = Number.isSafeInteger(o.permId) && o.permId! > 0 ? `perm:${o.permId}` : undefined;
      const existing = permanent ? this.orders.get(permanent) : [...this.orders.values()].find(v => v.ref === ref && !!ref);
      const id = o.orderId ?? this.knownOrders.get(ref) ?? existing?.orderId;
      if (id === undefined && !ref.startsWith("oml-desk:")) return; // historical manual completion, no open exposure
      if (!Number.isSafeInteger(id) || !Number.isSafeInteger(o.totalQuantity) || !(o.totalQuantity! > 0)) throw new Error("Paper order identity unavailable.");
      const client = o.clientId ?? (ref && this.knownOrders.has(ref) ? this.connection.clientId : -1);
      if (!permanent && id! <= 0) throw new Error("Unbound paper order lacks a permanent identity.");
      const key = permanent ?? `api:${client}:${id}`;
      const previous = this.orders.get(key);
      if (previous && previous.ref !== ref) throw new Error("Paper order ID collision.");
      if (c.secType === SecType.BAG) this.comboRefs.add(ref);
      this.orderClients.set(key, o.clientId ?? this.orderClients.get(key) ?? client);
      this.orders.set(key, { ref, orderId: id!, quantity: o.totalQuantity!, price: o.lmtPrice!, symbol: c.symbol, secType: c.secType, side: o.action,
        filled: Number.isSafeInteger(o.filledQuantity) && o.filledQuantity! >= 0 && o.filledQuantity! <= o.totalQuantity! ? o.filledQuantity! : previous?.filled ?? 0,
        status: terminal(String(state.completedStatus ?? state.status)) });
      if (terminal(String(state.completedStatus ?? state.status)) === "filled") this.orders.get(key)!.filled = o.totalQuantity!;
      this.nextId = Math.max(this.nextId, id! + 1);
    };
    await this.request<void>((on, done, fail) => {
      on(EventName.openOrder, (id: number, c: Contract, o: Order, s: OrderState) => { try { add(c, { ...o, orderId: id }, s); } catch { fail(); } });
      on(EventName.openOrderEnd, done); this.ib.reqAllOpenOrders();
    });
    let reconciled = true;
    try { await this.request<void>((on, done, fail) => {
      on(EventName.completedOrder, (c: Contract, o: Order, s: OrderState) => { try { add(c, o, s); } catch { fail(); } });
      on(EventName.completedOrdersEnd, done); this.ib.reqCompletedOrders(false);
    }); } catch { reconciled = false; }
    const fills: BrokerBook["fills"] = [], req = ++this.id;
    try { await this.request<void>((on, done, fail) => {
      on(EventName.execDetails, (id: number, c: Contract, e: Execution) => {
        if (id !== req || e.acctNumber !== this.connection.account || !e.orderRef?.startsWith("oml-desk:")) return;
        // A BAG execution also reports its option legs. Count only the BAG fill;
        // orderStatus/completed filledQuantity independently corroborate combo units.
        if (c.secType === SecType.OPT && this.comboRef(e.orderRef)) return;
        if (!e.execId || !Number.isSafeInteger(e.shares) || !(e.shares! > 0)) { fail(); return; }
        fills.push({ id: e.execId, ref: e.orderRef, quantity: e.shares! });
      });
      on(EventName.execDetailsEnd, (id: number) => { if (id === req) done(); });
      on(EventName.error, (_e, _code, id: number) => { if (id === req) fail(); }); this.ib.reqExecutions(req, { acctCode: this.connection.account });
    }); } catch { reconciled = false; }
    const values = new Map<string, { value: number; currency: string }>(), stockShares: Record<string, number> = {};
    const positions = new Map<number, { symbol: string; quantity: number }>();
    let accountComplete = false;
    try {
      await this.request<void>((on, done) => {
        on(EventName.updateAccountValue, (key: string, value: string, currency: string, account: string) => { if (account === this.connection.account) values.set(`${key}:${currency}`, { value: Number(value), currency }); });
        on(EventName.updatePortfolio, (c: Contract, quantity: number, _p, _v, _a, _u, _r, account: string) => {
          if (account === this.connection.account && c.secType === SecType.STK && c.symbol && c.currency === "USD" && Number.isSafeInteger(c.conId) && Number.isFinite(quantity))
            positions.set(c.conId!, { symbol: c.symbol, quantity });
        });
        on(EventName.accountDownloadEnd, (account: string) => { if (account === this.connection.account) done(); }); this.ib.reqAccountUpdates(true, this.connection.account);
      });
      accountComplete = true;
    } catch { /* Account-value failure blocks new buys, never cancellation of known open orders. */ }
    finally { this.ib.reqAccountUpdates(false, this.connection.account); }
    for (const p of positions.values()) stockShares[p.symbol] = (stockShares[p.symbol] ?? 0) + p.quantity;
    const nav = [...values].find(([key]) => key.startsWith("NetLiquidation:") && !key.endsWith(":BASE"))?.[1];
    const rate = nav?.currency === "USD" ? 1 : values.get("ExchangeRate:USD")?.value;
    this.check();
    return { paper: true, reconciled, navUsd: accountComplete && nav && rate && rate > 0 ? nav.value / rate : NaN, orders: [...this.orders.values()], fills, stockShares };
  }
  // Populated from open/completed contract definitions, not from execution ordering.
  private readonly comboRefs = new Set<string>();
  private comboRef(ref: string) { return this.comboRefs.has(ref); }
  private async details(c: Contract) {
    const id = ++this.id, rows: ContractDetails[] = [];
    return this.request<ContractDetails[]>((on, done, fail) => {
      on(EventName.contractDetails, (req: number, d: ContractDetails) => { if (req === id) rows.push(d); });
      on(EventName.contractDetailsEnd, (req: number) => { if (req === id) done(rows); });
      on(EventName.error, (_e, _code, req: number) => { if (req === id) fail(); }); this.ib.reqContractDetails(id, c);
    });
  }
  private async resolve(t: OrderTerms): Promise<Resolved> {
    const key = JSON.stringify(t.instrument), cached = this.resolved.get(key); if (cached) return cached;
    const i = t.instrument, base: Contract = { symbol: i.symbol, secType: SecType.STK, exchange: "SMART", currency: "USD" };
    const unique = (rows: ContractDetails[]) => { const r = [...new Map(rows.map(d => [d.contract.conId, d])).values()]; if (r.length !== 1 || !r[0]?.contract.conId) throw new Error("Paper contract is ambiguous or unavailable."); return r[0]; };
    const under = unique(await this.details(base));
    if (under.contract.symbol !== i.symbol || under.contract.secType !== SecType.STK || under.contract.currency !== "USD") throw new Error("Paper underlying contract mismatch.");
    const underlying = { ...under.contract, exchange: "SMART" };
    if (i.kind === "stock") { const r = { underlying, contract: underlying, legs: [], detail: under }; this.resolved.set(key, r); return r; }
    const legs: Contract[] = [], details: ContractDetails[] = [];
    for (const l of i.kind === "option" ? [i] : i.legs) {
      const d = unique(await this.details({ ...base, secType: SecType.OPT, lastTradeDateOrContractMonth: l.expiry.replaceAll("-", ""), right: l.right === "C" ? OptionType.Call : OptionType.Put, strike: l.strike, multiplier: 100 }));
      const c = d.contract, root = String(c.localSymbol ?? "").replaceAll(" ", "").match(/^([A-Z0-9.]+)\d{6}[CP]\d{8}$/)?.[1];
      if (c.symbol !== i.symbol || c.secType !== SecType.OPT || c.currency !== "USD" || Number(c.multiplier) !== 100 || c.strike !== l.strike
        || c.right !== l.right || brokerContractDate(c.lastTradeDateOrContractMonth) !== l.expiry.replaceAll("-", "") || root !== i.symbol || d.underConId !== underlying.conId) throw new Error("Paper option definition differs from the agreed standard contract.");
      legs.push({ ...c, exchange: "SMART" }); details.push(d);
    }
    const contract: Contract = i.kind === "option" ? legs[0]! : { ...base, secType: SecType.BAG, comboLegs: legs.map((c, index) => ({ conId: c.conId!, ratio: i.legs[index]!.ratio, action: i.legs[index]!.side === "BUY" ? OrderAction.BUY : OrderAction.SELL, exchange: "SMART" })) };
    const r = { underlying, contract, legs, detail: i.kind === "option" ? details[0] : undefined }; this.resolved.set(key, r); return r;
  }
  private async ticks(c: Contract, allowEmpty = false): Promise<OrderQuote> {
    const id = ++this.id, q: OrderQuote = { bid: NaN, ask: NaN, at: 0, live: false, tick: NaN };
    let bidAt = 0, askAt = 0;
    try {
      return await this.request<OrderQuote>((on, done, fail) => {
        on(EventName.marketDataType, (req: number, type: number) => { if (req === id) q.live = type === 1; });
        on(EventName.tickReqParams, (req: number, tick: number) => { if (req === id) q.tick = tick; });
        on(EventName.tickPrice, (req: number, field: number, value: number) => {
          if (req !== id) return;
          if (field === 1) { q.bid = value; bidAt = Date.now(); }
          if (field === 2) { q.ask = value; askAt = Date.now(); }
          if (field === 4) q.last = value;
          if (field === 9) q.close = value;
        });
        on(EventName.tickString, (req: number, field: number, value: string) => { if (req === id && field === 45) q.lastAt = Number(value) * 1000; });
        on(EventName.tickSnapshotEnd, (req: number) => { if (req === id) { q.at = Math.min(bidAt, askAt); done(q); } });
        on(EventName.error, (_e, _code, req: number) => { if (req === id) allowEmpty ? done(q) : fail(); });
        this.ib.reqMarketDataType(1); this.ib.reqMktData(id, c, "", true, false);
      }, 12_000);
    } finally { this.ib.cancelMktData(id); }
  }
  private async increment(d: ContractDetails | undefined, q: OrderQuote, bound: number) {
    if (!d) return q.tick; // BAG tick must come from IBKR's own quote parameters.
    const index = d.validExchanges?.split(",").indexOf("SMART") ?? -1;
    const id = Number(d.marketRuleIds?.split(",")[index]);
    if (!(id > 0)) throw new Error("Paper price increment rule unavailable.");
    const increments = await this.request<{ lowEdge: number; increment: number }[]>((on, done) => {
      on(EventName.marketRule, (rule: number, rows: { lowEdge: number; increment: number }[]) => { if (rule === id) done(rows); }); this.ib.reqMarketRule(id);
    });
    if (!increments.length || increments.some(r => !Number.isFinite(r.lowEdge) || r.lowEdge < 0 || !Number.isFinite(r.increment) || r.increment <= 0)) throw new Error("Paper price increments are invalid.");
    q.increments = increments;
    // The midpoint's tier certifies the observation; the runner selects the actual
    // order-price tier for each one-tick step, including crossings of the $3 option tier.
    return increments.filter(r => r.lowEdge <= (q.bid + q.ask) / 2).sort((a, b) => a.lowEdge - b.lowEdge).at(-1)?.increment ?? NaN;
  }
  async quotes(t: OrderTerms) {
    const r = await this.resolve(t);
    // Fetch contracts first, then all price observations concurrently: a four-leg
    // spread must not spend a minute waiting on sequential 11-second snapshots.
    const [underlying, combo, ...legs] = await Promise.all([this.ticks(r.underlying), t.instrument.kind === "stock" ? Promise.resolve(undefined) : this.ticks(r.contract, t.instrument.kind === "combo"),
      ...(t.instrument.kind === "combo" ? r.legs.map(c => this.ticks(c)) : [])]);
    let instrument = t.instrument.kind === "stock" ? underlying : combo!;
    if (t.instrument.kind === "combo" && !(Number.isFinite(instrument.bid) && Number.isFinite(instrument.ask) && instrument.bid >= 0 && instrument.ask > 0)) {
      const i = t.instrument;
      if (!legs.every(l => l.live && Number.isFinite(l.bid) && l.bid >= 0 && l.ask >= l.bid)) throw new Error("Paper combo leg quotes unavailable.");
      const side = (ask: boolean) => legs.reduce((sum, q, index) => { const l = i.legs[index]!, buy = l.side === "BUY"; return sum + (buy ? 1 : -1) * l.ratio * (buy === ask ? q.ask : q.bid); }, 0);
      instrument = { ...instrument, bid: side(false), ask: side(true), at: Math.min(...legs.map(q => q.at)), live: true };
    }
    instrument.tick = await this.increment(r.detail, instrument, t.bound);
    this.check(); return { underlying, instrument };
  }
  private async send(a: Attempt, t: OrderTerms, guard: () => void) {
    const r = await this.resolve(t); this.check();
    await this.request<void>((on, done, fail) => {
      on(EventName.openOrder, (id: number, _c, o: Order, s: OrderState) => { if (id === a.orderId && o.orderRef === a.ref && ["Submitted", "PreSubmitted", "Filled"].includes(String(s.status))) done(); });
      on(EventName.orderStatus, (id: number, status: string) => { if (id === a.orderId && ["Submitted", "PreSubmitted", "Filled"].includes(status)) done(); });
      on(EventName.error, (_e, code, req: number) => { if (req === a.orderId) fail([201, 321, 322, 109, 110, 355].includes(Number(code)) ? new BrokerRejection(Number(code)) : undefined); });
      guard(); this.check();
      if (Date.now() >= a.expiresAt) throw new Error("Paper attempt expired before transmission.");
      const key = `api:${this.connection.clientId}:${a.orderId}`;
      // Retain ownership before the send too: a stop arriving during its acknowledgement
      // must be able to cancel this newly claimed ID without waiting for another download.
      if (![...this.orders.values()].some(o => o.ref === a.ref)) {
        this.orders.set(key, { ref: a.ref, orderId: a.orderId, quantity: a.quantity, filled: 0, price: a.price, status: "open", symbol: t.instrument.symbol, secType: r.contract.secType, side: t.side });
        this.orderClients.set(key, this.connection.clientId);
      }
      this.ib.placeOrder(a.orderId, r.contract, paperLimitOrder(a, t, this.connection.account));
    });
  }
  place(a: Attempt, t: OrderTerms, guard: () => void) { return this.send(a, t, guard); }
  modify(a: Attempt, t: OrderTerms, guard: () => void) { return this.send(a, t, guard); }
  async cancel(o: Pick<BrokerOrder, "orderId" | "ref">) {
    this.check();
    const owned = [...this.orders].some(([key, row]) => row.ref === o.ref && row.orderId === o.orderId && this.orderClients.get(key) === this.connection.clientId);
    if (!o.ref.startsWith("oml-desk:") || !owned) throw new Error("Desk order belongs to another API client; cancel it in the paper gateway.");
    await this.request<void>((on, done, fail) => {
      on(EventName.orderStatus, (id: number, status: string) => { if (id === o.orderId && ["Cancelled", "ApiCancelled", "Filled"].includes(status)) done(); });
      on(EventName.error, (_e, code, id: number) => { if (id === o.orderId) Number(code) === 202 ? done() : fail(); }); this.ib.cancelOrder(o.orderId);
    });
  }
}
export async function withPaperBroker<T>(raw: unknown, run: (broker: PaperIBKR) => Promise<T>, signal = AbortSignal.timeout(50_000), knownOrders = new Map<string, number>()) {
  const connection = paperConnectionSchema.parse(raw), ib = new IBApi({ host: connection.host, port: connection.port });
  ib.on(EventName.error, () => {}); // Never log broker text: it can contain account identity.
  const broker = new PaperIBKR(ib, connection, signal, knownOrders);
  try { await broker.connect(); return await run(broker); } finally { broker.disconnect(); }
}

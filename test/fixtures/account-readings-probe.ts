import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
const control = () => JSON.parse(readFileSync(join(dir, "control.json"), "utf8")) as { mode: string; now: string };
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args: any[]) { super(args.length ? args[0] : control().now); }
  static now() { return RealDate.parse(control().now); }
} as DateConstructor;
const original = { ...await import("@stoqey/ib") }, E = original.EventName;
class FixtureIB extends EventEmitter {
  connect() { queueMicrotask(() => {
    this.emit(E.nextValidId, 1);
    if (control().mode === "disconnected") this.emit(E.info, "Connectivity between Trader Workstation and server is broken", 2110);
  }); return this; }
  disconnect() { return this; }
  reqManagedAccts() { queueMicrotask(() => this.emit(E.managedAccounts, control().mode === "orders-multiple" ? "SYNTHETIC,SECOND" : "SYNTHETIC")); return this; }
  reqAccountUpdates(on: boolean) { if (on) queueMicrotask(() => {
    this.emit(E.updateAccountValue, "NetLiquidation", "1000", "USD");
    this.emit(E.updateAccountValue, "TotalCashValue", "900", "USD");
    this.emit(E.updateAccountValue, "ExchangeRate", "1.2", "EUR");
    this.emit(E.updatePortfolio, { symbol: control().mode === "disconnected" ? "REMEMBERED" : "AAA", conId: 123,
      secType: "STK", currency: "USD", exchange: "SMART", primaryExch: "NYSE" }, 10, 10, 100, 8, 20);
    this.emit(E.accountDownloadEnd, "SYNTHETIC");
  }); return this; }
  reqExecutions() { queueMicrotask(() => {
    this.emit(E.execDetails, 9101, { symbol: "AAA", secType: "STK", currency: "USD" },
      { time: "20261006 15:00:00 US/Eastern", side: "BOT", shares: 10, price: 10, acctNumber: "SYNTHETIC" });
    this.emit(E.execDetailsEnd, 9101);
  }); return this; }
  reqAllOpenOrders() { queueMicrotask(() => {
    const mode = control().mode;
    if (mode === "orders-error") { this.emit(E.error, new Error("Private broker text SYNTHETIC must never escape"), 321, -1); return; }
    if (mode === "orders-disconnect") { this.emit(E.disconnected); return; }
    if (mode === "orders-core-outage") { this.emit(E.info, "Broker connectivity broken", 1100); return; }
    const stock = { symbol: "AAA", secType: "STK", currency: "USD", exchange: "SMART" };
    const order = { account: "SYNTHETIC", action: "BUY", totalQuantity: 7, orderType: "LMT", lmtPrice: 9.5, tif: "GTC", clientId: 4, permId: 100 };
    if (mode === "orders-large") for (let i = 0; i < 600; i++) this.emit(E.openOrder, i + 1, stock, { ...order, permId: 1000 + i }, { status: "Submitted" });
    if (mode === "orders-identity") {
      this.emit(E.orderStatus, 8, "Submitted", 2, 5, 9, undefined, 0, 9, 4);
      this.emit(E.openOrder, 8, stock, { ...order, permId: undefined }, { status: "PreSubmitted" });
      this.emit(E.openOrder, 8, stock, order, { status: "PreSubmitted" });
      this.emit(E.openOrder, 8, stock, { ...order, permId: 101, clientId: 5 }, { status: "Submitted" });
      this.emit(E.orderStatus, 8, "Submitted", 3, 4, 9, undefined, 0, 9, 5);
      // An identity-free status is ambiguous across accounts/clients and must not
      // overwrite either fill count merely because it shares the order number.
      this.emit(E.orderStatus, 8, "Filled", 7, 0, 9);
      this.emit(E.openOrder, 8, stock, { ...order, account: "SECOND", permId: 200, clientId: 6 }, { status: "Submitted" });
    }
    if (mode === "orders-unknown-identity") for (let i = 0; i < 2; i++) this.emit(E.openOrder, 0, stock, { ...order, permId: undefined, clientId: 0 }, { status: "Submitted" });
    if (["orders-multiple", "orders-timeout", "orders-missing-account"].includes(mode)) {
      // A status can precede its contract/order row, and repeated rows are common.
      this.emit(E.orderStatus, 8, "Submitted", 2, 5, 9, 100, 0, 9, 4);
      this.emit(E.openOrder, 8, stock, order, { status: "PreSubmitted" });
      this.emit(E.openOrder, 8, stock, order, { status: "PreSubmitted" });
    }
    if (mode === "orders-timeout" || mode === "orders-timeout-empty") return;
    if (mode === "orders-missing-account") this.emit(E.openOrder, 9, stock, { ...order, account: undefined }, { status: "Submitted" });
    if (mode === "orders-multiple") {
      // Two distinct manual orders can both have orderId zero. Also collide client
      // order ids across accounts to ensure account filtering does not mix fills.
      for (const permId of [101, 102]) this.emit(E.openOrder, 0, stock, { ...order, permId, clientId: 0, action: "SELL", totalQuantity: 1 }, { status: "Submitted" });
      this.emit(E.openOrder, 8, stock, { ...order, account: "SECOND", permId: 200, clientId: 5 }, { status: "Submitted" });
      this.emit(E.orderStatus, 8, "Submitted", 6, 1, 9, 200, 0, 9, 5);
      this.emit(E.openOrder, 9, { symbol: "AAA", localSymbol: "AAA 270115C00010000", secType: "OPT", currency: "USD", exchange: "SMART", right: "C", strike: 10, lastTradeDateOrContractMonth: "20270115", multiplier: "100" },
        { ...order, permId: 103, action: "SELL", totalQuantity: 3, tif: "GTD", goodTillDate: "20261030 16:00:00 US/Eastern", lmtPrice: 1.25, filledQuantity: 0 }, { status: "Submitted" });
      this.emit(E.orderStatus, 9, "Submitted", 1, 2, 1.25, 103, 0, 1.25, 4);
      this.emit(E.openOrder, 10, stock, { ...order, permId: 104, totalQuantity: Number.MAX_VALUE, lmtPrice: Number.MAX_VALUE, auxPrice: 2147483647 }, {});
    }
    this.emit(E.openOrderEnd);
  }); return this; }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FixtureIB }));
globalThis.fetch = (async () => { throw new Error("Synthetic account-reading test must not fetch"); }) as unknown as typeof fetch;
if (["cached", "cached-after-live"].includes(process.argv[3] ?? "")) {
  const { withCachedData } = await import("../../src/data/access");
  const { account } = await import("../../src/tools");
  if (process.argv[3] === "cached-after-live") await account({});
  const result = await withCachedData(() => account({}));
  console.log(JSON.stringify({ source: result.source, restingOrders: result.restingOrders }));
} else await import("../../src/server");

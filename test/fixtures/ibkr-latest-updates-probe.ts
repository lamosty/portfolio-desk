import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mode } from "./freshness-env";

const original = { ...await import("@stoqey/ib") }, E = original.EventName;
class FixtureIB extends EventEmitter {
  connect() { queueMicrotask(() => this.emit(E.nextValidId, 1)); return this; }
  disconnect() { return this; }
  reqManagedAccts() { queueMicrotask(() => this.emit(E.managedAccounts, "SYNTHETIC,OTHER")); return this; }
  reqAccountUpdates(on: boolean) {
    if (on) queueMicrotask(() => {
      this.emit(E.updateAccountValue, "NetLiquidation", "1000", "USD", "SYNTHETIC");
      this.emit(E.updateAccountValue, "TotalCashValue", "900", "USD", "SYNTHETIC");
      this.emit(E.updateAccountValue, "NetLiquidation", "1200", "USD", "SYNTHETIC");
      this.emit(E.updateAccountValue, "TotalCashValue", "1090", "USD", "SYNTHETIC");
      const c = { symbol: "FICT", conId: 42, secType: "STK", currency: "USD", exchange: "SMART", primaryExch: "NYSE" };
      this.emit(E.updatePortfolio, c, 10, 10, 100, 8, 20, 0, "SYNTHETIC");
      this.emit(E.updatePortfolio, c, 10, 11, 110, 8, 30, 0, "SYNTHETIC");
      if (mode === "zero") this.emit(E.updatePortfolio, c, 0, 11, 0, 8, 0, 30, "SYNTHETIC");
      if (mode === "accounts") {
        this.emit(E.updateAccountValue, "NetLiquidation", "9000", "EUR", "OTHER");
        this.emit(E.updateAccountValue, "TotalCashValue", "8000", "USD", "OTHER");
        this.emit(E.updatePortfolio, c, 20, 20, 400, 8, 0, 0, "OTHER");
        this.emit(E.updatePortfolio, { ...c, conId: 43 }, 1, 50, 50, 40, 10, 0, "SYNTHETIC");
      }
      if (mode === "cash-currency") {
        this.emit(E.updateAccountValue, "TotalCashValue", "777", "EUR", "SYNTHETIC");
        this.emit(E.updateAccountValue, "TotalCashValue", "1110", "USD", "SYNTHETIC");
      }
      this.emit(E.accountDownloadEnd, "SYNTHETIC");
    });
    return this;
  }
  reqExecutions(id: number) { queueMicrotask(() => this.emit(E.execDetailsEnd, id)); return this; }
  reqAllOpenOrders() { queueMicrotask(() => this.emit(E.openOrderEnd)); return this; }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FixtureIB }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {} }));
mock.module("../../src/data/access", () => ({ requireProviderAccess: () => {} }));
const { liveSnapshot } = await import("../../src/data/ibkr");
console.log(JSON.stringify(await liveSnapshot()));

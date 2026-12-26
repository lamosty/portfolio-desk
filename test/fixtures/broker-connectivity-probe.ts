import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mode] = process.argv.slice(2);
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir!, "sources");
mkdirSync(join(dir!, "flex"), { recursive: true });
writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: "SPY", ibkr: { timeoutMs: 2000 }, marketdata: { dailyBudget: 0 } }));
writeFileSync(join(dir!, "flex/latest.xml"), '<FlexQueryResponse><FlexStatements><FlexStatement toDate="20261002"><EquitySummaryInBase currency="USD" total="1000" cash="1000"/><OpenPositions><OpenPosition symbol="FALLBACK" assetCategory="STK" currency="USD" position="1" markPrice="10" positionValue="10" percentOfNAV="1"/></OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>');
const original = { ...await import("@stoqey/ib") }, E = original.EventName;
let downloads = 0, executions = 0;
const stats = () => writeFileSync(join(dir!, "broker-stats.json"), JSON.stringify({ downloads, executions }));
class FixtureIB extends EventEmitter {
  connect() { queueMicrotask(() => {
    this.emit(E.connected); this.emit(E.nextValidId, 1);
    if (mode?.startsWith("standalone-")) return;
    this.emit(E.info, "Connectivity between Trader Workstation and server is broken", 2110);
    if (!/^restore-(2104|2106|2158)$/.test(mode!)) for (const [code, farm] of [[2103, "usfarm"], [2105, "ushmds"], [2157, "secdef"]]) this.emit(E.info, `Synthetic farm broken:${farm}`, code);
    if (mode?.startsWith("restore-")) setTimeout(() => {
      const code = Number(mode.slice(8));
      if ([1101, 1102].includes(code)) this.emit(E.info, "Synthetic connectivity restored", code);
      else if (mode === "restore-one") this.emit(E.info, "Synthetic farm OK:usfarm", 2104);
      else if ([2104, 2106, 2158].includes(code)) this.emit(E.info, "Synthetic farm OK:healthy", code);
      else for (const [c, farm] of [[2104, "usfarm"], [2106, "ushmds"], [2158, "secdef"]]) this.emit(E.info, `Synthetic farm OK:${farm}`, c);
    }, 30);
  }); return this; }
  disconnect() { return this; }
  reqManagedAccts() { queueMicrotask(() => this.emit(E.managedAccounts, "SYNTHETIC")); return this; }
  reqAccountUpdates(on: boolean) { if (on) queueMicrotask(() => {
    downloads++; stats(); this.emit(E.updateAccountValue, "NetLiquidation", "1000", "USD");
    this.emit(E.updatePortfolio, { symbol: downloads > 1 && /^(?:restore|standalone)-110[12]$/.test(mode!) ? "FRESH" : "CACHED", secType: "STK", currency: "USD" }, 1, 100, 100, 100, 0);
    this.emit(E.accountDownloadEnd, "SYNTHETIC");
  }); return this; }
  reqExecutions() {
    executions++; stats();
    if (executions === 1 && mode?.startsWith("standalone-")) setTimeout(() => this.emit(E.info, "Synthetic connectivity restored", Number(mode.slice(11))), 30);
    if (mode !== "hang") setTimeout(() => this.emit(E.execDetailsEnd, 9101), 60);
    return this;
  }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FixtureIB }));
globalThis.fetch = (async () => { throw new Error("Synthetic broker test must not fetch"); }) as unknown as typeof fetch;
await import("../../src/server");

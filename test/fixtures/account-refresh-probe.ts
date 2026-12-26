import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mode] = process.argv.slice(2) as [string, string];
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "absent");
// Prevent config.secret from reading any credential file. These are fixture values.
process.env.DESK_ENV_FILE = join(dir, "absent.env");
process.env.IBKR_TWS_HOST = "127.0.0.1";
process.env.IBKR_TWS_PORT = "1";
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ibkr: { timeoutMs: 70, ...(mode === "signed-out" ? {} : { account: "SYNTHETIC" }) } }));
const original = { ...await import("@stoqey/ib") }, E = original.EventName;
let connects = 0, disconnects = 0, downloads = 0, clientId: number | undefined;
const stats = () => writeFileSync(join(dir, "stats.json"), JSON.stringify({ connects, disconnects, downloads, clientId }));
class Broker extends EventEmitter {
  connect(id: number) {
    connects++; clientId = id; stats();
    queueMicrotask(() => {
      if (mode === "offline") this.emit(E.error, new Error("SYNTHETIC_PRIVATE_VALUE"), 502);
      else if (mode === "duplicate") this.emit(E.error, new Error("SYNTHETIC_PRIVATE_VALUE"), 326);
      else if (mode !== "timeout") {
        this.emit(E.nextValidId, 1);
        if (mode === "disconnected") this.emit(E.info, "Disconnected", 2110);
      }
    });
    return this;
  }
  disconnect() { disconnects++; stats(); return this; }
  reqManagedAccts() { queueMicrotask(() => this.emit(E.managedAccounts, mode === "signed-out" ? "" : "SYNTHETIC")); }
  reqAccountUpdates(on: boolean) { if (on) queueMicrotask(() => {
    downloads++; stats();
    this.emit(E.updateAccountValue, "NetLiquidation", "123456.78", "USD");
    this.emit(E.updateAccountValue, "TotalCashValue", mode === "bad-data" ? "NaN" : "123456.78", "USD");
    this.emit(E.accountDownloadEnd, "SYNTHETIC");
  }); }
  reqExecutions() { queueMicrotask(() => this.emit(E.execDetailsEnd, 9101)); }
  reqAllOpenOrders() { queueMicrotask(() => this.emit(E.openOrderEnd)); }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: Broker }));
const { refreshAccount } = await import("../../scripts/account-refresh");
process.exitCode = await refreshAccount();

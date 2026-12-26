import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mode] = process.argv.slice(2);
process.env.DESK_DATA_DIR = dir;
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : ["2026-10-06T05:00:00Z"]) });
const sdk = { ...await import("@stoqey/ib") }, E = sdk.EventName;
let connections = 0, timeRequests = 0, disconnects = 0, clientId: number | undefined;
const stats = () => writeFileSync(join(dir!, "probe-stats.json"), JSON.stringify({ connections, timeRequests, disconnects, clientId }));
class FixtureIB extends EventEmitter {
  connect(id: number) {
    connections++; clientId = id; stats();
    queueMicrotask(() => {
      if (mode === "unreachable") { this.emit(E.error, new Error("Synthetic unreachable socket"), 502, -1); return; }
      this.emit(E.connected); this.emit(E.nextValidId, 1);
      if (mode === "disconnected" || mode === "farm-ok" || mode === "restore") this.emit(E.info, "Synthetic core outage", 2110);
      if (mode === "farm-ok" || mode === "healthy-farm") this.emit(E.info, "Synthetic healthy farm", 2158);
      if (mode === "restore") setTimeout(() => this.emit(E.info, "Synthetic core restored", 1102), 20);
    }); return this;
  }
  reqCurrentTime() { timeRequests++; stats(); if (mode !== "hang") setTimeout(() => this.emit(E.currentTime, 1), 40); return this; }
  disconnect() { disconnects++; stats(); return this; }
}
mock.module("@stoqey/ib", () => ({ ...sdk, IBApi: FixtureIB }));
globalThis.fetch = (async () => { throw new Error("Status probes must not fetch paid data"); }) as unknown as typeof fetch;
await import("../../scripts/broker-status");

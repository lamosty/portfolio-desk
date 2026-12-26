import { mock } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// An isolated MCP process with synthetic account sizing and no network access.
const root = process.env.DESK_DATA_DIR!;
const clock = () => {
  const file = join(root, "clock.txt");
  return NativeDate.parse(existsSync(file) ? readFileSync(file, "utf8").trim() : "2026-09-01T12:00:00Z");
};
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [clock()]),
  get: (target, key) => key === "now" ? clock : Reflect.get(target, key),
});
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => {
  if (process.argv[2] === "unsized") throw new Error("Synthetic account unavailable");
  return { fetchedAt: new NativeDate(clock()).toISOString(), accounts: 1, baseCurrency: "EUR", netLiquidation: 100000, totalCash: 10000, fx: { USD: 0.8 }, positions: [], fills: [] };
} }));
globalThis.fetch = (async () => { throw new Error("Synthetic network access forbidden"); }) as unknown as typeof fetch;
await import("../../src/server");

import { rmSync } from "node:fs";
import { join } from "node:path";
import { withPoliteHttp } from "../../src/data/polite-http";
import { generateDemoData } from "../../scripts/demo-data";
const NativeDate = Date, now = Date.parse("2026-10-25T16:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const dir = generateDemoData();
process.env.DESK_DATA_DIR = dir; process.env.DESK_DEMO = "0"; process.env.DESK_ENV_FILE = "/dev/null";
const urls: string[] = [];
globalThis.fetch = (async input => {
  const url = String(input); urls.push(url);
  if (!url.startsWith("https://api.exchange.coinbase.com/")) throw Error("Weekend equity request");
  return Response.json({ price: "60000", time: "2026-10-25T16:00:00Z" });
}) as typeof fetch;
try {
  const { createSitePrices } = await import("../../src/web/prices");
  const prices = createSitePrices(async () => ({ holdings: [] }));
  let unsubscribe = () => {};
  // The faked clock must never reach the installed user's pacing files.
  let clock = now;
  const rows = await withPoliteHttp({ stateDir: join(dir, "http"), now: () => clock, sleep: async (ms: number) => { clock += ms; } },
    () => new Promise<import('../../src/web/prices').SitePrice[]>(resolve => { unsubscribe = prices.subscribe(resolve); }));
  unsubscribe(); prices.close();
  console.log(JSON.stringify({ crypto: rows.filter(r => ["BTC-USD", "ETH-USD"].includes(r.symbol)).map(r => ({ symbol: r.symbol, source: r.source, label: r.label })), freeRequests: urls.length, onlyCoinbase: urls.every(u => u.startsWith("https://api.exchange.coinbase.com/")), equitySnapshot: rows.filter(r => !["BTC-USD", "ETH-USD"].includes(r.symbol)).every(r => r.label === "Snapshot") }));
} finally { rmSync(dir, { recursive: true, force: true }); }

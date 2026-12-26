import { setSystemTime } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";

// Modes: ok, ticker-fail, candle-fail, stored. Prints the quote rows and the requests by host.
const mode = process.argv[2] ?? "ok";
setSystemTime(new Date("2026-10-31T22:00:00Z"));
const dir = generateDemoData();
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.env.DESK_DEMO = "1";
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
// The demo configuration gives the stock route no paid budget; the stock row here needs one request.
const configFile = join(dir, "desk.config.json"), demoConfig = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
writeFileSync(configFile, JSON.stringify({ ...demoConfig, marketdata: { ...demoConfig.marketdata, dailyBudget: 100 } }));
const requests: string[] = [];
globalThis.fetch = (async (url: string | URL | Request) => {
  const u = new URL(String(url));
  requests.push(u.hostname + u.pathname);
  if (u.hostname === "api.exchange.coinbase.com" && u.pathname.endsWith("/ticker")) {
    if (mode === "ticker-fail") return new Response("", { status: 503 });
    return Response.json({ price: u.pathname.includes("ETH") ? "40" : "120", time: "2026-10-31T21:59:30.000Z" });
  }
  if (u.hostname === "api.exchange.coinbase.com" && u.pathname.endsWith("/candles")) {
    if (mode === "candle-fail") return new Response("", { status: 503 });
    const end = Date.parse(u.searchParams.get("end")!) / 1000;
    return Response.json([[end, 1, 300, 80, 200], [end - 60, 1, 300, 80, 100]]);
  }
  if (u.hostname === "api.marketdata.app") return Response.json({ s: "ok", last: [90], updated: [Date.now() / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
  if (u.hostname === "api.hyperliquid.xyz") return Response.json([{ universe: [] }, []]);
  return new Response("", { status: 500 });
}) as typeof fetch;

try {
  const { quotes } = await import("../../src/tools");
  const { withCachedData } = await import("../../src/data/access");
  const symbols = ["BTC-USD", "AAA", "eth-usd", "btc-usd"];
  const result = mode === "stored" ? await withCachedData(() => quotes({ symbols })) : await quotes({ symbols });
  console.log(JSON.stringify({ quotes: result.quotes, requests }));
} finally {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
}

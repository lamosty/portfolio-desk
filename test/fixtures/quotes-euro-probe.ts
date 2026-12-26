import { setSystemTime } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";

// Modes: ok, crossed, fail. DESK_DEMO turns IBKR off, so the euro rows must come from Kraken or say there is none.
// Prints the quote rows and the requests by host.
const mode = process.argv[2] ?? "ok";
setSystemTime(new Date("2026-12-10T12:00:00Z"));
const dir = generateDemoData();
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.env.DESK_DEMO = "1";
const requests: string[] = [];
globalThis.fetch = (async (url: string | URL | Request) => {
  const u = new URL(String(url));
  requests.push(u.hostname + u.pathname);
  if (u.hostname === "api.kraken.com") {
    if (mode === "fail") return new Response("", { status: 503 });
    const [bid, ask] = mode === "crossed" ? ["1.2002", "1.2000"] : ["1.2000", "1.2002"];
    return Response.json({ error: [], result: { ZEURZUSD: { a: [ask, "1", "1.000"], b: [bid, "1", "1.000"], c: ["1.1000", "5"] } } });
  }
  if (u.hostname === "api.hyperliquid.xyz") return Response.json([{ universe: [] }, []]);
  return new Response("", { status: 500 });
}) as typeof fetch;

try {
  const { quotes } = await import("../../src/tools");
  const result = await quotes({ symbols: ["EURUSD", "eur.usd", "EURUSD=X", "EUR/USD"] });
  console.log(JSON.stringify({ quotes: result.quotes, requests }));
} finally {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
}

import { setSystemTime } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Quote } from "../../src/data/marketdata";

type Input = {
  mode: "cache" | "output" | "tool";
  now?: string;
  reads?: string[];
  storedLast?: boolean;
  rows?: (Quote & { perpetual?: object })[];
  passthrough?: object[];
  bars?: { date: string; close: number; complete?: boolean }[];
  providerSnapshot?: string;
};
const input = JSON.parse(process.argv[2]!) as Input;
const root = process.env.DESK_DATA_DIR!;
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "desk.config.json"), JSON.stringify({
  ibkr: { enabled: false }, marketdata: { mode: "cached", dailyBudget: 100, reserveFloor: 0 },
}));
if (input.bars) {
  mkdirSync(join(root, "market-history"), { recursive: true });
  writeFileSync(join(root, "market-history", "ficx.json"), JSON.stringify({ series: { TRADES: input.bars } }));
}
const requests: string[] = [];
let calls = 0;
globalThis.fetch = (async (url, init) => {
  const u = new URL(String(url));
  requests.push(u.hostname + u.pathname);
  if (u.hostname === "api.marketdata.app") {
    calls++;
    return Response.json({ s: "ok", symbol: ["FICX"], last: [100 + calls], bid: [100], ask: [102], changepct: [-0.02],
      updated: [Date.parse(input.providerSnapshot ?? new Date().toISOString()) / 1000] },
    { headers: { "x-api-ratelimit-consumed": "1" } });
  }
  if (u.hostname === "api.hyperliquid.xyz") {
    const body = JSON.parse(String(init?.body));
    if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "xyz:FICX" }] }, [{ markPx: "104" }]]);
    if (body.type === "candleSnapshot") return Response.json([]);
  }
  throw new Error("Unexpected test request.");
}) as typeof fetch;

const { withPoliteHttp } = await import("../../src/data/polite-http");
const result = await withPoliteHttp({ stateDir: join(root, "http"), now: () => Date.now(),
  sleep: async ms => { setSystemTime(new Date(Date.now() + ms)); } }, async () => {
  if (input.mode === "cache") {
    const { marketDataQuote, get } = await import("../../src/data/marketdata");
    const { withCachedData } = await import("../../src/data/access");
    const rows = [], other = [];
    for (const [i, at] of input.reads!.entries()) {
      setSystemTime(new Date(at));
      try {
        rows.push(input.storedLast && i === input.reads!.length - 1
          ? await withCachedData(() => marketDataQuote("FICX")) : await marketDataQuote("FICX"));
      } catch (e) { rows.push({ error: (e as Error).message }); }
      // The unmodified option endpoint shares the old open/closed cache pattern.
      other.push(await get("/v1/options/quotes/FICX261218C00100000/", {}, { ttlOpenMin: 5, ttlClosedMin: 360 }));
    }
    return { rows, other: other.map(c => c.last?.[0]) };
  }
  setSystemTime(new Date(input.now!));
  const { quotesOutput } = await import("../../src/mcp-output");
  const { quoteTiming } = await import("../../src/data/marketdata");
  const full = input.mode === "tool"
    ? await (await import("../../src/tools/market")).quotes({ symbols: ["FICX"] })
    : { quotes: [...input.rows!.map(q => ({ ...q, timing: quoteTiming(q) })), ...(input.passthrough ?? [])],
      budget: { usedLast24h: 0, inFlight: 0, budget: 100, providerRemaining: 100, reserveFloor: 0 }, note: "Original evidence." };
  const typed = full as unknown as Parameters<typeof quotesOutput>[0];
  const before = JSON.stringify(full), output = quotesOutput(typed);
  return { output, detailSame: quotesOutput(typed, true) === full, unchanged: JSON.stringify(full) === before };
});
console.log(JSON.stringify({ ...result, calls, requests }));

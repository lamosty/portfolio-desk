import { expect, setSystemTime } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";

setSystemTime(new Date("2026-10-31T22:00:00Z"));
const dir = generateDemoData();
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.env.DESK_DEMO = "1";
// This integration needs stored quote coverage after Friday's close. Intraday
// caches are intentionally invalidated at the close by the stock quote reader.
const quoteFile = join(dir, "cache", "md", `${createHash("sha1").update("https://api.marketdata.app/v1/stocks/quotes/AAA/?mode=cached").digest("hex")}.json`);
const savedQuote = JSON.parse(readFileSync(quoteFile, "utf8"));
savedQuote.at = Date.parse("2026-10-30T20:01:00Z");
savedQuote.body.updated = [savedQuote.at / 1000];
writeFileSync(quoteFile, JSON.stringify(savedQuote));
let requests = 0;
const names = ["XYZ100", "SP500", "CL", "BRENTOIL", "GOLD", "AAA"];
globalThis.fetch = (async (url, init) => {
  expect(String(url)).toBe("https://api.hyperliquid.xyz/info");
  requests++;
  const body = JSON.parse(String(init?.body));
  if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: names.map(name => ({ name: `xyz:${name}` })) }, names.map(() => ({ markPx: "110" }))]);
  return Response.json([{ s: body.req.coin, i: "5m", t: body.req.startTime, T: body.req.endTime - 1, c: "100" }]);
}) as typeof fetch;

try {
  const { config } = await import("../../src/config");
  config().hyperliquid = { proxies: { ZZZA: "SP500" } };
  const { hyperliquid } = await import("../../src/data/hyperliquid");
  const { withCachedData } = await import("../../src/data/access");
  const { market, quotes } = await import("../../src/tools");
  await hyperliquid.market();
  await hyperliquid.quotes(["AAA"]);
  const closedMarket = await withCachedData(() => market());
  expect(closedMarket.perpetuals).toHaveProperty("rows");
  const closedQuotes = await withCachedData(() => quotes({ symbols: ["AAA", "QQQ", "ZZZA"] }));
  expect(closedQuotes.quotes[0]).toHaveProperty("last");
  expect(closedQuotes.quotes[0]).toHaveProperty("timing");
  expect(closedQuotes.quotes[0]?.perpetual).toMatchObject({ coin: "xyz:AAA", changeSinceUsClosePct: 10 });
  expect(closedQuotes.quotes[1]?.perpetual).toHaveProperty("proxy", "index perpetual, not this fund's price");
  expect(closedQuotes.quotes[2]?.perpetual).toHaveProperty("coin", "xyz:SP500");
  expect(requests).toBe(7);

  setSystemTime(new Date("2026-11-02T15:00:00Z"));
  expect(await withCachedData(() => market())).not.toHaveProperty("perpetuals");
  const regularQuotes = await withCachedData(() => quotes({ symbols: ["AAA", "QQQ", "ZZZA"] }));
  for (const row of regularQuotes.quotes) expect(row).not.toHaveProperty("perpetual");
  expect(requests).toBe(7);
  console.log("Tool integration passed with synthetic data and no external requests.");
} finally {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
}

import { expect, test } from "bun:test";
import { join } from "node:path";

type Row = { symbol: string; last?: number; changePct?: number; updated?: string; source?: string; changeBasis?: string; asOf?: string | null; timing?: unknown; error?: string };
async function probe(mode: string): Promise<{ quotes: Row[]; requests: string[] }> {
  const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/quotes-crypto-probe.ts"), mode], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out);
}
const coinbase = (r: string[]) => r.filter(path => path.startsWith("api.exchange.coinbase.com"));

test("BTC-USD and ETH-USD in any case are Coinbase spot rows, beside a stock answered as before", async () => {
  const r = await probe("ok");
  const [btc, stock, eth, lower] = r.quotes;
  expect(btc).toEqual({ symbol: "BTC-USD", last: 120, changePct: 20, updated: "2026-10-31T21:59:30.000Z", source: "Coinbase spot price",
    changeBasis: "Against the Coinbase spot price 24 hours earlier, because crypto trades around the clock and has no US close.",
    asOf: "2026-10-31T21:59:30.000Z" });
  expect(eth).toMatchObject({ symbol: "ETH-USD", last: 40, changePct: -60 });
  expect(lower).toMatchObject({ symbol: "BTC-USD", last: 120 });
  for (const row of [btc, eth, lower]) expect(row).not.toHaveProperty("timing");
  expect(stock).toMatchObject({ symbol: "AAA" }); expect(stock).toHaveProperty("last"); expect(stock).toHaveProperty("timing");
  // Two Coinbase requests per coin row, and the one stock-quote request is the stock's.
  expect(coinbase(r.requests)).toHaveLength(6);
  const stockRequests = r.requests.filter(path => path.includes("marketdata"));
  expect(stockRequests).toHaveLength(1);
  expect(stockRequests[0]).toContain("AAA");
});

test("a failed ticker read is an error row; a failed candle read keeps the price without the change", async () => {
  const failed = await probe("ticker-fail");
  expect(failed.quotes[0]).toEqual({ symbol: "BTC-USD", error: "Public market-data HTTP 503" });
  expect(coinbase(failed.requests)).toHaveLength(3);
  const noCandle = await probe("candle-fail");
  expect(noCandle.quotes[0]).toMatchObject({ symbol: "BTC-USD", last: 120, source: "Coinbase spot price" });
  expect(noCandle.quotes[0]).not.toHaveProperty("changePct");
});

test("a stored-only read makes no Coinbase request and says so", async () => {
  const r = await probe("stored");
  expect(r.quotes[0]).toEqual({ symbol: "BTC-USD", error: "Stored-only read: no live Coinbase request is made." });
  expect(coinbase(r.requests)).toEqual([]);
});

test("the tool's short output passes a coin row through whole, since it has no share-session timing", async () => {
  const { quotesOutput } = await import("../src/mcp-output");
  const row = { symbol: "BTC-USD", last: 120, changePct: 20, updated: "2026-10-31T21:59:30.000Z", source: "Coinbase spot price", changeBasis: "Against the Coinbase spot price 24 hours earlier." };
  const budget = { usedLast24h: 0, budget: 100, inFlight: 0, providerRemaining: 50, reserveFloor: 0 };
  const out = quotesOutput({ quotes: [row], note: "", budget } as unknown as Parameters<typeof quotesOutput>[0]);
  expect(out).toMatchObject({ quotes: [row] });
});

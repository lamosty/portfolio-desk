import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function desk(mode: string, use: (call: (name: string, args: object) => Promise<any>, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-market-connectivity-")), client = new Client({ name: "market-connectivity", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/broker-market-connectivity-probe.ts", dir, mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
    await use(async (name, args) => { const result = await client.callTool({ name, arguments: args as Record<string, unknown> }); expect(result.isError).toBeFalsy(); return JSON.parse((result.content as { text: string }[])[0]!.text); }, dir);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}
for (const tool of ["quotes", "option_chain"]) test(`public ${tool} refuses cached type-1 ticks when only a sec-def farm recovers from 2110`, async () => {
  await desk("core-farm", async call => {
    const result = await call(tool, tool === "quotes" ? { symbols: ["AAA"] } : { symbol: "AAA", side: "call", expiration: "2026-10-16" });
    const row = tool === "quotes" ? result.quotes[0] : result.rows[0];
    expect(row.source).toBe("marketdata");
    expect(row.fallbackReason).toBe("IBKR connection unavailable: IB Gateway is running but not connected to the broker; reconnect it or sign in again.");
    expect(row.marketDataType).toBeUndefined();
  });
}, 20000);
test("public pricing cannot reuse late leg ticks or earlier live quotes after a chain is refused for 2110", async () => {
  await desk("cache-leak", async (call, dir) => {
    const first = await call("quotes", { symbols: ["AAA"], detail: true });
    expect(first.quotes[0]).toMatchObject({ source: "ibkr", marketDataType: 1, last: 100 });
    const refused = await call("option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" });
    expect(refused.rows[0]).toMatchObject({ source: "marketdata", fallbackReason: "IBKR connection unavailable: IB Gateway is running but not connected to the broker; reconnect it or sign in again." });
    await Bun.sleep(2200); // The refused attempt's remembered leg callback has time to finish.
    const before = JSON.parse(readFileSync(join(dir, "market-stats.json"), "utf8"));
    const quote = (await call("quotes", { symbols: ["AAA"] })).quotes[0];
    const priced = await call("options_calc", { symbol: "AAA", strategy: "long_call", expiration: "2026-10-16", strike: 100 });
    const after = JSON.parse(readFileSync(join(dir, "market-stats.json"), "utf8"));
    expect({ quoteSource: quote.source, last: quote.last, legSource: priced.legs[0].dataSource, bid: priced.legs[0].bid, ask: priced.legs[0].ask, newMarketRequests: after.marketRequests - before.marketRequests })
      .toEqual({ quoteSource: "marketdata", last: 90, legSource: "marketdata", bid: 7, ask: 9, newMarketRequests: 0 });
  });
}, 30000);

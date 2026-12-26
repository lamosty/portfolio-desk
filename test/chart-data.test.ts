import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function desk(mode: string, run: (call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: "chart-data-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/chart-data-probe.ts", mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error("Synthetic MCP call failed");
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    });
  } finally { await client.close(); }
}

test("stored positioning MCP combines only three nearest dated expiries, without credits, using the labelled call-positive/put-negative convention", async () => {
  await desk("stored", async (call) => {
    const r = await call("option_chain", { mode: "positioning", symbols: ["aaa", "AAA"] });
    expect(r.rows).toHaveLength(1);
    expect(r.costEstimate.maxNewCredits).toBe(0);
    expect(r.budget.usedLast24h).toBe(0);
    expect(r.rows[0]).toMatchObject({ asOf: "2026-10-01T15:00:00.000Z", snapshotAsOf: "2026-10-01T15:00:00Z", netDealerGammaPer1Pct: 7000, callWall: { strikes: [110], dollarGammaPer1Pct: 12000 }, putWall: { strikes: [100], dollarGammaPer1Pct: 6000 }, coverage: { selected: 8, excludedOtherMinutes: 1, usableGamma: 8 } });
    expect(r.rows[0].strikes).toEqual([{ strike: 100, call: { openInterest: 15, dollarGammaPer1Pct: 2000 }, put: { openInterest: 25, dollarGammaPer1Pct: 6000 }, assumedDealerGammaPer1Pct: -4000 }, { strike: 110, call: { openInterest: 40, dollarGammaPer1Pct: 12000 }, put: { openInterest: 10, dollarGammaPer1Pct: 1000 }, assumedDealerGammaPer1Pct: 11000 }]);
    expect(r.rows[0].expirations.map((r: any) => r.expiration)).toEqual(["2026-10-02", "2026-10-09", "2026-10-16"]);
    expect(r.rows[0].assumption).toContain("call open interest counts as dealer-long gamma (+); put open interest as dealer-short gamma (−)");
  });
});

test("positioning cached refresh costs one credit, retains chart data and repeated reads spend zero", async () => {
  await desk("refresh", async (call) => {
    const args = { mode: "positioning", symbol: "AAA", fetch: true };
    const r = await call("option_chain", args);
    expect(r.rows[0]).toMatchObject({ source: "MarketData cached provider chain", netDealerGammaPer1Pct: 7000 });
    expect(r.budget.usedLast24h).toBe(1);
    expect(r.rows[0].costEstimate.refreshCreditsPerSymbol).toBe(1);
    expect((await call("option_chain", args)).budget.usedLast24h).toBe(1);
    expect((await call("option_chain", { mode: "positioning", symbol: "AAA" })).rows[0].netDealerGammaPer1Pct).toBe(7000);
  });
});

test("published GEX can be negative as well as positive without changing gross side gamma", async () => {
  await desk("negative", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.netDealerGammaPer1Pct).toBe(-14750);
    expect(r.strikes[0]).toMatchObject({ call: { dollarGammaPer1Pct: 750 }, put: { dollarGammaPer1Pct: 12500 }, assumedDealerGammaPer1Pct: -11750 });
  });
});

test("net GEX rounds only after summing unrounded signed contract exposures", async () => {
  await desk("round", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.strikes.map((r: any) => r.call.dollarGammaPer1Pct)).toEqual([0, 0, 0, 0]);
    expect(r.netDealerGammaPer1Pct).toBe(.02); // four .0049 exposures, not four rounded zeros
  });
});

test("zero-gamma is a repriced spot root, not interpolation of opposite signed strike bars; stored IV also works", async () => {
  await desk("flip", async (call) => {
    const args = { mode: "positioning", symbol: "AAA" };
    const stored = (await call("option_chain", args)).rows[0];
    const refreshed = (await call("option_chain", { ...args, fetch: true })).rows[0];
    for (const r of [stored, refreshed]) {
      expect(r.netDealerGammaPer1Pct).toBe(0);
      expect(r.strikes.map((r: any) => r.assumedDealerGammaPer1Pct)).toEqual([1000, -1000]);
      // Equal OI/IV/T gamma equality is S=sqrt(100*110)*exp(-.5*.2²*30/365), not 105.
      expect(r.zeroGamma).toMatchObject({ levels: [104.7086], nearestSpotLevel: 104.7086, range: { from: 100, to: 110 } });
      expect(r.zeroGamma.model).toContain("r=0 and dividend yield=0");
    }
  });
});

test("no crossing, perfectly balanced gamma and missing IV stay explicitly absent", async () => {
  for (const mode of ["no-flip", "flat", "flip-missing-iv"]) await desk(mode, async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.netDealerGammaPer1Pct).toBe(mode === "no-flip" ? 2000 : 0);
    expect(r.zeroGamma.levels).toEqual([]); expect(r.zeroGamma.nearestSpotLevel).toBeNull();
    expect(r.zeroGamma.unavailable).toBe(mode === "no-flip" ? "No sign-changing flip found within the observed strike range." : mode === "flat" ? "Modeled GEX is zero throughout the range; no isolated sign-changing flip." : "Positive-OI contracts need observed IV and positive time remaining; no invented 0DTE maturity or IV.");
  });
});

test("all located gamma flips are returned, with the closest to spot separately identified", async () => {
  await desk("double", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.zeroGamma.levels).toEqual([97.7478, 101.3132]);
    expect(r.zeroGamma.nearestSpotLevel).toBe(101.3132);
  });
});

test("far-tail gamma underflow and zero time remaining cannot create fake flips", async () => {
  await desk("tails", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.zeroGamma).toMatchObject({ levels: [104.7086], nearestSpotLevel: 104.7086, range: { from: 1, to: 10000 } });
  });
  await desk("zero-time", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.zeroGamma).toMatchObject({ levels: [], nearestSpotLevel: null, unavailable: "Positive-OI contracts need observed IV and positive time remaining; no invented 0DTE maturity or IV." });
  });
});

test("missing gamma does not become zero or a false call wall", async () => {
  await desk("missing", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.netDealerGammaPer1Pct).toBeNull(); expect(r.callWall).toBeNull();
    expect(r.putWall).toEqual({ strikes: [100], dollarGammaPer1Pct: 6000 });
    expect(r.strikes[1].call).toEqual({ openInterest: 40, dollarGammaPer1Pct: null });
  });
});

test("inconsistent underlying prices leave positioning dollar totals unavailable", async () => {
  await desk("spot", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.underlyingPrice).toBeNull(); expect(r.netDealerGammaPer1Pct).toBeNull(); expect(r.callWall).toBeNull();
  });
});

test("older front-expiry quotes cannot be replaced with a later expiry or summed as a complete position", async () => {
  await desk("front-stale", async (call) => {
    const r = (await call("option_chain", { mode: "positioning", symbol: "AAA", fetch: true })).rows[0];
    expect(r.expirations.map((r: any) => r.expiration)).toEqual(["2026-10-02", "2026-10-09", "2026-10-16"]);
    expect(r.expirations[0].strikes).toEqual([]);
    expect(r.netDealerGammaPer1Pct).toBeNull(); expect(r.callWall).toBeNull(); expect(r.putWall).toBeNull();
    expect(r.coverage.excludedSelectedOtherMinutes).toBe(4);
    expect(r.zeroGamma).toMatchObject({ levels: [], nearestSpotLevel: null, unavailable: "Need a complete aligned OI window and a valid underlying price." });
  });
});

test("symbol MCP supplies literal minute and anchored VWAPs, excludes premarket/partial candles and caches requests", async () => {
  await desk("vwap", async (call) => {
    const args = { symbol: "AAA", withVwap: true, vwapAnchor: "2026-09-30" };
    const r = (await call("symbol", args)).vwap;
    expect(r).toMatchObject({ session: "2026-10-01", asOf: "2026-10-01T13:31:00.000Z", intraday: { vwap: 17.5, volume: 400, bars: 2, missingMinutes: 0 }, anchored: { startSession: "2026-09-30", vwap: 14.3333, volume: 600 }, omittedNewest: true, costEstimate: { maxNewCredits: 3 } });
    expect(r.series).toEqual([{ time: "2026-10-01T13:30:00.000Z", close: 10, vwap: 10, volume: 100, anchoredVwap: 8.6667 }, { time: "2026-10-01T13:31:00.000Z", close: 20, vwap: 17.5, volume: 300, anchoredVwap: 14.3333 }]);
    expect(r.anchored.history).toEqual([{ date: "2026-09-30", vwap: 8, through: "2026-09-30T13:31:00.000Z", bars: 2, missingMinutes: 0 }, { date: "2026-10-01", vwap: 14.3333, through: "2026-10-01T13:31:00.000Z", bars: 2, missingMinutes: 0 }]);
    await call("symbol", args);
    expect((await call("option_chain", { mode: "positioning", symbol: "AAA" })).budget.usedLast24h).toBe(4); // earnings + calendar + two candle dates
  });
});

test("earnings anchored VWAP starts after an after-close release; unknown release time is explicit", async () => {
  await desk("earnings", async (call) => {
    const v = (await call("symbol", { symbol: "AAA", vwapAnchor: "earnings" })).vwap;
    expect(v.anchored).toMatchObject({ requestedDate: "earnings", startSession: "2026-09-30", vwap: 14.3333, earnings: { reportDate: "2026-09-29", reportTime: "after market close", fiscal: "2026Q3" } });
  });
  await desk("timing", async (call) => {
    expect((await call("symbol", { symbol: "AAA", vwapAnchor: "earnings" })).vwap).toEqual({ unavailable: "Earnings report time unknown; pass an explicit YYYY-MM-DD anchor to avoid anchoring before the release.", costEstimate: { maxNewCredits: 0 } });
  });
});

test("a failed anchor session or unknown volume cannot produce a partial-window VWAP", async () => {
  await desk("failure", async (call) => {
    const v = (await call("symbol", { symbol: "AAA", vwapAnchor: "2026-09-30" })).vwap;
    expect(v.intraday.vwap).toBe(17.5); expect(v.anchored.vwap).toBeNull(); expect(v.series[1].anchoredVwap).toBeNull();
    expect(v.failures).toEqual([{ date: "2026-09-30", reason: "Synthetic anchor session failure" }]);
  });
  await desk("volume", async (call) => {
    const v = (await call("symbol", { symbol: "AAA", withVwap: true })).vwap;
    expect(v.intraday.vwap).toBeNull(); expect(v.series).toEqual([]);
  });
});

test("daily theme MCP uses matched dates and includes short-history members, excludes stale members, costs zero", async () => {
  await desk("stored", async (call) => {
    const r = await call("sectors", { theme: "Synthetic basket", detail: true });
    expect(r.themes[0].dailyMove).toMatchObject({ from: "2026-09-29", asOf: "2026-09-30", equalWeightChangePct: 13.333, medianChangePct: 10, members: 3, excludedCount: 1 });
    expect(r.themes[0].dailyMove.topMovers).toEqual([{ symbol: "DDD", changePct: 40, close: 140 }, { symbol: "AAA", changePct: 10, close: 110 }, { symbol: "BBB", changePct: -10, close: 90 }]);
    expect((await call("option_chain", { mode: "positioning", symbol: "AAA" })).budget.usedLast24h).toBe(0);
  });
});

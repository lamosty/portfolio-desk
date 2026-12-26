import { syntheticCheckPair } from "./fixtures/check-pair";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { settledBarDate } from "../src/data/collect-bars";
import { quoteSession } from "../src/data/volume";
async function desk(run: (call: (name: string, args: object) => Promise<any>) => Promise<void>, mode = "") {
  const client = new Client({ name: "price-evidence-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/price-evidence-probe.ts", mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try { await client.connect(transport); await run(async (name, args) => {
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
    if (r.isError) throw new Error((r.content as { text: string }[])[0]?.text);
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  }); } finally { await client.close(); }
}
test("symbol MCP identifies a settled close, excluded partial volume and missing benchmark sessions", async () => {
  await desk(async call => {
    const r = await call("symbol", { symbol: "AAA", detail: true });
    expect(r.dailyHistory).toEqual({ asOf: "2026-09-30", firstDate: "2026-09-30", coverageFrom: "2026-09-30", completeBars: 1, incompleteDates: ["2026-10-02"], missingSessions: ["2026-10-01", "2026-10-02"], coverage: "2 missing benchmark sessions; 1 partial daily observation excluded.", sources: ["synthetic-feed"], adjustmentBases: ["split-adjusted price; dividends unadjusted"], expectedThrough: "2026-10-02", closingPrice: { date: "2026-09-30", price: 40, source: "synthetic-feed", adjustmentBasis: "split-adjusted price; dividends unadjusted", session: "regular", currency: "USD", fetchedAt: "2026-10-02T22:00:00Z", complete: true, volumeComplete: true, volumeBasis: "synthetic trades", verifiedRegularClose: true } });
  });
});

for (const partial of [false, true]) test(`public history preserves unverified foreign coverage in compact and detailed views (${partial ? "partial" : "complete observations"})`, async () => {
  await desk(async call => {
    const logged = await call("log_idea", { ...syntheticCheckPair, symbol: "AAA", action: "buy", thesis: "Synthetic foreign-calendar evidence", price: 100 });
    const check = (history: any, detail = false) => {
      expect(history).toMatchObject({ asOf: "2026-09-21", expectedThrough: null, calendarVerified: false,
        calendarBasis: "Non-US venue calendar unavailable; New York dates are not its expected sessions.",
        closingPrice: { date: "2026-09-21", price: 100, currency: "EUR", source: "synthetic-feed", verifiedRegularClose: true } });
      expect(history.coverage).toContain("Non-US venue calendar unverified; complete coverage cannot be established");
      expect(history.coverage).not.toContain("Complete daily history.");
      expect(history.missingSessions).toEqual(detail ? [] : { count: 0 });
      expect(history.incompleteDates).toEqual(detail ? partial ? ["2026-09-23"] : [] : partial ? { count: 1, first: "2026-09-23", last: "2026-09-23" } : { count: 0 });
      expect(history.coverage).toContain(`${partial ? 1 : 0} partial daily observation${partial ? "" : "s"} excluded.`);
    };
    check(logged.dailyHistory);
    for (const detail of [false, true]) {
      check((await call("symbol", { symbol: "AAA", detail })).dailyHistory, detail);
      const holding = (await call("account", { detail })).holdings[0];
      if (detail) check(holding.dailyHistory, true);
      else {
        expect(holding).not.toHaveProperty("dailyHistory");
        expect(holding.coverage).toContain("Non-US venue calendar unverified");
        expect(holding.barsAsOf).toBe("2026-09-21");
      }
      check((await call("scoreboard", { detail })).recent[0].dailyHistory, detail);
    }
  }, partial ? "foreign-calendar-partial" : "foreign-calendar");
});
test("quotes MCP separates Friday's last exchange trade from Sunday's received book sides", async () => {
  await desk(async call => {
    const [live, snapshot] = (await call("quotes", { symbols: ["LIVE", "FICS"], detail: true })).quotes;
    expect(live.timing.lastTrade).toEqual({ at: "2026-10-02T19:59:30Z", timeBasis: "exchange_trade", session: "regular" });
    expect(live.timing.bid).toEqual({ at: "2026-10-05T00:00:00Z", timeBasis: "local_receipt", session: "unknown", observedSession: "closed" });
    expect(live.timing.ask).toEqual({ at: "2026-10-05T00:00:01Z", timeBasis: "local_receipt", session: "unknown", observedSession: "closed" });
    expect(snapshot.timing.snapshotUpdatedAt).toBe("2026-10-02T20:15:00Z");
    expect(snapshot.timing.lastTrade).toEqual({ at: null, timeBasis: "unknown", session: "unknown" });
    expect(snapshot.timing.bid).toEqual({ at: null, timeBasis: "unknown", session: "unknown", observedSession: "unknown" });
  });
});
test("quote sessions respect US DST, holidays and the published early close", () => {
  expect(quoteSession("2026-10-02T20:00:30Z")).toBe("after_hours");
  expect(quoteSession("2026-03-09T13:30:00Z")).toBe("regular");
  expect(quoteSession("2026-11-02T14:00:00Z")).toBe("premarket");
  expect(quoteSession("2026-11-26T15:00:00Z")).toBe("closed");
  expect(quoteSession("2026-11-27T18:01:00Z")).toBe("after_hours");
  expect(quoteSession("2026-11-27T22:00:00Z")).toBe("outside_extended_hours");
  expect(quoteSession("2029-01-02T15:00:00Z")).toBe("unknown");
});

test("account MCP dates its account mark independently of the daily closing price", async () => {
  await desk(async call => {
    const account = await call("account", {}), h = account.holdings[0];
    expect(account).toMatchObject({ markAsOf: "2026-10-05T00:00:00Z", markBasis: "account_snapshot", markTradeAt: null,
      markTimeBasis: "account snapshot/statement reporting time; individual market-price time unavailable" });
    expect(h).toMatchObject({ symbol: "AAA", currency: "EUR", last: 44, barsAsOf: "2026-09-30" });
    for (const field of ["markAsOf", "markBasis", "markTradeAt", "markTimeBasis"]) expect(Object.hasOwn(h, field)).toBe(false);
    expect(h).not.toHaveProperty("dailyHistory");
    const full = (await call("account", { detail: true })).holdings[0];
    expect(full.dailyHistory.closingPrice).toMatchObject({ date: "2026-09-30", price: 40, currency: "USD", source: "synthetic-feed", adjustmentBasis: "split-adjusted price; dividends unadjusted" });
  });
});

for (const mixed of [false, true]) test(`market MCP states shared closing-price metadata once and preserves every row's evidence (${mixed ? "mixed" : "uniform"})`, async () => {
  await desk(async call => {
    const market = await call("market", { detail: true });
    expect(market.closingPriceDefaults).toEqual({ ...(mixed ? {} : { source: "synthetic-feed", currency: "USD" }),
      adjustmentBasis: "split-adjusted price; dividends unadjusted", session: "regular", fetchedAt: "2026-10-02T22:00:00Z", verifiedRegularClose: true, complete: true, volumeComplete: true, volumeBasis: "synthetic trades" });
    const spy = market.rows.find((r: any) => r.symbol === "SPY").dailyHistory.closingPrice;
    expect(spy).toEqual({ date: "2026-10-02", price: 102, ...(mixed ? { source: "synthetic-feed", currency: "USD" } : {}) });
    expect({ ...market.closingPriceDefaults, ...spy }).toEqual({ date: "2026-10-02", price: 102, source: "synthetic-feed", currency: "USD", adjustmentBasis: "split-adjusted price; dividends unadjusted", session: "regular", fetchedAt: "2026-10-02T22:00:00Z", verifiedRegularClose: true, complete: true, volumeComplete: true, volumeBasis: "synthetic trades" });
    expect(market.rows.find((r: any) => r.symbol === "DIA").dailyHistory.closingPrice).toBeNull();
    if (mixed) expect(market.rows.find((r: any) => r.symbol === "IWM").dailyHistory.closingPrice).toEqual({ date: "2026-10-02", price: 104, source: "second-synthetic-feed", currency: "EUR" });
  }, mixed ? "shared-metadata-mixed" : "shared-metadata");
});

test("the daily collector targets the last settled session on a US holiday", () => {
  expect(settledBarDate("2026-07-03T22:00:00Z")).toBe("2026-07-02");
  expect(settledBarDate("2026-11-27T17:00:00Z")).toBe("2026-11-25");
  expect(settledBarDate("2026-11-27T22:00:00Z")).toBe("2026-11-27");
});


test("Sunday tool coverage expects Friday from the clock even when both benchmark histories stopped Wednesday", async () => {
  await desk(async call => {
    const symbol = await call("symbol", { symbol: "QQQ", detail: true });
    expect(symbol.dailyHistory.expectedThrough).toBe("2026-10-09");
    expect(symbol.dailyHistory.asOf).toBe("2026-10-07");
    expect(symbol.dailyHistory.missingSessions).toEqual(["2026-10-08", "2026-10-09"]);
    expect(symbol.dailyHistory.coverage).toBe("2 missing benchmark sessions; 0 partial daily observations excluded.");
    const market = await call("market", { detail: true });
    expect(market.expectedThrough).toBe("2026-10-09");
    expect(market.rows.find((r: any) => r.symbol === "SPY").dailyHistory.missingSessions).toEqual(["2026-10-08", "2026-10-09"]);
    const scoreboard = await call("scoreboard", {});
    expect(scoreboard.benchmarkHistory.expectedThrough).toBe("2026-10-09");
    expect(scoreboard.wealth.expectedThrough).toBe("2026-10-09");
    expect(scoreboard.benchmarkHistory.missingSessions).toEqual({ count: 2, first: "2026-10-08", last: "2026-10-09" });
  }, "stale-weekend");
});


test("missing expected sessions exclude Thanksgiving and the following weekend", async () => {
  await desk(async call => {
    const symbol = await call("symbol", { symbol: "SPY", detail: true });
    expect(symbol.dailyHistory.expectedThrough).toBe("2026-11-27");
    expect(symbol.dailyHistory.missingSessions).toEqual(["2026-11-27"]);
  }, "stale-holiday");
});

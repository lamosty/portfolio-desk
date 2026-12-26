import { writeCheckPair } from "./fixtures/check-pair";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(import.meta.dir, "..");
const clock = (dir: string, mode: string, now: string) => writeFileSync(join(dir, "control.json"), JSON.stringify({ mode, now }));
const statement = (dir: string, day: string) => writeFileSync(join(dir, "flex/latest.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261001" toDate="${day}"><AccountInformation currency="USD"/><EquitySummaryByReportDateInBase reportDate="${day}" total="1000"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="800"/><OpenPosition symbol="STATEMENT" assetCategory="STK" currency="USD" position="10" markPrice="20" positionValue="200" fxRateToBase="1" costBasisPrice="15"/><CashTransactions/></FlexStatement>`);
function bars(dir: string, symbol: string, dates: [string, number][], currency = "USD", adjustment = "split-adjusted price; dividends unadjusted") {
  writeFileSync(join(dir, `market-history/${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: dates.map(([date, close]) => ({ date, open: close, high: close, low: close, close, complete: true,
    provenance: { source: "synthetic", adjustment, session: "regular", currency, fetchedAt: `${date}T22:00:00Z` } })) } }));
}
async function withDesk(dir: string, fn: (call: (name: string, args?: object) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: "account-readings", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: ["test/fixtures/account-readings-probe.ts", dir], cwd: root,
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
    await fn(async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
      expect(result.isError, (result.content as any)[0]?.text).toBeFalsy();
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    });
  } finally { await client.close(); }
}
async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-account-readings-"));
  try {
    for (const sub of ["flex", "market-history"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", ibkr: { timeoutMs: 1500 }, marketdata: { dailyBudget: 0 } }));
    statement(dir, "20261002"); clock(dir, "connected", "2026-10-06T22:00:00Z");
    bars(dir, "SPY", [["2026-10-06", 500]]); bars(dir, "AAA", [["2026-10-06", 10]]);
    await fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const files = (dir: string) => existsSync(join(dir, "account-readings")) ? readdirSync(join(dir, "account-readings")).filter(f => f.endsWith(".json")) : [];

async function collect(dir: string) {
  const child = Bun.spawn([process.execPath, "-e", `const RealDate=Date,now=Date.parse('2026-10-07T22:00:00Z');
    globalThis.Date=new Proxy(RealDate,{construct:(target,args)=>Reflect.construct(target,args.length?args:[now]),get:(target,key)=>key==='now'?()=>now:Reflect.get(target,key)});
    const {collectBars}=await import('./src/data/collect-bars');
    globalThis.fetch=async()=>{throw Error('Synthetic dry run must not fetch')};
    const r=await collectBars({dryRun:true,through:'2026-10-06'});
    console.log(JSON.stringify({source:r.heldSource,asOf:r.heldAsOf,symbols:r.estimate.symbols,priority:r.estimate.prioritySymbols}));`],
  { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "41" }, stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, error).toBe(0); return JSON.parse(output);
}

test("public account persists a full verified reading privately and uses it after restart/disconnect", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { expect((await call("account")).source).toBe("ibkr_live"); });
    expect(files(dir)).toEqual(["2026-10-06T22-00-00.000Z.json"]);
    const file = join(dir, "account-readings", files(dir)[0]!);
    expect(statSync(file).mode & 0o777).toBe(0o600); expect(statSync(join(dir, "account-readings")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ account: "SYNTHETIC", fetchedAt: "2026-10-06T22:00:00.000Z", accounts: 1,
      baseCurrency: "USD", netLiquidation: 1000, netLiquidationAvailable: true, totalCash: 900, fx: { USD: 1, EUR: 1.2 },
      positions: [{ symbol: "AAA", conId: 123, exchange: "SMART", primaryExchange: "NYSE", secType: "STK", currency: "USD", quantity: 10,
        marketPrice: 10, marketValue: 100, avgCost: 8, unrealizedPnl: 20 }],
      restingOrders: { coverage: "complete", asOf: "2026-10-06T22:00:00.000Z", orders: [] },
      fills: [{ time: "20261006 15:00:00 US/Eastern", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BUY", quantity: 10, price: 10, currency: "USD" }] });
    clock(dir, "disconnected", "2026-10-06T22:02:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("ibkr_last_live"); expect(account.asOf).toBe("2026-10-06T22:00:00.000Z");
      expect(account.note).toBe("Broker not connected; showing the book as last read live at 2026-10-06T22:00:00.000Z. Later trades are not included. This is expected while the same broker username is logged in elsewhere; it is not a desk fault.");
      expect(account.holdings.map((h: any) => [h.symbol, h.last, h.weightPct])).toEqual([["AAA", 10, 10]]);
      expect((await call("whats_new", { peek: true })).account).toMatchObject({ source: "ibkr_last_live", asOf: "2026-10-06T22:00:00.000Z", fillsToday: 1 });
    });
    expect(files(dir)).toEqual(["2026-10-06T22-00-00.000Z.json"]);
  });
});

test("public account chooses a newer statement over its kept live reading", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    expect(files(dir)).toHaveLength(1);
    statement(dir, "20261007"); clock(dir, "disconnected", "2026-10-08T12:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("flex_eod"); expect(account.asOf).toBe("20261007");
      expect(account.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
      expect(account.fillsToday).toEqual([]);
      expect(account.recentTradesLastLive.asOf).toBe("2026-10-06T22:00:00.000Z");
      expect(account.recentTradesLastLive.trades.map((t: any) => t.date)).toEqual(["2026-10-06"]);
    });
  });
});

test("public account refuses another account's saved book and fills without an account pin", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    const file = join(dir, "account-readings", files(dir)[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.account = "OTHER_ACCOUNT"; saved.baseCurrency = "EUR";
    saved.positions[0].symbol = "OTHER"; saved.fills[0].symbol = "OTHER";
    writeFileSync(file, JSON.stringify(saved));
    clock(dir, "disconnected", "2026-10-07T11:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("flex_eod"); expect(account.baseCurrency).toBe("USD");
      expect(account.cashPct).toBe(80); expect(account.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
      expect(account.note).toContain("Saved live reading ignored: account identity does not match.");
      expect(account.recentTradesLastLive).toBeUndefined();
      expect((await call("whats_new", { peek: true })).ownerTradingLast7d.executions).toBe(0);
    });
    expect(await collect(dir)).toEqual({ source: "flex_eod", asOf: "20261002", symbols: 27, priority: 26 });
    // A statement without account identity cannot establish the scope of saved data either.
    const xml = join(dir, "flex/latest.xml");
    writeFileSync(xml, readFileSync(xml, "utf8").replace(' accountId="SYNTHETIC"', ""));
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("flex_eod"); expect(account.recentTradesLastLive).toBeUndefined();
      expect(account.note).toContain("Saved live reading ignored: no unambiguous account identity is established.");
    });
    // An explicit pin establishes scope even when a legacy statement omits identity.
    const cfg = join(dir, "desk.config.json");
    const settings = JSON.parse(readFileSync(cfg, "utf8")); settings.ibkr.account = "OTHER_ACCOUNT";
    writeFileSync(cfg, JSON.stringify(settings));
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("ibkr_last_live"); expect(account.baseCurrency).toBe("EUR");
      expect(account.holdings.map((h: any) => h.symbol)).toEqual(["OTHER"]);
    });
  });
});

test("public account never keeps a completed remembered download from a disconnected gateway", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    const before = files(dir).map(file => readFileSync(join(dir, "account-readings", file), "utf8"));
    expect(before).toHaveLength(1);
    clock(dir, "disconnected", "2026-10-06T22:01:00Z");
    await withDesk(dir, async call => {
      const account = await call("account"); expect(account.source).toBe("ibkr_last_live");
      expect(account.holdings.map((h: any) => h.symbol)).toEqual(["AAA"]);
    });
    expect(files(dir).map(file => readFileSync(join(dir, "account-readings", file), "utf8"))).toEqual(before);
  });
});

test("public account dates next-day saved fills as recent trades, revalues the book, and never records fallback wealth", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => {
      expect((await call("account")).navObservation.status).toBe("recorded");
      await call("log_idea", { ...writeCheckPair(dir, ["AAA"]), symbol: "AAA", action: "buy", horizonDays: 10, thesis: "Synthetic dated execution evidence", model: "Synthetic test model" });
    });
    rmSync(join(dir, "wealth"), { recursive: true });
    clock(dir, "disconnected", "2026-10-07T22:00:00Z");
    bars(dir, "SPY", [["2026-10-06", 500], ["2026-10-07", 550]]);
    bars(dir, "AAA", [["2026-10-06", 10], ["2026-10-07", 20]]);
    // A prior-day native statement exists, but the newer saved book must not record it.
    statement(dir, "20261005");
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("ibkr_last_live"); expect(account.fillsToday).toEqual([]);
      expect(account.recentTradesLastLive).toEqual({ asOf: "2026-10-06T22:00:00.000Z", trades: [{ date: "2026-10-06", time: "20261006 15:00:00 US/Eastern", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BUY", quantity: 10, price: 10, currency: "USD", confirmation: "live_only", commission: null }] });
      expect({ markAsOf: account.markAsOf, markBasis: account.markBasis, ...account.holdings[0] }).toMatchObject({ symbol: "AAA", last: 20, weightPct: 18.18, markAsOf: "2026-10-07", markBasis: "dated_close", unrealizedPct: 150 });
      expect(Object.hasOwn(account.holdings[0], "markAsOf")).toBe(false); expect(Object.hasOwn(account.holdings[0], "markBasis")).toBe(false);
      expect(account.navBase).toBe(1100); expect(account.cashPct).toBe(81.82);
      expect(account.navObservation).toEqual({ status: "not_recorded", reason: "Fallback book; no new wealth observation." });
      const changes = await call("whats_new", { peek: true });
      expect(changes.account.fillsToday).toBe(0);
      expect(changes.ownerTradingLast7d.executions).toBe(1);
      const score = await call("scoreboard");
      expect(score.wealth.points).toBe(1); expect(score.wealth.startDate).toBe("2026-10-05"); expect(score.recent[0].acted).toBe("candidate_match");
      expect(score.tradeDataThrough).toBe(""); // Saved partial-day fills cannot certify later absence of trades.
    });
    expect(existsSync(join(dir, "wealth"))).toBe(false);
  });
});

test("public account prefers the completed same-day statement over a 16:01 New York reading", async () => {
  await fixture(async dir => {
    clock(dir, "connected", "2026-10-06T20:01:00Z");
    await withDesk(dir, async call => { expect((await call("account")).cashPct).toBe(90); });
    statement(dir, "20261006");
    const file = join(dir, "flex/latest.xml");
    writeFileSync(file, readFileSync(file, "utf8").replace('toDate="20261006"', 'toDate="20261006" whenGenerated="20261007;010000"'));
    clock(dir, "disconnected", "2026-10-07T11:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("flex_eod"); expect(account.asOf).toBe("20261006");
      expect(account.cashPct).toBe(80); expect(account.holdings.map((h: any) => [h.symbol, h.quantity])).toEqual([["STATEMENT", 10]]);
    });
  });
});

test("public account keeps the midnight Berlin reading over D-1 and yields to the statement for D", async () => {
  await fixture(async dir => {
    statement(dir, "20261005");
    await withDesk(dir, async call => { await call("account"); });
    clock(dir, "disconnected", "2026-10-07T11:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("ibkr_last_live"); expect(account.asOf).toBe("2026-10-06T22:00:00.000Z");
      expect(account.cashPct).toBe(90); expect(account.holdings.map((h: any) => h.symbol)).toEqual(["AAA"]);
    });
    statement(dir, "20261006");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("flex_eod"); expect(account.cashPct).toBe(80);
      expect(account.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
    });
  });
});

for (const [time, readAt, date] of [
  ["20261007 00:15:00 Europe/Berlin", "2026-10-06T22:20:00Z", "2026-10-06"],
  ["20261007-00:15:00", "2026-10-07T00:20:00Z", "2026-10-06"],
  ["20261007 00:15:00 UTC", "2026-10-07T00:20:00Z", "2026-10-06"],
  ["20261007 00:15:00 Unknown/Zone", "2026-10-07T00:20:00Z", null],
  ["20261007 00:15:00", "2026-10-07T00:20:00Z", null],
] as const) test(`public account derives saved fill dates from explicit timezone evidence: ${time}`, async () => {
  await fixture(async dir => {
    clock(dir, "connected", readAt);
    await withDesk(dir, async call => { await call("account"); });
    const file = join(dir, "account-readings", files(dir)[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8")); saved.fills[0].time = time;
    writeFileSync(file, JSON.stringify(saved));
    clock(dir, "disconnected", "2026-10-07T11:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account");
      expect(account.source).toBe("ibkr_last_live"); expect(account.fillsToday).toEqual([]);
      expect(account.recentTradesLastLive.trades.map((t: any) => [t.date, t.time])).toEqual([[date, time]]);
      if (date === null) expect(account.recentTradesLastLive.trades[0].dateUnavailable).toBe("Execution timezone or timestamp unavailable; trading date unknown.");
      expect((await call("whats_new", { peek: true })).ownerTradingLast7d.executions).toBe(date ? 1 : 0);
      // Once the statement covers October 6, its execution must not be counted again.
      writeFileSync(join(dir, "flex/trades-latest.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261001" toDate="20261006"><Trade symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20261006" buySell="BUY" quantity="10" tradePrice="10" fifoPnlRealized="0" fxRateToBase="1"/></FlexStatement>`);
      expect((await call("whats_new", { peek: true })).ownerTradingLast7d.executions).toBe(1);
    });
  });
});

for (const [readAt, expectedMark, expectedNav, expectedWeight, expectedCash] of [
  ["2026-10-07T12:00:00Z", 20, 1100, 18.18, 81.82],
  ["2026-10-07T20:00:00Z", 10, 1000, 10, 90],
  ["2026-10-07T22:00:00Z", 10, 1000, 10, 90],
  ["2026-11-27T17:00:00Z", 20, 1100, 18.18, 81.82],
  ["2026-11-27T18:30:00Z", 10, 1000, 10, 90],
] as const) test(`public account compares a same-day close with the saved reading's session time: ${readAt}`, async () => {
  await fixture(async dir => {
    clock(dir, "connected", readAt);
    await withDesk(dir, async call => { expect((await call("account")).holdings[0].last).toBe(10); });
    const day = readAt.slice(0, 10);
    bars(dir, "AAA", [[day, 20]]);
    clock(dir, "disconnected", `${day}T23:00:00Z`);
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("ibkr_last_live");
      expect(account.holdings.map((h: any) => [h.symbol, h.last, h.weightPct])).toEqual([["AAA", expectedMark, expectedWeight]]);
      expect(account.navBase).toBe(expectedNav); expect(account.cashPct).toBe(expectedCash);
      expect(account.markBasis).toBe(expectedMark === 20 ? "dated_close" : "saved_account_mark");
      expect(account.markAsOf).toBe(expectedMark === 20 ? day : readAt.replace("Z", ".000Z"));
      expect(account.navObservation.status).toBe("not_recorded");
    });
  });
});

for (const venue of ["LSE", undefined, "SMART"]) test(`public account retains same-day USD marks without a known US listing: ${venue}`, async () => {
  await fixture(async dir => {
    clock(dir, "connected", "2026-10-07T18:00:00Z");
    await withDesk(dir, async call => { await call("account"); });
    const file = join(dir, "account-readings", files(dir)[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.positions[0].primaryExchange = venue;
    if (venue === undefined) delete saved.positions[0].exchange;
    writeFileSync(file, JSON.stringify(saved));
    const stored = readFileSync(file, "utf8");
    bars(dir, "AAA", [["2026-10-07", 20]]);
    clock(dir, "disconnected", "2026-10-07T23:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("ibkr_last_live"); expect(account.asOf).toBe("2026-10-07T18:00:00.000Z");
      expect(account.holdings.map((h: any) => [h.symbol, h.last, h.weightPct])).toEqual([["AAA", 10, 10]]);
      expect(account.navBase).toBe(1000); expect(account.cashPct).toBe(90);
      expect(account.markBasis).toBe("saved_account_mark"); expect(account.markAsOf).toBe("2026-10-07T18:00:00.000Z");
      expect(account.navObservation.status).toBe("not_recorded");
    });
    expect(readFileSync(file, "utf8")).toBe(stored);
    // A subsequent dated close remains eligible, even when the listing is foreign/unknown.
    bars(dir, "AAA", [["2026-10-07", 20], ["2026-10-08", 20]]);
    clock(dir, "disconnected", "2026-10-08T23:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("ibkr_last_live"); expect(account.navBase).toBe(1100);
      expect(account.holdings.map((h: any) => [h.symbol, h.last, h.weightPct])).toEqual([["AAA", 20, 18.18]]);
      expect(account.markBasis).toBe("dated_close"); expect(account.markAsOf).toBe("2026-10-08");
    });
  });
});

for (const fx of [0, -1, undefined]) test(`public account keeps saved weights unavailable with unusable FX: ${fx}`, async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    const file = join(dir, "account-readings", files(dir)[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.positions[0].currency = "EUR"; saved.fx.EUR = fx;
    writeFileSync(file, JSON.stringify(saved));
    clock(dir, "disconnected", "2026-10-07T11:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("ibkr_last_live"); expect(account.baseCurrency).toBe("USD");
      expect(account.navBase).toBe(1000); expect(account.cashPct).toBe(90);
      expect(account.holdings.map((h: any) => [h.symbol, h.currency, h.last, h.weightPct, h.weightUnavailable]))
        .toEqual([["AAA", "EUR", 10, null, "Fallback value, FX rate or NAV unavailable."]]);
      expect(account.investedPct).toBeNull();
      expect(account.navObservation.status).toBe("not_recorded");
    });
  });
});

test("public account applies the same current-close valuation to the statement fallback", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T22:00:00Z");
    statement(dir, "20261006"); bars(dir, "STATEMENT", [["2026-10-07", 30]]);
    await withDesk(dir, async call => {
      const account = await call("account", { absolute: true });
      expect(account.source).toBe("flex_eod"); expect(account.navBase).toBe(1100); expect(account.cashPct).toBe(72.73);
      expect({ markAsOf: account.markAsOf, markBasis: account.markBasis, ...account.holdings[0] }).toMatchObject({ last: 30, weightPct: 27.27, markAsOf: "2026-10-07", markBasis: "dated_close" });
      expect(account.navObservation.status).toBe("not_recorded");
    });
    expect(existsSync(join(dir, "wealth"))).toBe(false);
  });
});

test("public account's minute cache cannot carry yesterday's fills across New York midnight", async () => {
  await fixture(async dir => {
    clock(dir, "connected", "2026-10-07T03:59:40Z");
    await withDesk(dir, async call => {
      expect((await call("account")).fillsToday).toHaveLength(1);
      clock(dir, "disconnected", "2026-10-07T04:00:10Z");
      const account = await call("account");
      expect(account.fillsToday).toEqual([]);
      expect(account.recentTradesLastLive.trades.map((t: any) => t.date)).toEqual(["2026-10-06"]);
      expect(account.asOf).toBe("2026-10-07T03:59:40.000Z");
    });
    expect(files(dir)).toHaveLength(1);
  });
});

function archiveReading(dir: string, fetchedAt: string, fields: object = {}) {
  mkdirSync(join(dir, "account-readings"), { recursive: true });
  writeFileSync(join(dir, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({
    account: "SYNTHETIC", fetchedAt, accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 900,
    fx: { USD: 1 }, positions: [], fills: [], ...fields,
  }));
}

test("named account session combines saved and statement fills, costs, and close-to-close profit", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T05:00:00Z");
    bars(dir, "AAA", [["2026-10-05", 5], ["2026-10-06", 6], ["2026-10-07", 99]]);
    bars(dir, "EURUSD=X", [["2026-10-06", 2], ["2026-10-07", 5]]);
    const option = { symbol: "OPT 261023C00010000", conId: 456, secType: "OPT", currency: "USD", quantity: -1,
      marketPrice: 2, marketValue: -200, avgCost: 3, unrealizedPnl: 100, option: { underlying: "OPT", expiry: "2026-10-23", strike: 10, right: "C", multiplier: 100 } };
    archiveReading(dir, "2026-10-05T20:02:00.000Z", { netLiquidation: 1240, totalCash: 1350, positions: [
      { symbol: "AAA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 9, marketValue: 90, avgCost: 8, unrealizedPnl: 10 },
      option,
    ] });
    const positionReport = (day: string, price: number, optionPrice: number, cash = "") => `<FlexStatement accountId="SYNTHETIC" fromDate="${day}" toDate="${day}"><AccountInformation currency="USD"/><EquitySummaryByReportDateInBase reportDate="${day}" total="1250"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="1100"/>
      <OpenPositions><OpenPosition symbol="AAA" position="12" assetCategory="STK" currency="USD" markPrice="${price}" fxRateToBase="1"/>
      <OpenPosition symbol="${option.symbol}" conid="456" position="-1" assetCategory="OPT" currency="USD" markPrice="${optionPrice}" multiplier="100" positionValue="${-100 * optionPrice}" fxRateToBase="1"/></OpenPositions>${cash}</FlexStatement>`;
    mkdirSync(join(dir, "flex/history"));
    writeFileSync(join(dir, "flex/history/account-20261005-20261005.xml"), positionReport("20261005", 10, 2, `<CashTransactions>
      <CashTransaction dateTime="20261005;155900" type="Deposits/Withdrawals" amount="250" currency="USD"/>
      <CashTransaction dateTime="20261005;100000" type="Broker Interest Paid" amount="-5" currency="USD"/></CashTransactions>`));
    writeFileSync(join(dir, "flex/latest.xml"), positionReport("20261006", 12, 1.5));
    const fill = { execId: "fixture-buy", time: "20261006 15:00:00 US/Eastern", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BUY", quantity: 2, price: 11, currency: "USD" };
    const sell = { ...fill, execId: "fixture-sell", time: "20261006-19:30:00", side: "SELL", quantity: 1, price: 13 };
    const late = { ...fill, execId: "fixture-late", time: "20261006-20:00:01", quantity: 3, price: 30 };
    const priorAfterHours = { ...fill, execId: "fixture-after-hours", time: "20261005-20:10:00", price: 11.5 };
    archiveReading(dir, "2026-10-05T20:15:00.000Z", { fills: [priorAfterHours] });
    archiveReading(dir, "2026-10-06T19:15:00.000Z", { fills: [fill] });
    archiveReading(dir, "2026-10-06T19:45:00.000Z", { fills: [fill, sell] });
    archiveReading(dir, "2026-10-06T22:00:00.000Z", { fills: [late], netLiquidation: 2000 });
    archiveReading(dir, "2026-10-07T04:30:00.000Z");
    writeFileSync(join(dir, "flex/trades-latest.xml"), `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261006">
      <Trades><Trade ibExecID="fixture-buy" symbol="AAA" assetCategory="STK" currency="USD" buySell="BUY" quantity="2" tradePrice="11" ibCommission="-1" ibCommissionCurrency="EUR" dateTime="20261006;150000" tradeDate="20261006" levelOfDetail="EXECUTION"/>
      <Trade ibExecID="fixture-after-hours" symbol="AAA" assetCategory="STK" currency="USD" buySell="BUY" quantity="2" tradePrice="11.5" closePrice="10" ibCommission="-0.5" dateTime="20261005;161000" tradeDate="20261005" levelOfDetail="EXECUTION"/>
      <Trade symbol="BOUNDARY" assetCategory="STK" currency="USD" buySell="BUY" quantity="1" tradePrice="1" closePrice="2" ibCommission="-10" dateTime="20261005;160000" tradeDate="20261005" levelOfDetail="EXECUTION"/>
      <Trade ibExecID="statement-only" symbol="BBB" assetCategory="STK" currency="USD" buySell="BUY" quantity="3" tradePrice="5" closePrice="7" ibCommission="0" dateTime="20261006;141500" tradeDate="20261006" levelOfDetail="EXECUTION" notes="A;O" netCash="-15"/></Trades>
      <CashTransactions><CashTransaction dateTime="20261006;100000" type="Broker Interest Paid" amount="-3" currency="USD"/>
      <CashTransaction dateTime="20261006;100000" type="Deposits/Withdrawals" amount="1000" currency="USD"/></CashTransactions>
      <OptionEAEs><OptionEAE date="20261006" transactionType="Assignment" symbol="CCC" proceeds="-40" currency="USD"/></OptionEAEs>
      </FlexStatement></FlexStatements></FlexQueryResponse>`);
    await withDesk(dir, async call => {
      const account = await call("account", { sessionDate: "2026-10-06", absolute: true });
      expect(account.fillsToday).toEqual([]);
      expect(account.recentTradesLastLive.trades).toHaveLength(4);
      expect(account.recentTradesEod.trades[0]).toMatchObject({ commission: -1, commissionCurrency: "EUR" });
      expect(account.statementCash).toContainEqual({ date: "2026-10-05", kind: "financing", amount: -5, currency: "USD", source: "cash_transaction" });
      const session = account.session;
      expect(session.fills).toHaveLength(4);
      expect(session.fills.find((f: any) => f.price === 11.5)).toMatchObject({ date: "2026-10-05", confirmation: "statement_confirmed", commission: -0.5 });
      expect(session.fills.some((f: any) => f.price === 30 || f.symbol === "BOUNDARY")).toBe(false);
      expect(session.fills.find((f: any) => f.price === 11)).toMatchObject({ confirmation: "statement_confirmed", commission: -1, commissionCurrency: "EUR" });
      expect(session.fills.find((f: any) => f.price === 13)).toMatchObject({ confirmation: "live_only", commission: null });
      expect(session.fills.find((f: any) => f.symbol === "BBB")).toMatchObject({ confirmation: "statement_confirmed", commission: 0, assignmentCash: -15 });
      expect(session.note).toContain("Flex has yet to confirm some fills. Some commissions are unavailable.");
      expect(session.statementCash).toEqual([
        { date: "2026-10-06", kind: "financing", amount: -3, currency: "USD", source: "cash_transaction" },
        { date: "2026-10-06", kind: "assignment", amount: -40, currency: "USD", source: "assignment_proceeds", symbol: "CCC" },
      ]);
      expect(session.return).toMatchObject({ pct: 6.2, priorClose: "2026-10-05", openingAsOf: "2026-10-05T20:02:00.000Z",
        heldPositionsPct: 5.6, tradesPct: 0.6, currency: "USD", heldPositionsProfit: 70, tradesProfit: 7.5 });
    });
  });
});

test("named account session names unpriced lines, missing opening data, and sessions that have not closed", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T18:00:00Z");
    bars(dir, "AAA", [["2026-10-06", 11]], "USD", "unadjusted price; dividends unadjusted");
    bars(dir, "BBB", [["2026-10-06", 12]], "USD", "unadjusted price; dividends unadjusted");
    bars(dir, "CCC", [["2026-10-06", 12]], "EUR", "unadjusted price; dividends unadjusted");
    bars(dir, "MIXED", [["2026-10-05", 10], ["2026-10-06", 11]]);
    mkdirSync(join(dir, "flex/history"));
    writeFileSync(join(dir, "flex/history/account-20261005-20261005.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261005" currency="USD">
      <EquitySummaryByReportDateInBase reportDate="20261005" total="1500"/>
      <OpenPositions><OpenPosition symbol="AAA" assetCategory="STK" currency="USD" position="10"/>
      <OpenPosition symbol="MIXED" assetCategory="STK" currency="USD" position="10"/>
      <OpenPosition symbol="SPLT" assetCategory="STK" currency="USD" position="10" conid="200" markPrice="20"/></OpenPositions>
      <CashTransactions><CashTransaction dateTime="20261005;155900" type="Deposits/Withdrawals" amount="200" currency="USD"/></CashTransactions></FlexStatement>`);
    writeFileSync(join(dir, "flex/trades-latest.xml"), `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20261006" toDate="20261006">
      <Trade ibExecID="missing-price" symbol="NOPRICE" assetCategory="STK" currency="USD" buySell="BUY" quantity="1" closePrice="17" ibCommission="-0.25" dateTime="20261006;150000" tradeDate="20261006" levelOfDetail="EXECUTION"/>
      <Trade symbol="NOSIDE" assetCategory="STK" currency="USD" buySell="UNKNOWN" quantity="1" tradePrice="4" closePrice="9" ibCommission="-0.5" dateTime="20261006;150000" tradeDate="20261006" levelOfDetail="EXECUTION"/>
      <Trade symbol="SPLT" conid="200" assetCategory="STK" currency="USD" buySell="BUY" quantity="1" tradePrice="9" closePrice="10" dateTime="20261006;150000" tradeDate="20261006" levelOfDetail="EXECUTION"/>
      <CorporateAction symbol="SPLT" conid="200" assetCategory="STK" currency="USD" type="FS" dateTime="20261006;090000" reportDate="20261006" splitRatio="2"/>
      </FlexStatement></FlexStatements></FlexQueryResponse>`);
    archiveReading(dir, "2026-10-06T21:00:00.000Z", { fills: [
      { execId: "known", time: "20261006-19:00:00", symbol: "BBB", underlying: "BBB", secType: "STK", side: "BUY", quantity: 3, price: 11, currency: "USD" },
      { execId: "no-fx", time: "20261006-19:00:00", symbol: "CCC", underlying: "CCC", secType: "STK", side: "BUY", quantity: 1, price: 11, currency: "EUR" },
      { execId: "missing-price", time: "20261006-19:00:00", symbol: "NOPRICE", underlying: "NOPRICE", secType: "STK", side: "BUY", quantity: 1, price: 15, currency: "USD" },
    ] });
    await withDesk(dir, async call => {
      const session = (await call("account", { sessionDate: "2026-10-06" })).session;
      expect(session.return).toMatchObject({ pct: 0.15, heldPositionsPct: 0, tradesPct: 0.15, openingAsOf: "2026-10-05" });
      expect(session.return.reason).toContain("AAA position (prior close)");
      expect(session.return.reason).toContain("CCC buy fill (EUR FX)");
      expect(session.return.reason).toContain("MIXED position (close has no verified as-traded basis)");
      expect(session.return.reason).toContain("SPLT position (share split in the session)");
      expect(session.return.reason).toContain("SPLT buy fill (share split in the session)");
      expect(session.return.reason).toContain("NOPRICE buy fill (unverified execution price)");
      expect(session.return.reason).toContain("NOSIDE fill (unverified execution side)");
      expect(session.fills.find((f: any) => f.symbol === "NOPRICE" && f.confirmation === "statement_unverified")).toMatchObject({ price: null, commission: -0.25 });
      expect(session.fills.find((f: any) => f.symbol === "NOSIDE")).toMatchObject({ side: null, commission: -0.5, confirmation: "statement_unverified" });
      expect(session.return.heldPositionsProfit).toBeUndefined();
      expect((await call("account", { sessionDate: "2026-10-05" })).session.return).toMatchObject({ pct: null, reason: expect.stringContaining("No saved account reading") });
      expect((await call("account", { sessionDate: "2026-10-07" })).session.return).toMatchObject({ pct: null, reason: expect.stringContaining("has not closed") });
      expect((await call("account", { sessionDate: "2026-10-04" })).session.return).toMatchObject({ pct: null, reason: expect.stringContaining("No regular New York session") });
    });
    clock(dir, "disconnected", "2026-10-06T20:10:00Z");
    await withDesk(dir, async call => {
      const session = (await call("account", { sessionDate: "2026-10-06" })).session;
      expect(session.return).toMatchObject({ pct: null, reason: expect.stringContaining("No saved reading at or after the requested close") });
    });
  });
});

test("named session leaves opening NAV unavailable when there is a cash flow after the saved reading", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T05:00:00Z");
    archiveReading(dir, "2026-10-05T17:00:00.000Z", { netLiquidation: 800 });
    archiveReading(dir, "2026-10-06T22:00:00.000Z");
    mkdirSync(join(dir, "flex/history"));
    writeFileSync(join(dir, "flex/history/account-20261005-20261005.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261005" currency="USD">
      <CashTransactions><CashTransaction dateTime="20261005;155500" type="Deposits/Withdrawals" amount="200" currency="USD"/></CashTransactions></FlexStatement>`);
    await withDesk(dir, async call => {
      const { session } = await call("account", { sessionDate: "2026-10-06" });
      expect(session.return).toMatchObject({ pct: null, reason: expect.stringContaining("No verified account value") });
    });
  });
});

test("named session withholds a Flex NAV exposed to late cash and accepts a regular-close reading", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T05:00:00Z");
    archiveReading(dir, "2026-10-05T21:45:00.000Z", { netLiquidation: 1200 });
    archiveReading(dir, "2026-10-06T22:00:00.000Z");
    mkdirSync(join(dir, "flex/history"));
    const accountFile = join(dir, "flex/history/account-20261005-20261005.xml");
    const tradesFile = join(dir, "flex/trades-latest.xml");
    const flow = (at: string) => `<CashTransaction dateTime="${at}" type="Deposits/Withdrawals" amount="200" currency="USD"/>`;
    const accountReport = (cash: string) => `<FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261005" currency="USD">
      <EquitySummaryByReportDateInBase reportDate="20261005" total="1200"/><OpenPositions/><CashTransactions>${cash}</CashTransactions></FlexStatement>`;
    const tradeReport = (cash: string) => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261006" currency="USD">
      <Trade symbol="AAA" currency="USD" assetCategory="STK" buySell="BUY" quantity="2" tradePrice="10" closePrice="20" dateTime="20261006;150000" tradeDate="20261006"/>
      <CashTransactions>${cash}</CashTransactions></FlexStatement></FlexStatements></FlexQueryResponse>`;
    writeFileSync(accountFile, accountReport(flow("20261005;170000")));
    writeFileSync(tradesFile, tradeReport(""));
    await withDesk(dir, async call => {
      const sessionReturn = async () => (await call("account", { sessionDate: "2026-10-06" })).session.return;
      expect(await sessionReturn()).toMatchObject({ pct: null, reason: expect.stringContaining("cash movement after the regular close") });
      writeFileSync(accountFile, accountReport(flow("20261005")));
      expect(await sessionReturn()).toMatchObject({ pct: null, reason: expect.stringContaining("unknown time") });
      writeFileSync(accountFile, accountReport(""));
      writeFileSync(tradesFile, tradeReport(flow("20261005;163000")));
      expect(await sessionReturn()).toMatchObject({ pct: null, reason: expect.stringContaining("cash movement after the regular close") });
      archiveReading(dir, "2026-10-05T20:00:00.000Z", { netLiquidation: 1000 });
      expect(await sessionReturn()).toMatchObject({ pct: 2, openingAsOf: "2026-10-05T20:00:00.000Z" });
    });
  });
});

test("named session prices only verified Flex close and FX rows", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T05:00:00Z");
    archiveReading(dir, "2026-10-05T20:00:00.000Z", { netLiquidation: 1000 });
    archiveReading(dir, "2026-10-06T22:00:00.000Z");
    writeFileSync(join(dir, "flex/latest.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261006" toDate="20261006" currency="USD">
      <OpenPositions>
        <OpenPosition symbol="GOOD" assetCategory="STK" currency="CHF" position="2" reportDate="20261006" markPrice="20"/>
        <OpenPosition symbol="NOFX" assetCategory="STK" currency="EUR" position="2" reportDate="20261006" markPrice="20"/>
        <OpenPosition symbol="STALE" assetCategory="STK" currency="USD" position="2" reportDate="20261005" markPrice="25"/>
        <OpenPosition symbol="FOREIGN" accountId="OTHER-SYNTHETIC" assetCategory="STK" currency="USD" position="2" reportDate="20261006" markPrice="30"/>
        <OpenPosition symbol="FXROW" accountId="OTHER-SYNTHETIC" assetCategory="STK" currency="EUR" position="2" reportDate="20261006" markPrice="30" fxRateToBase="50"/>
      </OpenPositions><ConversionRates>
        <ConversionRate accountId="OTHER-SYNTHETIC" fromCurrency="EUR" toCurrency="USD" reportDate="20261006" rate="100"/>
        <ConversionRate fromCurrency="EUR" toCurrency="USD" reportDate="20261005" rate="100"/>
        <ConversionRate accountId="SYNTHETIC" fromCurrency="CHF" toCurrency="USD" reportDate="20261006" rate="2"/>
      </ConversionRates></FlexStatement>`);
    const trade = (symbol: string, currency: string, extra = "") => `<Trade symbol="${symbol}" currency="${currency}" assetCategory="STK" buySell="BUY" quantity="1" tradePrice="10" dateTime="20261006;150000" tradeDate="20261006" ${extra}/>`;
    writeFileSync(join(dir, "flex/trades-latest.xml"), `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20261005" toDate="20261006" currency="USD">
      <Trades>${trade("GOOD", "CHF")}${trade("NOFX", "EUR", 'reportDate="20261005" fxRateToBase="100"')}${trade("STALE", "USD", 'reportDate="20261005" closePrice="25"')}${trade("FOREIGN", "USD")}</Trades>
      </FlexStatement></FlexStatements></FlexQueryResponse>`);
    await withDesk(dir, async call => {
      const { session } = await call("account", { sessionDate: "2026-10-06", absolute: true });
      expect(session.return).toMatchObject({ pct: 2, tradesProfit: 20 });
      for (const missing of ["NOFX buy fill (EUR FX)", "STALE buy fill (session close)", "FOREIGN buy fill (session close)"])
        expect(session.return.reason).toContain(missing);
    });
  });
});

test("public recent account fills refresh when an older archive changes or is added", async () => {
  await fixture(async dir => {
    clock(dir, "disconnected", "2026-10-07T05:00:00Z");
    const fill = { execId: "fixture-recent", time: "20261006-19:00:00", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BUY", quantity: 1, price: 11, currency: "USD" };
    archiveReading(dir, "2026-10-06T19:30:00.000Z", { fills: [fill] });
    archiveReading(dir, "2026-10-06T22:00:00.000Z");
    await withDesk(dir, async call => {
      expect((await call("account")).recentTradesLastLive.trades.map((t: any) => t.price)).toEqual([11]);
      archiveReading(dir, "2026-10-06T19:30:00.000Z", { fills: [{ ...fill, price: 12 }] });
      archiveReading(dir, "2026-10-06T19:40:00.000Z", { fills: [{ ...fill, execId: "fixture-new", price: 13 }] });
      clock(dir, "disconnected", "2026-10-07T05:02:00Z");
      expect((await call("account")).recentTradesLastLive.trades.map((t: any) => t.price)).toEqual([12, 13]);
    });
  });
});

test("a public live read in a fresh job draft survives successful publication and a parent restart", async () => {
  await fixture(async dir => {
    const draft = join(dir, "job-drafts", "synthetic-account-job");
    const operation = (args: string[]) => {
      const result = Bun.spawnSync([process.execPath, "ops/job-run.ts", ...args], { cwd: root,
        env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "41" } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    };
    expect(existsSync(join(dir, "account-readings"))).toBe(false);
    operation(["prepare", draft]);
    expect(realpathSync(join(draft, "account-readings"))).toBe(join(dir, "account-readings"));
    await withDesk(draft, async call => { expect((await call("account")).source).toBe("ibkr_live"); });
    operation(["publish", draft, dir]); expect(existsSync(draft)).toBe(false);
    expect(files(dir)).toEqual(["2026-10-06T22-00-00.000Z.json"]);
    clock(dir, "disconnected", "2026-10-07T22:00:00Z");
    await withDesk(dir, async call => {
      const account = await call("account"); expect(account.source).toBe("ibkr_last_live");
      expect(account.asOf).toBe("2026-10-06T22:00:00.000Z");
    });
  });
});

test("the public collector uses the newer saved holding book in a network-free dry run", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    expect(files(dir)).toHaveLength(1);

    expect(await collect(dir)).toEqual({ source: "ibkr_last_live", asOf: "2026-10-06T22:00:00.000Z", symbols: 26, priority: 26 });
    statement(dir, "20261007");
    expect(await collect(dir)).toEqual({ source: "flex_eod", asOf: "20261007", symbols: 27, priority: 26 });
  });
});

test("public account and compact handoff keep every sanitized order, option terms and correctly matched fills", async () => {
  await fixture(async dir => {
    clock(dir, "orders-multiple", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => {
      const a = await call("account"), r = a.restingOrders;
      expect(a.source).toBe("ibkr_live");
      expect(r).toMatchObject({ coverage: "complete", source: "ibkr_live", current: true, asOf: "2026-10-06T22:00:00.000Z" });
      expect(r.orders).toHaveLength(5);
      expect(r.orders[0]).toMatchObject({ symbol: "AAA", side: "BUY", quantity: 7, limit: 9.5, timeInForce: "GTC", status: "Submitted", filledQuantity: 2 });
      expect(r.orders.filter((o: any) => o.quantity === 1)).toHaveLength(2);
      expect(r.orders[3]).toMatchObject({ symbol: "AAA 270115C00010000", side: "SELL", quantity: 3, limit: 1.25, timeInForce: "GTD", goodTill: "20261030 16:00:00 US/Eastern", filledQuantity: 1,
        option: { underlying: "AAA", right: "C", strike: 10, expiry: "20270115", multiplier: 100 } });
      expect(r.orders[4]).toMatchObject({ quantity: null, limit: null, stop: null, filledQuantity: null, status: "unknown" });
      expect(JSON.stringify(a)).not.toMatch(/SYNTHETIC|SECOND|permId|clientId|orderId|orderRef|acctNumber/);
      const compact = await call("whats_new", { peek: true }), detail = await call("whats_new", { peek: true, detail: true });
      expect(compact.account.restingOrders).toEqual(r); expect(detail.account.restingOrders).toEqual(r);
      expect(JSON.stringify(compact).length).toBeLessThanOrEqual(40000);
      expect(compact.projection.overTarget).toBe(false);
    });
    const saved = JSON.parse(readFileSync(join(dir, "account-readings", files(dir)[0]!), "utf8"));
    expect(saved.restingOrders.orders).toHaveLength(5);
    expect(JSON.stringify(saved.restingOrders)).not.toMatch(/SYNTHETIC|SECOND|permId|clientId|orderId/);
  });
});

test("public orders use the same configured account as the holdings", async () => {
  await fixture(async dir => {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ibkr: { account: "SECOND", timeoutMs: 1500 } }));
    clock(dir, "orders-multiple", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => {
      const a = await call("account");
      expect(a.restingOrders.coverage).toBe("complete"); expect(a.restingOrders.orders).toHaveLength(1);
      expect(a.restingOrders.orders[0].filledQuantity).toBe(6);
      expect(JSON.stringify(a)).not.toContain("SECOND");
    });
  });
});

test("only an open-order end event certifies an empty public list", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => {
      expect((await call("account")).restingOrders).toMatchObject({ coverage: "complete", source: "ibkr_live", current: true, orders: [] });
    });
  });
});

for (const [mode, length, reason] of [["orders-timeout", 1, "timed out"], ["orders-timeout-empty", 0, "timed out"], ["orders-error", 0, "broker error 321"], ["orders-disconnect", 0, "disconnected"], ["orders-missing-account", 1, "coverage is incomplete"]] as const)
  test(`public account preserves holdings but never certifies failed or partial orders: ${mode}`, async () => {
    await fixture(async dir => {
      clock(dir, mode, "2026-10-06T22:00:00Z");
      await withDesk(dir, async call => {
        const a = await call("account");
        expect(a.source).toBe("ibkr_live"); expect(a.holdings[0].symbol).toBe("AAA");
        expect(a.restingOrders).toMatchObject({ coverage: "unavailable", source: "ibkr_live", current: false });
        expect(a.restingOrders.orders).toHaveLength(length); expect(a.restingOrders.reason).toContain(reason);
        expect(JSON.stringify(a)).not.toContain("Private broker text");
        expect((await call("whats_new", { peek: true })).account.restingOrders).toEqual(a.restingOrders);
      });
      expect(files(dir)).toHaveLength(1);
    });
  });

test("a broker outage during orders cannot save or certify remembered holdings", async () => {
  await fixture(async dir => {
    clock(dir, "orders-core-outage", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => {
      const a = await call("account");
      expect(a.source).toBe("flex_eod"); expect(a.restingOrders).toMatchObject({ coverage: "unknown", current: false });
    });
    expect(files(dir)).toHaveLength(0);
  });
});

test("saved orders remain explicitly historical through statement fallback and cache-only dashboard reads", async () => {
  await fixture(async dir => {
    clock(dir, "orders-multiple", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => { await call("account"); });
    clock(dir, "disconnected", "2026-10-08T12:00:00Z");
    statement(dir, "20261007");
    await withDesk(dir, async call => {
      const a = await call("account"); expect(a.source).toBe("flex_eod");
      expect(a.restingOrders).toMatchObject({ coverage: "complete", source: "ibkr_last_live", current: false, asOf: "2026-10-06T22:00:00.000Z" });
      expect(a.restingOrders.note).toContain("not confirmed to rest now"); expect(a.restingOrders.orders).toHaveLength(5);
    });
    const result = Bun.spawnSync([process.execPath, "test/fixtures/account-readings-probe.ts", dir, "cached"], { cwd: root,
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).restingOrders).toMatchObject({ source: "ibkr_last_live", current: false, asOf: "2026-10-06T22:00:00.000Z" });
  });
});

test("legacy saved readings have unknown order coverage rather than a confirmed empty book", async () => {
  await fixture(async dir => {
    await withDesk(dir, async call => { await call("account"); });
    const file = join(dir, "account-readings", files(dir)[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8")); delete saved.restingOrders; writeFileSync(file, JSON.stringify(saved));
    clock(dir, "disconnected", "2026-10-07T12:00:00Z");
    await withDesk(dir, async call => {
      const a = await call("account"); expect(a.source).toBe("ibkr_last_live");
      expect(a.restingOrders).toMatchObject({ coverage: "unknown", source: "none", current: false, orders: [] });
      expect(a.restingOrders.note).toContain("does not establish");
    });
  });
});

test("broker identity upgrades deduplicate while client collisions and ambiguous statuses remain separate", async () => {
  await fixture(async dir => {
    clock(dir, "orders-identity", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => {
      const r = (await call("account")).restingOrders;
      expect(r.coverage).toBe("complete"); expect(r.orders).toHaveLength(2);
      expect(r.orders.map((o: any) => [o.status, o.filledQuantity])).toEqual([["Submitted", 2], ["Submitted", 3]]);
    });
  });
});

test("orders without safe identity are never merged or certified as complete", async () => {
  await fixture(async dir => {
    clock(dir, "orders-unknown-identity", "2026-10-06T22:00:00Z");
    await withDesk(dir, async call => {
      const r = (await call("account")).restingOrders;
      expect(r.coverage).toBe("unavailable"); expect(r.orders).toHaveLength(2);
    });
  });
});

test("the compact handoff keeps all orders and admits an unavoidable size floor", async () => {
  await fixture(async dir => {
    clock(dir, "orders-large", "2026-10-06T22:00:00Z");
    // The target follows the protected parts, so only rows that may not be cut can exceed it: the orders
    // alone must be larger than the allowance above those parts.
    await withDesk(dir, async call => {
      const result = await call("whats_new", { peek: true });
      expect(result.account.restingOrders.coverage).toBe("complete"); expect(result.account.restingOrders.orders).toHaveLength(600);
      expect(result.projection.overTarget).toBe(true); expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(result.projection.targetBytes);
    });
  });
});

test("cache-only public account never presents a process-cached agent order read as current", async () => {
  await fixture(async dir => {
    clock(dir, "orders-multiple", "2026-10-06T22:00:00Z");
    const result = Bun.spawnSync([process.execPath, "test/fixtures/account-readings-probe.ts", dir, "cached-after-live"], { cwd: root,
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const r = JSON.parse(result.stdout.toString()).restingOrders;
    expect(r).toMatchObject({ source: "ibkr_last_live", current: false, coverage: "complete", asOf: "2026-10-06T22:00:00.000Z" });
    expect(r.orders).toHaveLength(5);
  });
});

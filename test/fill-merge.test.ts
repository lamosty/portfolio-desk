import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const root = join(import.meta.dir, "..");
const fill = (extra = {}) => ({ time: "20261002-14:00:00", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BUY", quantity: 2, price: 50, currency: "USD", ...extra });
const row = (id = "", price = 50) => `<Trade accountId="SYNTHETIC" symbol="AAA" assetCategory="STK" buySell="BUY" quantity="2" tradePrice="${price}" currency="USD" fxRateToBase="1" fifoPnlRealized="0" tradeDate="20261002" levelOfDetail="EXECUTION"${id ? ` ibExecID="${id}"` : ""}/>`;
function fixture(trades: string, fills: ReturnType<typeof fill>[], through = "") {
  const dir = mkdtempSync(join(tmpdir(), "desk-fill-merge-"));
  mkdirSync(join(dir, "flex")); mkdirSync(join(dir, "account-readings"));
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SPY", marketdata: { dailyBudget: 0 } }));
  writeFileSync(join(dir, "control.json"), JSON.stringify({ mode: "success", now: "2026-10-10T04:00:00Z" }));
  const book = '<FlexStatement accountId="SYNTHETIC" fromDate="20261001" toDate="20261002"><AccountInformation currency="USD"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="900"/><OpenPosition symbol="AAA" assetCategory="STK" currency="USD" position="2" markPrice="50" positionValue="100" fxRateToBase="1"/></FlexStatement>';
  writeFileSync(join(dir, "flex/latest.xml"), book);
  writeFileSync(join(dir, "flex/trades-latest.xml"), `<FlexStatement accountId="SYNTHETIC" fromDate="20261001"${through ? ` toDate="${through}"` : ""}>${trades}</FlexStatement>`);
  save(dir, fills); return dir;
}
function save(dir: string, fills: ReturnType<typeof fill>[]) {
  const fetchedAt = "2026-10-04T01:00:00.000Z";
  writeFileSync(join(dir, "account-readings", fetchedAt.replaceAll(":", "-") + ".json"), JSON.stringify({ account: "SYNTHETIC", fetchedAt, accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 900, fx: { USD: 1 }, positions: [], fills }));
}
async function withClient(dir: string, run: (call: (name: string, args?: any) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: "fill-merge", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/flex-refresh-probe.ts", dir], cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  try { await run(async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); expect(r.isError, JSON.stringify(r.content)).toBeFalsy(); return JSON.parse((r.content as any)[0].text); }); }
  finally { await client.close(); }
}
const warning = "Statement coverage is unknown; saved fills without a verified distinct execution identity may overlap the statement. Merged execution count and totals are unavailable; other summaries use only unambiguous executions. Unmerged fill evidence is retained.";
test("public undated Flex plus an unidentified saved fill exposes overlap rather than counting two trades", async () => {
  const dir = fixture(row(), [fill()]), original = readFileSync(join(dir, "flex/trades-latest.xml"), "utf8");
  try { await withClient(dir, async call => {
    const score = await call("scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: null, observedExecutions: 1, realizedMissing: 0, statementThrough: "", statementEndsBeforeWindow: true });
    expect(score.ownerTrading.coverage.fillMerge).toEqual({ status: "ambiguous_overlap", note: warning, unmergedFills: [{ ...fill(), date: "2026-10-02" }] });
    expect(score.ownerTrading.realizedPctNav).toBeUndefined();
    // A shorter window cannot inherit uncertainty from evidence outside it.
    const changes = await call("whats_new", { peek: true }); expect(changes.ownerTradingLast7d.executions).toBe(0);
    writeFileSync(join(dir, "control.json"), JSON.stringify({ mode: "success", now: "2026-10-08T04:00:00Z" }));
    const withinWeek = (await call("whats_new", { peek: true })).ownerTradingLast7d;
    expect(withinWeek).toMatchObject({ executions: null, observedExecutions: 1, fillMerge: { status: "ambiguous_overlap", note: warning } });
    expect(withinWeek.realizedPctNav).toBeUndefined();
    expect(readFileSync(join(dir, "flex/trades-latest.xml"), "utf8")).toBe(original);
  }); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("public undated merge deduplicates a verified execution ID after loading a saved reading", async () => {
  const dir = fixture(row("synthetic.execution.1"), [fill({ execId: "synthetic.execution.1" })]);
  try { await withClient(dir, async call => {
    const score = await call("scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: 1, realizedMissing: 0, statementThrough: "" });
    expect(score.ownerTrading.coverage.fillMerge).toBeUndefined();
    expect((await call("account")).recentTradesLastLive.trades[0].execId).toBe("synthetic.execution.1");
  }); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("public undated merge counts a verified distinct execution ID once", async () => {
  const dir = fixture(row("synthetic.execution.1"), [fill({ execId: "synthetic.execution.2" })]);
  try { await withClient(dir, async call => {
    const score = await call("scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: 2, realizedMissing: 1, statementThrough: "" });
    expect(score.ownerTrading.coverage.fillMerge).toBeUndefined();
  }); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("public undated merge does not certify inconsistent records sharing an execution ID", async () => {
  const dir = fixture(row("synthetic.execution.1"), [fill({ execId: "synthetic.execution.1", price: 51 })]);
  try { await withClient(dir, async call => {
    const score = await call("scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: null, observedExecutions: 1 });
    expect(score.ownerTrading.coverage.fillMerge.unmergedFills).toEqual([{ ...fill({ execId: "synthetic.execution.1", price: 51 }), date: "2026-10-02" }]);
  }); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("public dated merge preserves scoreboard figures, adds later fills once and ignores inside-coverage fills", async () => {
  const sale = '<Trade symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20261002" buySell="SELL" quantity="1" tradePrice="55" fifoPnlRealized="5" fxRateToBase="1" openCloseIndicator="C" levelOfDetail="EXECUTION"/>';
  const lot = '<Lot symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20261002" buySell="SELL" quantity="1" cost="-50" fifoPnlRealized="5" fxRateToBase="1" openCloseIndicator="C" openDateTime="20261001;120000" levelOfDetail="CLOSED_LOT"/>';
  const later = fill({ time: "20261003-14:00:00", symbol: "BBB", underlying: "BBB" });
  const dir = fixture(row() + sale + lot, [fill(), fill({ side: "SELL", quantity: 1, price: 55 }), later], "20261002");
  let first: any;
  try {
    await withClient(dir, async call => {
      first = (await call("scoreboard", { period: "all" })).ownerTrading;
      expect(first.coverage).toMatchObject({ executions: 3, closedExecutions: 1, realizedMissing: 1, statementThrough: "2026-10-02", closedLotPnlReconciles: true });
      expect(first.reportedRealizedPctNav).toBe(0.5); expect(first.realizedPctNav).toBeUndefined();
      expect(first.outcomes).toMatchObject({ closedLots: 1, winners: 1, losers: 0, winRatePct: 100, avgWinningPct: 10, medianWinnerHoldingDays: 1 });
      expect(first.quickRoundTrips).toEqual({ unit: "long share sale decisions with quantity-weighted holding age within 5 calendar days", count: 1, realizedPctNav: 0.5 });
      expect(first.coverage.fillMerge).toBeUndefined();
    });
    save(dir, [later]);
    await withClient(dir, async call => { expect((await call("scoreboard", { period: "all" })).ownerTrading).toEqual(first); });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

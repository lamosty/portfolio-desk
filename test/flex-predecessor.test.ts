import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentFlexRecord, parseFlexTrades, parseFlexPackEvidence } from "../src/data/flex";
import { splitFlexHistory } from "../src/data/flex-history-data";
import { mergeTrades, aggregateTrades } from "../src/mirror";
import { buildTradingPack, csv, type PackInput } from "../scripts/trading-record-pack";

const current = "SYNTH-CURRENT", old = "SYNTH-PREDECESSOR", other = "SYNTH-UNLISTED";
const predecessors = [{ account: old, label: "old account" }];
const statement = (account: string, from: string, to: string, body: string) => `<FlexStatement accountId="${account}" fromDate="${from}" toDate="${to}" currency="USD"><AccountInformation accountId="${account}" currency="USD" dateOpened="20200101" dateFunded="20200102" dateClosed=""/>${body}</FlexStatement>`;
const envelope = (...statements: string[]) => `<FlexQueryResponse><FlexStatements count="${statements.length}">${statements.join("")}</FlexStatements></FlexQueryResponse>`;
const trade = (account: string, date: string, id: string, side = "BUY", quantity = 10, price = 10) => `<Trade accountId="${account}" transactionID="${id}" conid="42" symbol="SYNTH" currency="USD" assetCategory="STK" tradeDate="${date}" buySell="${side}" quantity="${quantity}" tradePrice="${price}" fxRateToBase="1" levelOfDetail="EXECUTION" openCloseIndicator="${side === "BUY" ? "O" : "C"}"/>`;
const latest = envelope(statement(current, "20240901", "20240930", `<Trades>${trade(current, "20240920", "shared", "SELL")}</Trades>`));
const history = (path: string, account: string, rows: string, from = "20200101", to = "20201231") => ({ path, xml: envelope(statement(account, from, to, `<Trades>${rows}</Trades>`)) });
const packInput = (record: ReturnType<typeof parseFlexTrades>): PackInput => ({ trades: record.trades, transfers: record.transfers, corporateActions: record.corporateActions,
  closedLots: record.closedLots, from: "2020-01-01", asOf: "2024-09-30", coveredThrough: record.coveredUntil, currentAccount: current, baseCurrency: "USD",
  benchmark: { symbol: "FUND", currency: "USD", evidence: "synthetic", bars: [] }, prices: {}, nav: record.navRows ?? [], labels: {} });

test("predecessor merge owns each account-day separately and allows the same transaction ID across accounts", () => {
  const r = parseFlexTrades(latest, [history("old.xml", old, trade(old, "20200310", "shared")),
    history("old-overlap.xml", old, trade(old, "20200310", "shared")), history("foreign.xml", other, trade(other, "20200310", "foreign")),
    history("current-overlap.xml", current, trade(current, "20240920", "shared", "SELL"), "20240901", "20240930")], predecessors);
  expect(r.trades).toHaveLength(2);
  expect(r.trades.map(t => t.account)).toEqual([current, old]);
  expect(r.trades[1]!.accountLabel).toBe("old account");
  expect(r.firstTradeDate).toBe("2020-03-10");
  expect(r.mergeError).toBeUndefined();
  expect(r.ignoredFiles).toEqual([{ path: "foreign.xml", reason: expect.stringContaining("not the current account or a listed predecessor") }]);
  const publicRecord = mergeTrades(r.trades, [], "2024-09-30", r.coveredUntil);
  expect(JSON.stringify(publicRecord)).not.toContain(old);
  expect(JSON.stringify(publicRecord)).not.toContain(current);
  const sameDay = publicRecord.trades.map(t => ({ ...t, date: "2024-09-20", side: "BUY" as const }));
  expect(aggregateTrades(sameDay)).toHaveLength(2);
  const overlappingAccounts = parseFlexTrades(latest, [history("same-day.xml", old, trade(old, "20240920", "shared"), "20240901", "20240930")], predecessors);
  expect(overlappingAccounts.trades).toHaveLength(2);
  const ignoredPath = parseFlexTrades(latest, [history(`history/trades-${other}.xml`, other, "")], predecessors);
  expect(JSON.stringify(ignoredPath.ignoredFiles)).not.toContain(other);
});

test("scoreboard scopes trades, lots and its first date to the current account while the pack retains the predecessor", () => {
  const oldLot = `<Lot accountId="${old}" symbol="SYNTH" conid="42" currency="USD" assetCategory="STK" tradeDate="20200311" openDateTime="20200310;120000" buySell="SELL" quantity="10" openCloseIndicator="C" levelOfDetail="CLOSED_LOT"/>`;
  const r = parseFlexTrades(latest, [history("old.xml", old, trade(old, "20200310", "buy") + oldLot)], predecessors);
  const scoped = currentFlexRecord(r);
  expect(scoped.trades).toHaveLength(1);
  expect(scoped.trades.every(t => t.account === current)).toBe(true);
  expect(scoped.closedLots).toHaveLength(0);
  expect(scoped.firstTradeDate).toBe("2024-09-20");
  expect(buildTradingPack(packInput(r)).rows.some(row => row.account === "old account")).toBe(true);
});

test("duplicate identities and empty winning reporting days are isolated to the predecessor", () => {
  const r = parseFlexTrades(latest, [history("older.xml", old, trade(old, "20200310", "repeat")),
    history("newer.xml", old, trade(old, "20210310", "repeat"), "20210101", "20211231")], predecessors);
  expect(r.mergeError).toContain("repeated execution");
  expect(r.trades.filter(t => t.account === current)).toHaveLength(1);
  expect(r.trades.filter(t => t.account === old)).toHaveLength(1);
  const empty = parseFlexTrades(latest, [history("stale.xml", old, trade(old, "20200310", "stale")), history("winning.xml", old, "")], predecessors);
  expect(empty.trades.filter(t => t.account === old)).toHaveLength(0);
  const rollingDuplicate = latest.replace("</Trades>", trade(current, "20240920", "shared", "SELL") + "</Trades>");
  const isolated = parseFlexTrades(rollingDuplicate, [history("old.xml", old, trade(old, "20200310", "old"))], predecessors);
  expect(isolated.trades.filter(t => t.account === current)).toHaveLength(2);
  expect(isolated.trades.filter(t => t.account === old)).toHaveLength(1);
});

test("multi-account multi-year split retains all sections, original lot dates and private coverage", () => {
  const sections = `<Trades>${trade(old, "20200310", "a")}${trade(old, "20210310", "b")}</Trades><Transfers><Transfer accountId="${old}" date="20210311" direction="OUT" type="INTERNAL" transferAccount="${current}" symbol="SYNTH" quantity="10"/></Transfers><OpenPositions><OpenPosition reportDate="20211231" symbol="SYNTH" position="10" openDateTime="20200310;120000"/></OpenPositions><CashTransactions><CashTransaction dateTime="20200310;120000" amount="100"/></CashTransactions><ChangeInNAV fromDate="20200101" toDate="20211231" startingValue="100" endingValue="200"/><CorporateActions><CorporateAction type="FS" reportDate="20210311" dateTime="20210310;120000" symbol="SYNTH" description="SYNTH SPLIT 2 FOR 1"/></CorporateActions>`;
  const parts = splitFlexHistory(envelope(statement(old, "20200101", "20211231", sections), statement(current, "20210101", "20211231", "<Trades/>")));
  expect(parts).toHaveLength(3);
  const first = parts.find(p => p.account === old && p.year === 2020)!, second = parts.find(p => p.account === old && p.year === 2021)!;
  for (const p of [first, second]) for (const section of ["AccountInformation", "Trades", "Transfers", "OpenPositions", "CashTransactions", "ChangeInNAV", "CorporateActions"]) expect(p.xml).toContain(`<${section}`);
  expect(parseFlexTrades(first.xml).trades.map(t => t.transactionID)).toEqual(["a"]);
  expect(parseFlexTrades(second.xml).trades.map(t => t.transactionID)).toEqual(["b"]);
  expect(second.xml).toContain('openDateTime="20200310;120000"');
  expect(second.dates).toEqual({ opened: "20200101", funded: "20200102", closed: null });
  expect(second.transfers[0]!.counterpartLast3).toBe(current.slice(-3));
  expect(JSON.stringify(second.transfers)).not.toContain(current);
  expect(splitFlexHistory(envelope(statement(current, "20200101", "20201231", '<Trades/><!-- <FlexStatement accountId="fake"/> -->')))).toHaveLength(1);
});

test("recorded transfers preserve original buys through a later sale and publish only account labels", () => {
  const transfer = `<Transfers><Transfer accountId="${current}" date="20240912" direction="IN" type="INTERNAL" account="${old}" accountName="Synthetic previous account" conid="42" assetCategory="STK" currency="USD" symbol="SYNTH" quantity="10"/></Transfers>`;
  const r = parseFlexTrades(latest.replace("<Trades>", transfer + "<Trades>"), [history("old.xml", old, trade(old, "20200310", "buy"))], predecessors);
  const p = buildTradingPack(packInput(r));
  const buy = p.rows.find(r => r.side === "BUY")!, sale = p.rows.find(r => r.side === "SELL")!;
  expect(sale.holding_days).toBe(1655);
  expect(buy.holding_days).toBe(1655);
  expect(buy.open_quantity).toBe(0);
  expect(sale.holding_source).toBe("oldest-first matching across recorded transfer");
  expect(buy.account).toBe("old account");
  for (const id of [old, current]) { expect(csv(p.rows)).not.toContain(id); expect(JSON.stringify(p.summary)).not.toContain(id); }
  const withoutCounterpart = packInput(r); withoutCounterpart.transfers = r.transfers!.map(t => ({ ...t, counterpartAccount: undefined }));
  expect(buildTradingPack(withoutCounterpart).rows.find(r => r.side === "SELL")!.holding_days).toBeNull();
});

test("complete broker closed lots override oldest-first dates, including absent buys", () => {
  const lot = `<Lot accountId="${current}" symbol="SYNTH" conid="42" currency="USD" assetCategory="STK" tradeDate="20240920" openDateTime="20200310;120000" buySell="SELL" quantity="10" openCloseIndicator="C" levelOfDetail="CLOSED_LOT"/>`;
  const r = parseFlexTrades(latest.replace("</Trades>", lot + "</Trades>"));
  const p = buildTradingPack(packInput(r));
  expect(p.rows[0]!.holding_days).toBe(1655);
  expect(p.rows[0]!.holding_source).toBe("IBKR closed lots");
  const incomplete = packInput(r); incomplete.closedLots = r.closedLots.map(l => ({ ...l, quantity: 9 }));
  expect(buildTradingPack(incomplete).rows[0]!.holding_days).toBeNull();
  const twoBuys = packInput(r);
  twoBuys.trades.push(...parseFlexTrades(envelope(statement(current, "20200101", "20201231", `<Trades>${trade(current, "20200110", "early", "BUY")}${trade(current, "20200310", "matched", "BUY")}</Trades>`))).trades);
  const matchedBuy = buildTradingPack(twoBuys).rows.find(r => r.day === "2020-03-10")!;
  expect(matchedBuy.holding_source).toBe("IBKR closed lots");
  expect(matchedBuy.holding_days).toBe(1655);
  expect(buildTradingPack(twoBuys).rows.find(r => r.day === "2020-01-10")!.open_quantity).toBe(10);
});

test("native Change in NAV endpoints fill nearby sizes but never invent daily annual NAV", () => {
  const evidence = parseFlexPackEvidence(envelope(statement(current, "20240919", "20240920", '<ChangeInNAV startingValue="1000" endingValue="2000"/>')));
  const i = packInput(parseFlexTrades(latest)); i.nav = evidence.navRows!;
  const row = buildTradingPack(i).rows[0]!;
  expect(row.size_pct_portfolio).toBe(5);
  expect(row.portfolio_value_source).toContain("Change in NAV ending value");
  const annual = parseFlexPackEvidence(envelope(statement(current, "20240101", "20241231", '<ChangeInNAV startingValue="1000" endingValue="2000"/>')));
  i.nav = annual.navRows!;
  expect(buildTradingPack(i).rows[0]!.size_pct_portfolio).toBeNull();
});

test("forward and reverse splits adjust lot shares and sale prices without restarting the holding clock", () => {
  const rows = `<Trades>${trade(current, "20200110", "buy", "BUY", 10, 100)}${trade(current, "20240920", "sell", "SELL", 20, 60)}</Trades><CorporateActions><CorporateAction accountId="${current}" actionID="split-a" type="FS" dateTime="20220110;120000" reportDate="20220110" conid="42" assetCategory="STK" currency="USD" symbol="SYNTH" description="SYNTH SPLIT 2 FOR 1"/></CorporateActions>`;
  const r = parseFlexTrades(envelope(statement(current, "20200101", "20240930", rows)));
  const p = buildTradingPack(packInput(r)), buy = p.rows.find(r => r.side === "BUY")!;
  expect(buy.buy_return_pct).toBe(20);
  expect(buy.sold_quantity).toBe(10); expect(buy.open_quantity).toBe(0);
  expect(buy.holding_days).toBe(1715);
  const reverse = rows.replace('quantity="20" tradePrice="60"', 'quantity="5" tradePrice="240"').replace('type="FS"', 'type="RS"').replace("SPLIT 2 FOR 1", "SPLIT 1 FOR 2");
  expect(buildTradingPack(packInput(parseFlexTrades(envelope(statement(current, "20200101", "20240930", reverse))))).rows.find(r => r.side === "BUY")!.buy_return_pct).toBe(20);
  const unknown = rows.replace("SYNTH SPLIT 2 FOR 1", "SYNTH SPLIT UNKNOWN");
  expect(buildTradingPack(packInput(parseFlexTrades(envelope(statement(current, "20200101", "20240930", unknown))))).rows.find(r => r.side === "BUY")!.buy_return_pct).toBeNull();
});

test("partial sales around splits and transfers retain original cost and do not duplicate paired transfer rows", () => {
  const open = envelope(statement(old, "20200101", "20221231", `<Trades>${trade(old, "20200310", "buy", "BUY", 10, 100)}${trade(old, "20210310", "early-sell", "SELL", 2, 100)}</Trades><CorporateActions><CorporateAction type="FS" accountId="${old}" dateTime="20220310;120000" reportDate="20220310" conid="42" symbol="SYNTH" assetCategory="STK" currency="USD" description="SYNTH SPLIT 2 FOR 1"/></CorporateActions>`));
  const rows = `<Trades>${trade(current, "20240920", "sale", "SELL", 16, 60)}</Trades><Transfers>${["a", "b"].map(id => `<Transfer transactionID="${id}" accountId="${current}" date="20240912" direction="IN" type="INTERNAL" transferAccount="${old}" conid="42" symbol="SYNTH" assetCategory="STK" currency="USD" quantity="8"/>`).join("")}</Transfers>`;
  const r = parseFlexTrades(envelope(statement(current, "20240901", "20240930", rows)), [{ path: "old.xml", xml: open }], predecessors);
  const i = packInput(r);
  i.transfers = [...r.transfers!, ...r.transfers!.map(t => ({ ...t, account: old, counterpartAccount: current, direction: "OUT" as const }))];
  const buy = buildTradingPack(i).rows.find(r => r.side === "BUY")!;
  expect(buy.sold_quantity).toBe(10);
  expect(buy.open_quantity).toBe(0);
  expect(buy.buy_return_pct).toBe(16);
});

test("the pack excludes ignored NAV history using the same scrubbed filename as the merger", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-pack-ignored-source-")), data = join(root, "data"), historyDir = join(data, "flex/history");
  mkdirSync(historyDir, { recursive: true });
  const fund = (date: string) => trade(current, date, "duplicate").replace('symbol="SYNTH"', 'symbol="FUND" description="Nasdaq 100 Fund"');
  const rolling = envelope(statement(current, "20240901", "20240930", `<Trades>${fund("20240920")}</Trades>`));
  writeFileSync(join(data, "flex/trades-latest.xml"), rolling);
  writeFileSync(join(data, "flex/latest.xml"), rolling);
  // An ignored report's native NAV must not supply a size even when it identifies this account.
  writeFileSync(join(historyDir, `trades-${current}.xml`), envelope(statement(current, "20240801", "20240831", `<Trades>${fund("20240810")}</Trades><EquitySummaryByReportDateInBase reportDate="20240920" total="1000"/>`)));
  try {
    const out = join(root, "pack");
    const child = Bun.spawn([process.execPath, "scripts/trading-record-pack.ts", "--saved-only", "--as-of", "2024-09-30", "--benchmark", "FUND", "--out", out], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: data, OML_DIR: join(root, "legacy"), DESK_ENV_FILE: join(root, "absent.env") }, stdout: "pipe", stderr: "pipe",
    });
    const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err).toBe(""); expect(code).toBe(0);
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.coverage.ignoredFiles[0].path).toBe("history/trades-account.xml");
    expect(summary.missingByField.size_pct_portfolio).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

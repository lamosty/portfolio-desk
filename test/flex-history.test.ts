import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFlexTrades } from "../src/data/flex";
import { periodMirror } from "../src/mirror";

const row = (date: string, id: string, symbol = "SYNTHCO") => `<Trade accountId="SYNTHETIC" transactionID="${id}" symbol="${symbol}" tradeDate="${date}" buySell="SELL" quantity="3" tradePrice="17" fifoPnlRealized="6" fxRateToBase="1" openCloseIndicator="C" levelOfDetail="EXECUTION"/><Lot accountId="SYNTHETIC" transactionID="opening-${id}" symbol="${symbol}" tradeDate="${date}" buySell="SELL" quantity="3" fifoPnlRealized="6" fxRateToBase="1" openCloseIndicator="C" levelOfDetail="CLOSED_LOT"/>`;
const xml = (from: string, to: string, rows = "", generated = "20320101;120000", account = "SYNTHETIC") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="${account}" fromDate="${from}" toDate="${to}" whenGenerated="${generated}"><Trades>${rows}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
const source = (path: string, body: string) => ({ path, xml: body });
const latest = xml("20320301", "20320331", row("20320310", "rolling"));

test("whole-day precedence keeps rolling executions and lots, with no overlap duplicates", () => {
  const r = parseFlexTrades(latest, [source("history/trades-old.xml", xml("20320101", "20320315", row("20320102", "early") + row("20320310", "rolling"))),
    source("history/trades-new.xml", xml("20320201", "20320320", row("20320202", "middle") + row("20320310", "stale")))]);
  expect(r.trades.map(t => t.transactionID)).toEqual(["rolling", "middle", "early"]);
  expect(r.closedLots).toHaveLength(3);
  expect(r.coveredFrom).toBe("2032-01-01"); expect(r.coveredUntil).toBe("2032-03-31");
  expect(r.firstTradeDate).toBe("2032-01-02"); expect(r.coverageGaps).toBeUndefined();
});

test("latest history toDate wins, then whenGenerated, including empty winning dates", () => {
  const r = parseFlexTrades(latest, [
    source("short.xml", xml("20320101", "20320120", row("20320110", "short"), "20320401;120000")),
    source("old.xml", xml("20320101", "20320131", row("20320110", "old") + row("20320111", "removed"), "20320201;120000")),
    source("new.xml", xml("20320101", "20320131", row("20320110", "winner"), "20320202;120000")),
  ]);
  expect(r.trades.map(t => t.transactionID)).toEqual(["rolling", "winner"]);
  expect(r.closedLots).toHaveLength(2);
});

test("missing calendar days are gaps; coveredFrom starts the final unbroken stretch", () => {
  const r = parseFlexTrades(latest, [source("jan.xml", xml("20320101", "20320131", row("20320105", "first"))),
    source("feb-tail.xml", xml("20320220", "20320229"))]);
  expect(r.coverageGaps).toEqual([{ from: "2032-02-01", to: "2032-02-19" }]);
  expect(r.coveredFrom).toBe("2032-02-20"); expect(r.firstTradeDate).toBe("2032-01-05");
  const m = periodMirror({ ...r, period: "all", today: "2032-03-31", history: () => [] });
  expect(m.coverage.coverageGaps).toEqual(r.coverageGaps);
  expect(m.coverage.windowStartsBeforeStatement).toBe(true);
});

test("other accounts, mixed row identities and invalid XML are ignored and listed", () => {
  const r = parseFlexTrades(latest, [source("other.xml", xml("20320101", "20320229", "", undefined, "OTHER-SYNTHETIC")),
    source("mixed.xml", xml("20320101", "20320229", row("20320110", "mixed").replaceAll('accountId="SYNTHETIC"', 'accountId="OTHER-SYNTHETIC"'))),
    source("broken.xml", xml("20320101", "20320229").slice(0, -10))]);
  expect(r.trades).toEqual(parseFlexTrades(latest).trades);
  expect(r.ignoredFiles?.map(f => f.path)).toEqual(["other.xml", "mixed.xml", "broken.xml"]);
  expect(r.coveredFrom).toBe("2032-03-01");
});

test("duplicate merged execution identity falls back to rolling without blanking the record", () => {
  const r = parseFlexTrades(latest, [source("duplicate.xml", xml("20320101", "20320229", row("20320110", "rolling")))]);
  expect(r.trades).toEqual(parseFlexTrades(latest).trades);
  expect(r.closedLots).toEqual(parseFlexTrades(latest).closedLots);
  expect(r.coveredFrom).toBe("2032-03-01"); expect(r.coverageGaps).toBeUndefined();
  expect(r.mergeError).toContain("transactionID");
  expect(r.ignoredFiles).toEqual([{ path: "duplicate.xml", reason: r.mergeError! }]);
});

test("duplicates already present in rolling evidence are flagged without rewriting broker rows", () => {
  const rolling = xml("20320301", "20320331", row("20320310", "repeated") + row("20320310", "repeated"));
  for (const history of [[], [source("old.xml", xml("20320101", "20320229", row("20320110", "old")))]]) {
    const r = parseFlexTrades(rolling, history);
    expect(r.trades).toEqual(parseFlexTrades(rolling).trades);
    expect(r.closedLots).toEqual(parseFlexTrades(rolling).closedLots);
    expect(r.coveredFrom).toBe("2032-03-01");
    expect(r.mergeError).toContain("Rolling statement contains repeated execution transactionID");
  }
});

test("invalid or accountless rolling evidence keeps legacy rows and excludes history", () => {
  for (const rolling of [latest.slice(0, -10), latest.replace('accountId="SYNTHETIC"', "")]) {
    const r = parseFlexTrades(rolling, [source("older.xml", xml("20320101", "20320229", row("20320110", "older")))]);
    expect(r.trades).toEqual(parseFlexTrades(rolling).trades);
    expect(r.ignoredFiles?.map(f => f.path)).toEqual(["trades-latest.xml", "older.xml"]);
  }
});

test("no history preserves the one-file parser output and omits empty gap output", () => {
  expect(parseFlexTrades(latest, [])).toEqual(parseFlexTrades(latest));
  const r = parseFlexTrades(latest, []);
  const m = periodMirror({ ...r, period: "all", today: "2032-03-31", history: () => [] });
  expect(Object.hasOwn(m.coverage, "coverageGaps")).toBe(false);
});

test("file cache, history discovery and fetch script use synthetic data only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-flex-history-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/flex-history-probe.ts", dir], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "legacy"), DESK_ENV_FILE: join(dir, "absent.env") }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(err).toBe(""); expect(await child.exited).toBe(0); expect(JSON.parse(out)).toEqual({ passed: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

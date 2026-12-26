import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-first-cache-"));
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "source");
const put = (file: string, value: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
try {
  put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH" });
  const { withCachedData } = await import("../../src/data/access");
  const { barHistoryStatus, historyBars, withBarHistoryCache } = await import("../../src/data/bars");
  const { companyFor } = await import("../../src/data/sec");
  const stock = join(dir, "desk/market-history/aaa.json"), bench = join(dir, "desk/market-history/bench.json");
  const series = (partial: boolean) => ({ series: { TRADES: [{ date: "2026-09-29", close: 10 }, { date: "2026-09-30", close: 11, partial }] } });
  put(stock, series(false)); put(bench, series(false));
  const reference = barHistoryStatus("AAA");
  let lastStatus: ReturnType<typeof barHistoryStatus>;
  const status = withBarHistoryCache(() => {
    const first = barHistoryStatus("AAA");
    const reused = first === barHistoryStatus("AAA");
    const same = JSON.stringify(first) === JSON.stringify(reference);
    put(stock, series(true));
    const changed = barHistoryStatus("AAA");
    const rows = historyBars("AAA");
    const explicit = barHistoryStatus("AAA", ["2026-09-29"]);
    put(bench, series(true));
    lastStatus = barHistoryStatus("AAA");
    return { reused, same, benchmarkInvalidated: lastStatus !== changed, incomplete: changed.incompleteDates, rows: rows.map(b => b.date), explicitMissing: explicit.missingSessions.includes("2026-09-30") };
  });
  const next = withBarHistoryCache(() => barHistoryStatus("AAA"));
  const outside = barHistoryStatus("AAA");
  const parallel = await Promise.all([withBarHistoryCache(async () => { const a = barHistoryStatus("AAA"); await Promise.resolve(); return a; }), withBarHistoryCache(async () => barHistoryStatus("AAA"))]);
  const companies = join(dir, "desk/cache/sec/company_tickers.json");
  const list = (title: string, at = Date.now()) => ({ at, text: JSON.stringify({ 0: { cik_str: 1, ticker: "AAA", title } }) });
  put(companies, list("First"));
  const names = await withCachedData(() => Promise.all([companyFor("aaa"), companyFor("AAA")]));
  const oldStat = statSync(companies);
  put(companies, list("Later")); utimesSync(companies, oldStat.atime, oldStat.mtime);
  const updated = await withCachedData(() => companyFor("AAA"));
  rmSync(companies);
  let missing = false;
  try { await withCachedData(() => companyFor("AAA")); } catch { missing = true; }
  put(companies, list("Expired", 0));
  const expired = await withCachedData(() => companyFor("AAA"));
  let refreshes = 0;
  globalThis.fetch = Object.assign(async () => { refreshes++; return new Response(JSON.stringify({ 0: { cik_str: 1, ticker: "AAA", title: "Refreshed" } })); }, { preconnect: globalThis.fetch.preconnect });
  const refreshed = await companyFor("AAA");
  writeFileSync(companies, "invalid");
  let invalid = false;
  try { await withCachedData(() => companyFor("AAA")); } catch { invalid = true; }
  console.log(JSON.stringify({ status, nextIsFresh: next !== lastStatus!, outsideIsFresh: outside !== next, parallelIsolated: parallel[0] !== parallel[1], names, updated, missing, expired, refreshed, refreshes, invalid }));
} finally { rmSync(dir, { recursive: true, force: true }); }

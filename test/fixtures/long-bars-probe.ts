import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toMonthly, toWeekly } from "../../src/calc/chart-range";
import type { Bar } from "../../src/data/bars";

const root = mkdtempSync(join(tmpdir(), "desk-long-bars-test-")), data = join(root, "desk"), mode = process.argv[2]!;
process.env.DESK_DATA_DIR = data; process.env.OML_DIR = join(root, "absent"); process.env.DESK_ENV_FILE = join(root, "absent.env");
process.env.MARKETDATA_API_TOKEN = "synthetic-only";
if (mode !== "off") process.env.DESK_CHARTS_LONG_HISTORY_MAX_CREDITS = mode === "cap" ? "1" : "30";
mkdirSync(join(data, "market-history"), { recursive: true });
writeFileSync(join(data, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: mode === "budget" ? 1 : 100, reserveFloor: 0 }, ibkr: { account: "SYNTHETIC" } }));
const all: Bar[] = [];
for (let day = Date.parse("2010-01-04T12:00:00Z"); day <= Date.parse("2025-03-14T12:00:00Z"); day += 864e5) {
  const d = new Date(day); if ([0, 6].includes(d.getUTCDay())) continue;
  all.push({ date: d.toISOString().slice(0, 10), open: 20, high: 21, low: 19, close: 20, volume: 100, complete: true,
    provenance: { source: "synthetic", adjustment: mode === "provenance" ? "unadjusted" : "split-adjusted price; dividends unadjusted", currency: "USD", session: "regular" } });
}
writeFileSync(join(data, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: all.filter(b => b.date >= "2023-01-02") } }));
if (mode.startsWith("bad-")) writeFileSync(join(data, "market-history/bbb.json"), JSON.stringify({ series: { TRADES: all.filter(b => b.date >= "2023-01-02") } }));
const calls: { resolution: string; splits: string | null; dividends: string | null }[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname !== "api.marketdata.app") throw new Error("Unexpected provider.");
  const resolution = url.pathname.includes("/M/") ? "M" : "W";
  calls.push({ resolution, splits: url.searchParams.get("adjustsplits"), dividends: url.searchParams.get("adjustdividends") });
  const candles = resolution === "M" ? toMonthly(all, "2025-04-01") : toWeekly(all, "2025-04-01");
  if (url.pathname.includes("/AAA/") && (mode === "bad-weekly" && resolution === "W" || mode === "bad-monthly" && resolution === "M" || mode === "bad-edge" && resolution === "W")) candles[mode === "bad-edge" ? 0 : Math.floor(candles.length / 2)]!.low = mode === "bad-edge" ? -1 : 0;
  const body = resolution === "M" && mode === "monthly-fail" ? { s: "error", errmsg: "Synthetic refusal" } : resolution === "M" && mode === "monthly-empty" ? { s: "no_data" } : { s: "ok", t: candles.map(c => Date.parse(`${c.date}T12:00:00Z`) / 1000), o: candles.map(c => c.open), h: candles.map(c => c.high), l: candles.map(c => c.low), c: candles.map(c => c.close), v: candles.map(c => c.volume) };
  return new Response(JSON.stringify(body), { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": String(100 - calls.length), "x-api-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 86400) } });
}) as typeof fetch;
try {
  const { collectLongBars, chartHistory, readLongBars, defaultChartUniverse } = await import("../../src/data/long-bars");
  let result, error;
  const emitted: Record<string, unknown>[] = [];
  try { result = await collectLongBars(mode.startsWith("bad-") ? ["AAA", "BBB"] : ["AAA"], false, row => emitted.push(row)); } catch (e) { error = (e as Error).message; }
  if (mode.startsWith("bad-")) console.log(JSON.stringify({ result, error, calls, emitted, saved: readLongBars("AAA") ?? null, followingSaved: !!readLongBars("BBB") }));
  else if (error || result?.off || result?.rows[0]?.status !== "stored") console.log(JSON.stringify({ result, error, calls, emitted }));
  else {
    const saved = readLongBars("AAA"), history = chartHistory("AAA"), skipped = await collectLongBars(["AAA"]);
    const { writeFloorMap, readFloorMap } = await import("../../src/data/floor-map");
    const { readChart } = await import("../../src/data/chart");
    writeFloorMap(["AAA"]);
    const universeWithoutReading = await defaultChartUniverse();
    const { keepAccountReading } = await import("../../src/data/account-readings");
    keepAccountReading({ account: "SYNTHETIC", fetchedAt: new Date(Date.now() - 60000).toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 100, totalCash: 50, fx: {}, fills: [],
      positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: 1, marketPrice: 20, marketValue: 20, avgCost: 19, unrealizedPnl: 1 }] });
    const universeWithReading = await defaultChartUniverse();
    const ledger = readFileSync(join(data, "logs/marketdata.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
    console.log(JSON.stringify({ result, calls, saved, history, skipped, read: readFloorMap({ symbols: ["AAA"] }), chart: await readChart({ symbol: "AAA" }), universeWithoutReading, universeWithReading,
      mode: statSync(join(data, "long-bars/AAA.json")).mode & 0o777, dirMode: statSync(join(data, "long-bars")).mode & 0o777,
      attribution: ledger.filter(r => !r.reserved).map(r => r.attribution) }));
  }
} finally { rmSync(root, { recursive: true, force: true }); }

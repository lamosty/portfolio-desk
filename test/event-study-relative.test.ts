import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const dir = mkdtempSync(join(tmpdir(), "desk-relative-fixture-")), data = join(dir, "desk"), source = join(dir, "source");
const dates: string[] = [];
for (let t = Date.parse("2025-01-02T12:00:00Z"); dates.length < 350; t += 864e5)
  if (![0, 6].includes(new Date(t).getUTCDay())) dates.push(new Date(t).toISOString().slice(0, 10));
const put = (file: string, value: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
function bars(symbol: string, value: (i: number) => number, edit?: (b: any, i: number) => any) {
  put(join(source, "data/market-history", symbol.toLowerCase() + ".json"), { series: { TRADES: dates.flatMap((date, i) => {
    const close = value(i), b = { date, close, open: close, high: close, low: close, volume: 1000 }, r = edit ? edit(b, i) : b; return r ? [r] : [];
  }) } });
}
const drops = new Set([251, 252, 253, 270, 349]);
const spy = (i: number) => i < 300 ? 100 : 110;
const rsp = (i: number) => drops.has(i) ? (i < 300 ? 90 : 99) : (i < 300 ? 100 : 110);
function restore() { bars("SPY", spy); bars("RSP", rsp); bars("IWM", i => i < 251 ? 200 : 200 + i - 251); bars("TLT", i => i < 251 ? 200 : 200 - (i - 251)); }
const client = new Client({ name: "relative-regime-fixture", version: "1" });
beforeAll(async () => {
  put(join(data, "desk.config.json"), { benchmark: "DIFFERENT", universesFile: "universes.json", marketdata: { dailyBudget: 0 } });
  put(join(data, "universes.json"), { universes: {} }); restore();
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "--preload", "./test/fixtures/event-study-network.ts", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: source }, stderr: "pipe" });
  transport.stderr?.on("data", chunk => process.stderr.write(chunk)); await client.connect(transport);
});
afterAll(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
async function study(args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name: "event_study", arguments: { preset: "relative_regime", ...args } });
  if (r.isError) throw new Error((r.content as { text: string }[])[0]!.text);
  expect(existsSync(join(data, "network-attempts.txt"))).toBe(false);
  return JSON.parse((r.content as { text: string }[])[0]!.text);
}
const asset = (r: any, symbol: string) => r.instruments.find((s: any) => s.symbol === symbol);
test("MCP proxy uses fixed ETF/ SPY histories, literal trailing lags, and dated conditional/unconditional cohorts", async () => {
  const r = await study({ detail: true });
  expect(r.benchmark).toBe("SPY"); expect(r.creditsUsed).toBe(0);
  expect(r.sample).toEqual({ eventDays: 5, consecutiveClusters: 3, from: "2025-12-19", to: "2026-05-06" });
  expect(r.unconditionalSample).toEqual({ eventDays: 99, from: "2025-12-19", to: "2026-05-06" });
  expect(r.coverage).toMatchObject({ calendarSessions: 350, eligibleSessions: 99 });
  expect(r.cases[0].evidence).toEqual({ rsp20Pct: -10, spy20Pct: 0, rspVsSpy20Pct: -10, iwm20Pct: 0, iwmVsSpy20Pct: 0, spyHigh252: 100, spyFromHighPct: 0 });
  expect(r.instruments.map((s: any) => s.symbol)).toEqual(["SPY", "RSP", "IWM", "TLT"]);
  expect(asset(r, "SPY").horizons.map((h: any) => [h.sessions, h.fullForwardWindows, h.incompleteForwardWindows])).toEqual([[5, 4, 1], [20, 4, 1], [60, 4, 1]]);
  expect(asset(r, "SPY").horizons[1].raw).toEqual({ count: 4, medianPct: 0, meanPct: 0, hitRatePct: 0, p10Pct: 0, p90Pct: 0 });
  expect(asset(r, "SPY").horizons[2].raw).toEqual({ count: 4, medianPct: 10, meanPct: 10, hitRatePct: 100, p10Pct: 10, p90Pct: 10 });
  expect(asset(r, "RSP").horizons[1].raw).toEqual({ count: 4, medianPct: 11.1111, meanPct: 11.1111, hitRatePct: 100, p10Pct: 11.1111, p90Pct: 11.1111 });
  expect(asset(r, "RSP").horizons[2].relative).toEqual({ count: 4, medianPct: 12.2222, meanPct: 12.2222, hitRatePct: 100, p10Pct: 12.2222, p90Pct: 12.2222 });
});
test("MCP proxy reports overlap and non-overlapping episode entries, with full-window denominators", async () => {
  const r = await study();
  expect(asset(r, "SPY").horizons.map((h: any) => [h.sessions, h.overlappingEvents, h.overlappingPairs, h.fullForwardClusters])).toEqual([[5, 3, 3, 2], [20, 4, 6, 2], [60, 4, 6, 2]]);
  expect(asset(r, "SPY").horizons.map((h: any) => [h.independentClusters.entries, h.independentClusters.fullForwardWindows, h.independentClusters.incompleteForwardWindows, h.independentClusters.overlappingPairs])).toEqual([[3, 2, 1, 0], [2, 1, 1, 0], [2, 1, 1, 0]]);
  expect(asset(r, "SPY").horizons[2].independentClusters.raw).toEqual({ count: 1, medianPct: 10, meanPct: 10, hitRatePct: 100, p10Pct: 10, p90Pct: 10 });
  expect(asset(r, "SPY").unconditional.horizons[1].raw).toEqual({ count: 79, medianPct: 0, meanPct: 2.5316, hitRatePct: 25.3165, p10Pct: 0, p90Pct: 10 });
  expect(asset(r, "SPY").unconditional.horizons[1].independentClusters.fullForwardWindows).toBe(4);
});
test("MCP inclusive lag/high thresholds use unrounded facts and event-date filters preserve episode identity", async () => {
  const inclusive = await study({ rspMaxRelativePct: -10, spyHighWithinPct: 0 }); expect(inclusive.sample.eventDays).toBe(5);
  expect((await study({ rspMaxRelativePct: -10.0001 })).sample.eventDays).toBe(0);
  const page = await study({ from: dates[252], to: dates[253], detail: true, limit: 1 });
  expect(page.sample.eventDays).toBe(2); expect(page.cases[0].clusterStart).toBe("2025-12-19"); expect(page.pagination).toEqual({ offset: 0, limit: 1, total: 2, nextOffset: 1 });
});
test("MCP future highs and ETF closes do not alter earlier selected proxy dates", async () => {
  try {
    bars("SPY", spy, (b, i) => ({ ...b, high: i === 300 ? 1000 : b.high })); bars("IWM", i => i > 280 ? 10000 : 200);
    const r = await study({ to: dates[270], detail: true });
    expect(r.cases.map((c: any) => c.date)).toEqual(["2025-12-19", "2025-12-22", "2025-12-23", "2026-01-15"]);
    expect(r.sample.consecutiveClusters).toBe(2); expect(r.unconditionalSample.eventDays).toBe(20);
  } finally { restore(); }
});
test("MCP missing trailing/forward dates remain absent and cannot compress time or improve the unconditional sample", async () => {
  try {
    bars("RSP", rsp, (b, i) => i === 240 ? null : b);
    const trailing = await study(); expect(trailing.sample.eventDays).toBe(2); expect(trailing.unconditionalSample.eventDays).toBe(89);
    bars("RSP", rsp); bars("IWM", i => i < 251 ? 200 : 200 + i - 251, (b, i) => i === 275 ? null : b);
    const r = await study(); const h = asset(r, "IWM").horizons[1];
    expect(r.unconditionalSample.eventDays).toBe(78); expect(h.fullForwardWindows).toBe(3); expect(h.unavailableCounts).toEqual({ missing_symbol_session: 1, insufficient_forward_sessions: 1 });
    expect(asset(r, "IWM").horizons[2].fullForwardWindows).toBe(0);
    expect(h.independentClusters.fullForwardWindows).toBe(1);
  } finally { restore(); }
});
test("MCP proxy requires all 252 reported highs and rejects breadth-only or arbitrary outcome parameters", async () => {
  try {
    bars("SPY", spy, (b, i) => i === 240 ? { ...b, high: undefined } : b);
    expect((await study()).sample.eventDays).toBe(0);
  } finally { restore(); }
  for (const args of [{ symbols: ["SPY"] }, { breadthMaxPct: 30 }, { spySma50WithinPct: 1 }]) {
    const r = await client.callTool({ name: "event_study", arguments: { preset: "relative_regime", ...args } }); expect(r.isError).toBe(true);
  }
});

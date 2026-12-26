import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { breadthHistory } from "../src/calc/breadth";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(join(tmpdir(), "desk-regime-fixture-")), data = join(dir, "desk"), source = join(dir, "source");
const dates: string[] = [];
for (let t = Date.parse("2025-01-02T12:00:00Z"); dates.length < 350; t += 864e5)
  if (![0, 6].includes(new Date(t).getUTCDay())) dates.push(new Date(t).toISOString().slice(0, 10));
const put = (file: string, value: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
function bars(symbol: string, value: (i: number) => number, edit?: (b: any, i: number) => any) {
  put(join(source, "data/market-history", symbol.toLowerCase() + ".json"), { series: { TRADES: dates.flatMap((date, i) => {
    const close = value(i), b = { date, close, open: close, high: Math.max(close, 100), low: close, volume: 1000 };
    const result = edit ? edit(b, i) : b; return result ? [result] : [];
  }) } });
}
const shocks = new Set([251, 252, 253, 257, 349]);
const spyClose = (i: number) => i === 252 ? 99 : i === 253 ? 101 : i === 257 ? 98 : 100;
function restore() {
  bars("BENCH", () => 100); bars("SPY", spyClose, (b, i) => ({ ...b, high: i === 200 ? 102 : b.high }));
  bars("RSP", (i) => i < 251 ? 100 : 100 + 2 * (i - 251));
  bars("IWM", (i) => i < 251 ? 100 : 100 - .5 * (i - 251));
  bars("TLT", (i) => i < 251 ? 200 : 200 + i - 251);
  bars("UP", (i) => 100 + i);
  for (const symbol of ["DROP1", "DROP2", "DROP3"]) bars(symbol, (i) => shocks.has(i) ? 1 : 100 + i);
}
const client = new Client({ name: "regime-fixture", version: "1" });
beforeAll(async () => {
  put(join(data, "desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 0 } });
  put(join(data, "universes.json"), { universes: { synthetic: ["UP", "DROP1", "DROP2", "DROP3"], duplicate: ["UP"], _theme_etfs: ["SPY"], inverse: ["INVERSE"] } });
  restore();
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "--preload", "./test/fixtures/event-study-network.ts", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: source }, stderr: "pipe" });
  transport.stderr?.on("data", (chunk) => process.stderr.write(chunk)); await client.connect(transport);
});
afterAll(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
async function study(args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: "event_study", arguments: { preset: "breadth_regime", breadthMaxPct: 30, spyHighWithinPct: 3, ...args } });
  if (result.isError) throw new Error((result.content as { text: string }[])[0]!.text);
  expect(existsSync(join(data, "network-attempts.txt"))).toBe(false);
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}
const instrument = (r: any, symbol: string) => r.instruments.find((s: any) => s.symbol === symbol);

test("MCP breadth regime returns separate literal cross-asset cohorts, dates and incomplete denominators", async () => {
  const r = await study({ detail: true });
  expect(r.sample).toMatchObject({ events: 16, eventDays: 4, consecutiveClusters: 2, from: "2025-12-19", to: "2026-05-06" });
  expect(r.instruments.map((s: any) => s.symbol)).toEqual(["IWM", "RSP", "SPY", "TLT"]); expect(r).not.toHaveProperty("horizons");
  expect(instrument(r, "RSP").horizons.map((h: any) => [h.sessions, h.fullForwardWindows, h.incompleteForwardWindows])).toEqual([[5, 3, 1], [20, 3, 1], [60, 3, 1]]);
  expect(instrument(r, "RSP").horizons[1].raw).toEqual({ count: 3, medianPct: 39.2157, meanPct: 39.2257, hitRatePct: 100, p10Pct: 38.6124, p90Pct: 39.8431 });
  expect(instrument(r, "IWM").horizons[1].raw).toEqual({ count: 3, medianPct: -10.0503, meanPct: -10.0504, hitRatePct: 0, p10Pct: -10.0909, p90Pct: -10.0101 });
  expect(instrument(r, "TLT").horizons[2].raw).toEqual({ count: 3, medianPct: 29.8507, meanPct: 29.8512, hitRatePct: 100, p10Pct: 29.7325, p90Pct: 29.9701 });
  expect(r.creditsUsed).toBe(0); expect(r.cases[0].evidence).toMatchObject({ above50d: 1, above50dDenominator: 4, pctAbove50d: 25, spyHigh252: 102, spyFromHighPct: -1.9608, clusterStart: "2025-12-19" });
});
test("MCP regime preserves clustered days and reports exact overlapping windows instead of treating them as independent", async () => {
  const r = await study({ detail: true, symbols: ["SPY"] });
  expect(r.sample).toMatchObject({ eventDays: 4, consecutiveClusters: 2 });
  expect(r.cases.map((c: any) => [c.date, c.evidence.clusterStart])).toEqual([["2025-12-19", "2025-12-19"], ["2025-12-22", "2025-12-19"], ["2025-12-23", "2025-12-19"], ["2026-05-06", "2026-05-06"]]);
  expect(r.instruments[0].horizons.map((h: any) => [h.sessions, h.overlappingEvents, h.overlappingPairs])).toEqual([[5, 3, 3], [20, 3, 3], [60, 3, 3]]);
  expect(r.instruments[0].horizons[1].raw).toEqual({ count: 3, medianPct: 0, meanPct: .0067, hitRatePct: 33.3333, p10Pct: -.7921, p90Pct: .8081 });
});
test("MCP below-SMA50 splits use the event-day average; equality is at-or-above, not below", async () => {
  const r = await study({ symbols: ["RSP"], detail: true });
  const groups = r.instruments[0].bySpySma50;
  expect(groups.map((g: any) => [g.condition, g.eventDays, g.consecutiveClusters, g.horizons[1].fullForwardWindows, g.horizons[1].incompleteForwardWindows])).toEqual([["below", 1, 1, 1, 0], ["at_or_above", 3, 2, 2, 1], ["unavailable", 0, 0, 0, 0]]);
  expect(groups[0].horizons[1].raw).toEqual({ count: 1, medianPct: 39.2157, meanPct: 39.2157, hitRatePct: 100, p10Pct: 39.2157, p90Pct: 39.2157 });
  expect(r.cases.map((c: any) => c.evidence.spyBelowSma50)).toEqual([false, true, false, false]);
});
test("MCP high and absolute-SMA proximity filters include boundaries and require the full trailing window", async () => {
  const r = await study({ spyHighWithinPct: undefined, spySma50WithinPct: 0, symbols: ["SPY"], detail: true });
  expect(r.cases.map((c: any) => c.date)).toEqual(["2025-12-19", "2026-05-06"]);
  const one = await study({ spyHighWithinPct: undefined, spySma50WithinPct: 1, symbols: ["SPY"] }); expect(one.sample.eventDays).toBe(4);
  const high = await study({ spyHighWithinPct: 0, symbols: ["SPY"] }); expect(high.sample.eventDays).toBe(0);
  expect(r.coverage.breadthRegime).toMatchObject({ universeMembers: 4, calendarSessions: 350, breadthEligibleSessions: 301, breadthFrom: "2025-03-12", breadthTo: "2026-05-06" });
  const filtered = await study({ symbols: ["SPY"], from: "2025-12-22", to: "2025-12-22", detail: true });
  expect(filtered.cases[0].evidence.clusterStart).toBe("2025-12-19"); expect(filtered.instruments[0].horizons[1].fullForwardWindows).toBe(1);
});
test("MCP regime does not use future peaks or future breadth prices to select earlier events", async () => {
  try {
    bars("SPY", spyClose, (b, i) => ({ ...b, high: i === 200 ? 102 : i === 300 ? 1000 : b.high }));
    bars("DROP1", (i) => i > 280 ? 10000 : shocks.has(i) ? 1 : 100 + i);
    const r = await study({ symbols: ["SPY"], to: "2025-12-23", detail: true });
    expect(r.cases.map((c: any) => c.date)).toEqual(["2025-12-19", "2025-12-22", "2025-12-23"]);
    expect(r.cases.map((c: any) => c.evidence.spyHigh252)).toEqual([102, 102, 102]);
    expect(r.cases.map((c: any) => c.evidence.pctAbove50d)).toEqual([25, 25, 25]);
  } finally { restore(); }
});
test("MCP breadth regime refuses a reduced basket below the stated coverage minimum", async () => {
  try {
    bars("DROP1", (i) => shocks.has(i) ? 1 : 100 + i, (b, i) => i === 250 ? undefined : b);
    const r = await study({ breadthMaxPct: 33.333, symbols: ["SPY"], to: "2025-12-23" }); expect(r.sample.eventDays).toBe(0);
    const raw = await study({ breadthMaxPct: 34, symbols: ["SPY"], to: "2025-12-23", detail: true });
    expect(raw.cases).toEqual([]);
    expect(raw.coverage.breadthRegime.minimum50dCoverage).toBe(.95);
  } finally { restore(); }
});
test("MCP regime aligned windows do not bridge missing instrument sessions or replace missing daily highs with closes", async () => {
  try {
    bars("RSP", (i) => i < 251 ? 100 : 100 + 2 * (i - 251), (b, i) => i === 260 ? undefined : b);
    const r = await study({ symbols: ["RSP", "TLT"] });
    expect(instrument(r, "RSP").horizons[1]).toMatchObject({ fullForwardWindows: 0, incompleteForwardWindows: 4, unavailableCounts: { missing_symbol_session: 3, insufficient_forward_sessions: 1 } });
    expect(instrument(r, "TLT").horizons[1].fullForwardWindows).toBe(3);
    bars("SPY", spyClose, (b, i) => { if (i === 100) delete b.high; return b; });
    const missing = await study({ symbols: ["SPY"] }); expect(missing.sample.eventDays).toBe(0); expect(missing.coverage.breadthRegime.evaluableSessions).toBe(0);
  } finally { restore(); }
});
test("MCP regime marks missing SPY averages as unavailable rather than classifying them below", async () => {
  try {
    bars("SPY", spyClose, (b, i) => i === 250 ? undefined : b);
    const r = await study({ spyHighWithinPct: undefined, symbols: ["TLT"], to: "2025-12-23" });
    expect(r.sample.eventDays).toBe(3);
    expect(r.instruments[0].bySpySma50.map((g: any) => [g.condition, g.eventDays])).toEqual([["below", 0], ["at_or_above", 0], ["unavailable", 3]]);
    expect(r.instruments[0].horizons[1].fullForwardWindows).toBe(3);
  } finally { restore(); }
});
test("MCP regime exposes actual available history and pagination leaves every aggregate intact", async () => {
  const r = await study({ detail: true, limit: 1 });
  expect(r.limits.benchmarkHistory).toEqual({ sessions: 350, from: "2025-01-02", to: "2026-05-06" });
  expect(r.limits.spyHistory).toEqual({ symbol: "SPY", sessions: 350, from: "2025-01-02", to: "2026-05-06" });
  expect(r.limits.breadthMemberHistory).toEqual({ members: 4, missing: 0, minSessions: 350, maxSessions: 350 });
  expect(r.coverage.breadthRegime).toMatchObject({ evaluableFrom: "2025-12-19", evaluableTo: "2026-05-06", evaluableSessions: 99, above50dDenominator: { min: 4, max: 4, latest: 4 } });
  expect(r.pagination).toEqual({ offset: 0, limit: 1, total: 16, nextOffset: 1 });
  const next = await study({ detail: true, offset: 1, limit: 1 }); expect(next.instruments).toEqual(r.instruments); expect(next.sample).toEqual(r.sample);
  expect(r.limits.survivorshipBiasPossible).toBe(true); expect(r.limits.historicalMembershipAvailable).toBe(false);
});
test("MCP rejects regime percentages outside a percentage range and rejects them on unrelated presets", async () => {
  for (const args of [{ breadthMaxPct: -1 }, { breadthMaxPct: 101 }, { spyHighWithinPct: -1 }, { spySma50WithinPct: 101 }]) await expect(study(args)).rejects.toThrow();
  const result = await client.callTool({ name: "event_study", arguments: { events: [{ symbol: "SPY", date: "2025-12-19" }], breadthMaxPct: 30 } });
  expect(result.isError).toBe(true); expect((result.content as { text: string }[])[0]!.text).toBe("Error: Regime parameters require breadth_regime.");
});

test("exported shared breadth keeps decimal prices equal to SMA50/200 out of above counts", () => {
  const result = breadthHistory(["FLAT_A", "FLAT_B"], new Map([
    ["FLAT_A", dates.map((date) => ({ date, close: .3 }))],
    ["FLAT_B", dates.map((date) => ({ date, close: .7 }))],
  ]), dates, 3);
  expect(result.history.map((r) => [r.above50d, r.above50dDenominator, r.pctAbove50d, r.above200d, r.above200dDenominator, r.pctAbove200d])).toEqual([
    [0, 2, 0, 0, 2, 0], [0, 2, 0, 0, 2, 0], [0, 2, 0, 0, 2, 0],
  ]);
});

test("MCP decimal SPY average ties remain at-or-above and pass zero-distance selection", async () => {
  try {
    bars("SPY", () => .3, (b) => ({ ...b, high: .3, low: .3 }));
    const r = await study({ symbols: ["SPY"], spySma50WithinPct: 0 });
    expect(r.sample.eventDays).toBe(5);
    expect(r.instruments[0].bySpySma50.map((g: any) => [g.condition, g.eventDays])).toEqual([["below", 0], ["at_or_above", 5], ["unavailable", 0]]);
    expect(r.instruments[0].horizons[1].raw).toEqual({ count: 4, medianPct: 0, meanPct: 0, hitRatePct: 0, p10Pct: 0, p90Pct: 0 });
  } finally { restore(); }
});

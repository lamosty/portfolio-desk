import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chartContext } from "../src/calc/chart-context";
import { PATTERNS } from "../src/calc/chart-patterns";
import { chartStudySchema, readChartStudySummary, writeChartStudySummary } from "../src/data/chart-study";
import { floorRecord, writeFloorStudy } from "../src/data/floor-study";
import { floorMap } from "../src/calc/floor-map";
import { toWeekly } from "../src/calc/chart-range";
import type { Bar } from "../src/data/bars";

const CHART_NOTE = "No tested pattern beat random dates by more than about a point over 20 sessions in the desk study; treat these as the levels other traders watch, not forecasts.";
const dir = mkdtempSync(join(tmpdir(), "desk-chart-")), dataDir = join(dir, "desk"), source = join(dir, "source"), summaryFile = join(dataDir, "chart-study/summary.json");
function series(values: number[]): Bar[] {
  return values.map((close, i) => ({ date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), open: close, high: close + .2, low: close - .2, close, volume: 1000, volumeComplete: true, complete: true }));
}
const values: number[] = Array(160).fill(110), points = [110, 90, 105, 91, 108];
for (let p = 1; p < points.length; p++) for (let j = 1; j <= 6; j++) values.push(points[p - 1]! + (points[p]! - points[p - 1]!) * j / 6);
const synthetic = series(values);
const busy = series([...Array(300).fill(100), ...Array.from({ length: 20 }, (_, i) => i % 2 ? 101 : 99)]);
const study = { generatedAt: "2026-10-19T12:00:00.000Z", summaries: PATTERNS.map((pattern, i) => ({ pattern, horizons: [5, 20, 60].map(sessions => ({ sessions,
  nonOverlapping: { cases: 100 + i + sessions, directionAdjusted: { spyExcess: { medianPct: -.5 }, raw: { medianPct: sessions / 10, hitRatePct: 55 } }, random: { medianExcessPct: .25 } } })) })),
  levelReactions: { groups: Array.from({ length: 13 }, (_, i) => ({ family: i < 7 ? "fibonacci" : i < 10 ? "support" : "resistance", label: `${i}%`, kind: i % 2 ? "placebo" : "real", completedTouches: 200 + i, turnRatePct: 41.6 })) }, unusedCasePayload: "not needed" };
function saveBars(symbol: string, bars: Bar[]) { const file = join(dataDir, "market-history", symbol.toLowerCase() + ".json"); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ series: { TRADES: bars } })); }
const client = new Client({ name: "chart-test", version: "1" });
beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 0 } }));
  saveBars("AAA", synthetic); saveBars("BUSY", busy); saveBars("OLD", [...synthetic, ...series(Array(25).fill(108)).map((b, i) => ({ ...b, date: new Date(Date.parse(synthetic.at(-1)!.date) + (i + 1) * 864e5).toISOString().slice(0, 10) }))]);
  writeChartStudySummary(study, summaryFile);
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "--preload", "./test/fixtures/event-study-network.ts", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dataDir, OML_DIR: source }, stderr: "pipe" });
  await client.connect(transport);
});
afterAll(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
async function chart(symbol = "AAA") {
  const result = await client.callTool({ name: "chart", arguments: { symbol } });
  expect(result.isError).toBeFalsy(); expect(existsSync(join(dataDir, "network-attempts.txt"))).toBe(false);
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}
test("MCP registers one-symbol chart and preserves the symbol tool schema", async () => {
  const listed = await client.listTools(), tool = listed.tools.find(t => t.name === "chart")!;
  expect(tool).toBeDefined(); expect(Object.keys(tool.inputSchema.properties!)).toEqual(["symbol", "image"]);
  expect(tool.description).toContain("zero provider calls");
  const floors = listed.tools.find(t => t.name === "floor_map")!; expect(Object.keys(floors.inputSchema.properties!)).toEqual(["symbols"]);
  const empty = await client.callTool({ name: "floor_map", arguments: {} });
  expect(JSON.parse((empty.content as { text: string }[])[0]!.text)).toMatchObject({ rows: [], creditsUsed: 0 });
  const symbol = listed.tools.find(t => t.name === "symbol")!; expect(symbol.inputSchema.properties).toHaveProperty("withOptions"); expect(symbol.inputSchema.properties).toHaveProperty("withVwap");
});
test("MCP chart is compact local context with dated levels and all three descriptive horizons", async () => {
  const r = await chart(" aaa "); expect(r.symbol).toBe("AAA"); expect(r.asOf).toBe(synthetic.at(-1)!.date); expect(r.creditsUsed).toBe(0);
  const bottom = r.signals.find((s: any) => s.pattern === "double_bottom");
  expect(bottom).toMatchObject({ date: synthetic[182]!.date, direction: 1, trigger: 105, invalidation: 90, target: 120 });
  expect(bottom.triggerBasis).toBe("middle pivot neckline"); expect(bottom.invalidationBasis).toBe("outermost of the two turns"); expect(bottom.targetBasis).toBe("neckline plus pattern height in the break direction");
  for (const sessions of [5, 20, 60]) expect(r.baseRates[bottom.pattern][sessions]).toEqual({ cases: 100 + sessions, medianReturnPct: sessions / 10, spyExcessPp: -.5, randomExcessPp: .25, hitRatePct: 55 });
  expect(r.study).toMatchObject({ date: "2026-10-19", sessions: [5, 20, 60], descriptive: true, directionAdjusted: true, survivorshipBias: true });
  expect(r.study.levelReactions.length).toBe(13); expect(r.study.levelReactions.slice(0, 2).map((g: any) => g.kind)).toEqual(["real", "placebo"]);
  expect(r.current.ichimoku).toEqual({ top: 110, bottom: 110, position: "below" });
  expect(r.current.bollinger.observations).toBe(126); expect(r.current.bollinger.widthPercentile126).toBeGreaterThanOrEqual(0); expect(r.current.bollinger.widthPercentile126).toBeLessThanOrEqual(100);
  expect(Number.isFinite(r.current.rsi14)).toBe(true); expect(r.current.fibonacci.confirmedDate <= r.asOf).toBe(true);
  expect(Number.isFinite(r.current.anchoredVwap.low.value)).toBe(true); expect(Number.isFinite(r.current.anchoredVwap.high.value)).toBe(true);
  expect(r.study.scope).toContain("pooled desk-study universe"); expect(r.study.returnBasis).toContain("Directional price moves"); expect(r.study.edgeInferenceEnabled).toBe(false); expect(r.study.caveat).toContain("No edge or reflexivity inference");
  expect(r.study.hitRateBasis).toContain("strictly positive direction-adjusted close-to-close return"); expect(r.study.hitRateBasis).toContain("not target/stop success or current-signal odds"); expect(r.levelSemantics).toContain("not price forecasts");
  expect(r.note).toBe(CHART_NOTE); expect(JSON.stringify(r).length).toBeLessThan(12000);
});
test("saved floor record appears on the floor-map and chart surfaces without provider calls", async () => {
  const stats = { cases: 0, medianReturnPct: null, qqqExcessPp: null, hitRatePct: null, excessHitRatePct: null };
  const h = { ...stats, random: { ...stats, repetitions: 1000 }, excessOverRandomPp: null };
  const group = { events: 0, fourWeekCases: 0, heldRatePct: null, reclaimedRatePct: null, horizons: { "4": h, "13": h, "26": h } };
  const summary = writeFloorStudy({ version: 1, studyDate: "2024-12-31", descriptive: true, survivorshipBias: true, universeSymbols: 1, horizonWeeks: [4, 13, 26], eventSpacingWeeks: 8,
    method: "Fictional point-in-time record", historical: { near: group, broke: group }, live: { near: group, broke: group } }, join(dataDir, "floor-study/summary.json"));
  const map = floorMap(toWeekly(synthetic));
  writeFileSync(join(dataDir, "floor-map.json"), JSON.stringify({ generatedAt: "2024-12-31T12:00:00Z", asOfWeek: "2024-12-27", rows: [{ symbol: "AAA", ...map }] }), { mode: 0o600 });
  try {
    expect((await chart()).floorMap.floorRecord).toBe(floorRecord(summary));
    const result = await client.callTool({ name: "floor_map", arguments: { symbols: ["AAA"] } });
    const saved = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(saved.floorRecord).toBe(floorRecord(summary)); expect(saved.rows).toHaveLength(1); expect(saved.creditsUsed).toBe(0);
    expect(existsSync(join(dataDir, "network-attempts.txt"))).toBe(false);
  } finally { rmSync(join(dataDir, "floor-study"), { recursive: true }); rmSync(join(dataDir, "floor-map.json")); }
});
test("busy 20-session window bounds the actual MCP response with explicit counts and pooled statistics", async () => {
  const all = chartContext(busy).signals; expect(all.length).toBe(32);
  const result = await client.callTool({ name: "chart", arguments: { symbol: "BUSY" } });
  expect(result.isError).toBeFalsy(); expect(JSON.stringify(result).length).toBeLessThanOrEqual(12000);
  const r = JSON.parse((result.content as { text: string }[])[0]!.text);
  expect(r.signalWindow.total).toBe(all.length); expect(r.signalWindow.shown).toBe(r.signals.length);
  expect(r.signalWindow.shown + r.signalWindow.omitted).toBe(all.length); expect(r.signalWindow.omitted).toBeGreaterThan(0);
  expect(r.signals.map((s: any) => [s.pattern, s.date])).toEqual(all.slice(r.signalWindow.omitted).map(s => [s.pattern, s.date]));
  expect(Object.keys(r.baseRates).sort()).toEqual([...new Set<string>(r.signals.map((s: any) => s.pattern))].sort());
  for (const s of r.signals) { expect(s.baseRate).toBeUndefined(); expect(s.triggerBasis).toBeString(); expect(s.invalidationBasis).toBeString(); if (s.target !== null) expect(s.targetBasis).toBeString(); for (const horizon of [5, 20, 60]) expect(r.baseRates[s.pattern][horizon].cases).toBeGreaterThan(0); }
  expect(r.study.date).toBe("2026-10-19"); expect(r.study.levelReactions.length).toBe(13); expect(r.study.hitRateBasis).toContain("not target/stop success"); expect(r.note).toBe(CHART_NOTE);
  expect(existsSync(join(dataDir, "network-attempts.txt"))).toBe(false);
});
test("signals outside the last 20 observed completed sessions are omitted", async () => {
  const r = await chart("OLD"); expect(r.signals.some((s: any) => s.pattern === "double_bottom")).toBe(false);
});
test("missing summary omits every base rate, retains chart levels and gives a note", async () => {
  rmSync(summaryFile);
  try {
    const r = await chart(); expect(r.study).toBeUndefined(); expect(r.studyNote).toContain("summary is missing");
    expect(r.signals.length).toBeGreaterThan(0); expect(r.baseRates).toBeUndefined(); expect(r.signals.every((s: any) => s.baseRate === undefined)).toBe(true);
    expect(r.current.fibonacci.levels).toBeDefined(); expect(r.note).toBe(CHART_NOTE);
  } finally { writeChartStudySummary(study, summaryFile); }
});
test("invalid summary is explicit, never echoed and cannot supply forecast values", async () => {
  writeFileSync(summaryFile, '{"invalid":"untrusted text"}');
  try { const r = await chart(); expect(r.studyNote).toContain("invalid"); expect(JSON.stringify(r)).not.toContain("untrusted text"); expect(r.baseRates).toBeUndefined(); expect(r.signals.every((s: any) => !s.baseRate)).toBe(true); }
  finally { writeChartStudySummary(study, summaryFile); }
});
test("missing symbol history is an ordinary local unavailable result", async () => {
  const r = await chart("NONE"); expect(r.asOf).toBeNull(); expect(r.close).toBeNull(); expect(r.current).toBeNull(); expect(r.signals).toEqual([]); expect(r.unavailable).toContain("No complete local"); expect(r.note).toBe(CHART_NOTE);
});
test("current context excludes incomplete bars and requires genuine warm-up", () => {
  const flat = series(Array(160).fill(100)), state = chartContext(flat);
  expect(state.current!.bollinger).toMatchObject({ widthPct: 0, widthPercentile126: 50, observations: 126 });
  expect(chartContext([...flat, { ...flat.at(-1)!, date: "2025-01-01", close: 500, complete: false }])).toEqual(state);
  const short = chartContext(series([100, 99, 101])); expect(short.current!.rsi14).toBeNull(); expect(short.current!.ichimoku).toHaveProperty("unavailable"); expect(short.current!.bollinger).toHaveProperty("unavailable");
});
test("daily anchored VWAP is unavailable if an anchor-window volume is missing", () => {
  const bars = synthetic.map(b => ({ ...b })); bars[bars.length - 2]!.volume = undefined;
  const r = chartContext(bars); expect(r.current!.anchoredVwap.low).toHaveProperty("unavailable"); expect(r.current!.anchoredVwap.high).toHaveProperty("unavailable");
});
test("summary projection writes only small, complete, descriptive 5/20/60-session fields", () => {
  const file = join(dir, "summary-projection.json"), summary = writeChartStudySummary(study, file), bytes = readFileSync(file, "utf8");
  expect(bytes.length).toBeLessThan(16000); expect(bytes).not.toContain("unusedCasePayload"); expect(chartStudySchema.parse(JSON.parse(bytes))).toEqual(summary);
  expect(readChartStudySummary(file).summary).toEqual(summary); expect(summary.patterns.double_bottom[60].medianReturnPct).toBe(6);
  const incomplete = { ...study, summaries: study.summaries.map(s => ({ ...s, horizons: s.horizons.filter(h => h.sessions !== 60) })) };
  expect(() => writeChartStudySummary(incomplete, file)).toThrow("60-session"); expect(readChartStudySummary(file).summary).toEqual(summary);
});

test("current swing levels and daily VWAP use the actual pivot, not its later confirmation date", () => {
  const r = chartContext(synthetic), fib = r.current!.fibonacci;
  expect(fib).toMatchObject({ direction: "down", from: { date: synthetic[171]!.date, price: 105 }, to: { date: synthetic[177]!.date, price: 91 }, levels: { "50": 98 } });
  expect(r.current!.anchoredVwap.low).toMatchObject({ anchorDate: synthetic[177]!.date, value: 99.5 });
  expect(r.current!.anchoredVwap.low).not.toHaveProperty("unavailable");
});
test("MCP rejects a basket, path traversal and backslashes instead of reading another file", async () => {
  for (const symbol of [["AAA", "OLD"], "../outside", "AAA\\outside"]) {
    const result = await client.callTool({ name: "chart", arguments: { symbol } }); expect(result.isError).toBe(true);
  }
  expect(existsSync(join(dataDir, "network-attempts.txt"))).toBe(false);
});

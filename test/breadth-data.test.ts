import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { breadthHistory } from "../src/calc/breadth";
import { breadthView } from "../src/calc/breadth-view";

async function desk(mode: string, run: (call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<void>, brokerCalls = 0) {
  const dir = mkdtempSync(join(tmpdir(), "desk-breadth-counters-")), counter = join(dir, "calls.json");
  const client = new Client({ name: "breadth-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/breadth-probe.ts", mode, counter], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error("Synthetic MCP call failed");
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    });
    expect(JSON.parse(readFileSync(counter, "utf8"))).toEqual({ brokerCalls, networkCalls: 0 });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}
const top = [{ symbol: "DDD", changePct: 40, close: 140 }, { symbol: "GGG", changePct: 20, close: 120 }, { symbol: "AAA", changePct: 10, close: 110 }];
const bottom = [{ symbol: "BBB", changePct: -50, close: 50 }, { symbol: "EEE", changePct: -10, close: 90 }, { symbol: "HHH", changePct: -1, close: 99 }];

test("sectors MCP returns compact dated daily median and raw direction counts with no broker or network", async () => {
  for (const mode of ["normal", "duplicate"]) await desk(mode, async (call) => {
    const result = await call("sectors", { theme: "Synthetic basket" });
    expect(result.heldWeightsSource).toBe("unavailable"); expect(result.heldWeightsAsOf).toBeNull();
    const row = Object.fromEntries(result.columns.map((key: string, i: number) => [key, result.themes[0][i]]));
    const daily = Object.fromEntries(result.dailyMoveColumns.map((key: string, i: number) => [key, row.dailyMove[i]]));
    expect(daily).toMatchObject({ equalWeightChangePct: 1.286, medianChangePct: 0, members: 7, excludedCount: 1, upMembers: 3, downMembers: 3, unchangedMembers: 1 });
    expect(result.windows[daily.window]).toEqual(["2026-09-29", "2026-09-30", 1, "current members restated"]);
  });
});

test("sectors detail MCP returns every dated member; a missing preceding session is excluded rather than bridged", async () => {
  await desk("normal", async (call) => {
    expect((await call("sectors", { theme: "Synthetic basket", detail: true })).themes[0].dailyMove.memberMoves).toEqual([...top, { symbol: "CCC", changePct: 0, close: 100 }, ...bottom.toReversed()]);
  });
  await desk("gaps", async (call) => {
    const d = (await call("sectors", { theme: "Synthetic basket", detail: true })).themes[0].dailyMove;
    expect(d).toMatchObject({ members: 6, excludedCount: 2, upMembers: 2, downMembers: 3, unchangedMembers: 1, medianChangePct: -.5 });
    expect(d.memberMoves.map((r: any) => r.symbol)).toEqual(["DDD", "GGG", "CCC", "HHH", "EEE", "BBB"]);
  });
});

test("market MCP reports raw themed-universe breadth with independent literal denominators; ties and future closes are not new records", async () => {
  await desk("normal", async (call) => {
    const b = (await call("market", {})).breadth;
    expect(b.universe).toBe("desk themed universe, not an exchange-wide board"); expect(b.universeMembers).toBe(8);
    expect(b.latest).toMatchObject({ asOf: "2026-09-30", from: "2026-09-29", advancing: 3, declining: 3, unchanged: 1, changeDenominator: 7, above50d: 2, above50dDenominator: 5, pctAbove50d: null, above200d: 2, above200dDenominator: 5, pctAbove200d: 40, newHighs252d: 2, newLows252d: 2, highLowDenominator: 5 });
    expect(b.history.at(-2)).toMatchObject({ asOf: "2026-09-29", from: "2026-09-28", advancing: 0, declining: 0, unchanged: 7, changeDenominator: 7, above50d: 0, above50dDenominator: 6, pctAbove50d: null, above200d: 0, above200dDenominator: 6, pctAbove200d: 0, newHighs252d: 0, newLows252d: 0, highLowDenominator: 6 });
  });
});

test("market MCP calculates twenty sessions by default and returns full history when detail is requested", async () => {
  await desk("normal", async (call) => {
    const compact = (await call("market", {})).breadth;
    expect(compact.requestedSessions).toBe(20); expect(compact.returnedSessions).toBe(20);
    expect(compact.history).toHaveLength(5); expect(compact).not.toHaveProperty("comparisons");
    const b = (await call("market", { detail: true })).breadth;
    expect(b.requestedSessions).toBe(20); expect(b.returnedSessions).toBe(20);
    expect(b.history.map((r: any) => r.asOf)).toEqual(["2026-09-03", "2026-09-04", "2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11", "2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-28", "2026-09-29", "2026-09-30"]);
    expect(b.history.map((r: any) => r.pctAbove50d)).toEqual(Array(20).fill(null));
    const longer = (await call("market", { breadthSessions: 120 })).breadth;
    expect(longer.requestedSessions).toBe(120); expect(longer.returnedSessions).toBe(120); expect(longer.latest).toEqual(b.latest);
    for (const breadthSessions of [0, 121, 1.5]) await expect(call("market", { breadthSessions })).rejects.toThrow();
  });
});

test("market MCP caps returned breadth evidence without changing any current facts or calculated coverage", async () => {
  await desk("normal", async call => {
    for (const breadthSessions of [1, 20, 60, 120]) {
      const compact = (await call("market", { breadthSessions })).breadth;
      const full = (await call("market", { breadthSessions, detail: true })).breadth;
      const returned = Math.min(5, breadthSessions);
      expect(compact.returnedSessions).toBe(breadthSessions);
      expect(full.history).toHaveLength(breadthSessions); expect(full.comparisons).toHaveLength(breadthSessions);
      expect(compact.history).toEqual(full.history.slice(-returned)); expect(compact).not.toHaveProperty("comparisons");
      expect(compact.projection).toEqual({ detail: false, requestedSessions: breadthSessions, calculatedSessions: breadthSessions,
        returnedSessionsBasis: "calculated_history", returnedHistoryRows: returned, omittedHistoryRows: breadthSessions - returned,
        calculatedFrom: full.history[0].asOf, calculatedThrough: "2026-09-30", returnedComparisonRows: 0, omittedComparisonRows: breadthSessions });
      expect(full.projection).toEqual({ ...compact.projection, detail: true, returnedHistoryRows: breadthSessions,
        omittedHistoryRows: 0, returnedComparisonRows: breadthSessions, omittedComparisonRows: 0 });
      const { history: compactHistory, projection: compactProjection, ...compactCurrent } = compact;
      const { history: fullHistory, comparisons: fullComparisons, projection: fullProjection, ...fullCurrent } = full;
      expect(compactCurrent).toEqual(fullCurrent);
      if (breadthSessions === 60) {
        const compactBytes = JSON.stringify(compact).length, fullBytes = JSON.stringify(full).length;
        expect(compactBytes).toBeLessThanOrEqual(6000);
        expect(compactBytes).toBeLessThan(fullBytes * .25);
      }
    }
  });
});

test("breadth projection preserves the original local full history and comparison arrays", () => {
  const dates = Array.from({ length: 110 }, (_, i) => new Date(Date.UTC(2031, 0, i + 1)).toISOString().slice(0, 10));
  const history = dates.map(date => ({ date, close: 50, complete: true }));
  const raw = breadthHistory(["SYNTHETIC"], new Map([["SYNTHETIC", history]]), dates, 60);
  const before = JSON.stringify(raw);
  Object.freeze(raw.history); Object.freeze(raw.comparisons); Object.freeze(raw);
  const compact = breadthView(raw), full = breadthView(raw, true);
  expect(JSON.stringify(raw)).toBe(before);
  expect(raw.history).toHaveLength(60); expect(raw.comparisons).toHaveLength(60);
  expect(full.history).toBe(raw.history); expect(full.comparisons).toBe(raw.comparisons);
  expect(compact.latest).toBe(raw.latest); expect(compact.comparison).toBe(raw.comparison);
  expect(compact.history.map(row => row.asOf)).toEqual(dates.slice(-5));
  expect(compact.latest?.pctAbove50d).toBe(0); expect(compact.latest?.pctAbove200d).toBeNull();
});

test("market MCP limits short histories to available sessions and leaves unknown SMA and annual breadth null", async () => {
  await desk("short", async (call) => {
    const b = (await call("market", {})).breadth;
    expect(b.returnedSessions).toBe(2);
    expect(b.latest).toMatchObject({ changeDenominator: 7, above50d: 0, above50dDenominator: 0, pctAbove50d: null, above200d: 0, above200dDenominator: 0, pctAbove200d: null, newHighs252d: 0, newLows252d: 0, highLowDenominator: 0 });
    expect(b.history[0]).toMatchObject({ from: null, changeDenominator: 0 });
    expect(b.projection).toEqual({ detail: false, requestedSessions: 20, calculatedSessions: 2,
      returnedSessionsBasis: "calculated_history", returnedHistoryRows: 2, omittedHistoryRows: 0,
      calculatedFrom: "2026-09-29", calculatedThrough: "2026-09-30", returnedComparisonRows: 0, omittedComparisonRows: 2 });
    const full = (await call("market", { detail: true })).breadth;
    expect(full.history).toEqual(b.history); expect(full.comparisons).toHaveLength(2);
  });
});

test("market MCP with no benchmark calendar supplies no invented breadth observations", async () => {
  await desk("empty", async (call) => {
    const b = (await call("market", {})).breadth;
    expect(b).toMatchObject({ universeMembers: 8, latest: null, history: [], returnedSessions: 0 });
    expect(b.projection).toEqual({ detail: false, requestedSessions: 20, calculatedSessions: 0,
      returnedSessionsBasis: "calculated_history", returnedHistoryRows: 0, omittedHistoryRows: 0,
      calculatedFrom: null, calculatedThrough: null, returnedComparisonRows: 0, omittedComparisonRows: 0 });
    const full = (await call("market", { detail: true })).breadth;
    expect(full.history).toEqual([]); expect(full.comparisons).toEqual([]);
  });
});


test("market MCP compares fifty-day breadth on the same stocks and exposes the lost member", async () => {
  await desk("normal", async call => {
    const b = (await call("market", {})).breadth;
    expect(b.comparison).toEqual({ from: "2026-09-29", asOf: "2026-09-30",
      above50d: { previousCovered: 6, currentCovered: 5, sharedCovered: 5, lostCoverage: 1, gainedCoverage: 0, previousAbove: 0, currentAbove: 2, previousPct: null, currentPct: null, changePercentagePoints: null },
      above200d: { previousCovered: 6, currentCovered: 5, sharedCovered: 5, lostCoverage: 1, gainedCoverage: 0, previousAbove: 0, currentAbove: 2, previousPct: 0, currentPct: 40, changePercentagePoints: 40 } });
  });
});


test("a disappearing weak member cannot masquerade as improving market participation", async () => {
  await desk("coverage-only", async call => {
    const b = (await call("market", {})).breadth;
    expect(b.history.at(-2).pctAbove50d).toBeNull();
    expect(b.latest.pctAbove50d).toBeNull();
    expect(b.comparison.above50d).toEqual({ previousCovered: 6, currentCovered: 5, sharedCovered: 5, lostCoverage: 1, gainedCoverage: 0, previousAbove: 1, currentAbove: 1, previousPct: null, currentPct: null, changePercentagePoints: null });
  });
});

test("market and scan MCP expose missing histories and date each scanned closing price", async () => {
  await desk("normal", async call => {
    const market = await call("market", {});
    expect(market.rows[0]).toMatchObject({ symbol: "SPY", missing: true, dailyHistory: { asOf: null, completeBars: 0, expectedThrough: "2026-09-30", closingPrice: null } });
    expect(market.breadth.coverage).toEqual({ universeMembers: 8, covered50d: 5, covered200d: 5, from: "2026-09-29", asOf: "2026-09-30" });
    const compact = await call("scan", { preset: "momentum" });
    expect(compact.rows.find((r: any) => r.symbol === "AAA")).toMatchObject({ asOf: "2026-09-30", close: 110 });
    expect(compact.rows[0]).not.toHaveProperty("dailyHistory");
    const scan = await call("scan", { preset: "momentum", detail: true });
    const aaa = scan.rows.find((r: any) => r.symbol === "AAA");
    expect(aaa).toMatchObject({ asOf: "2026-09-30", close: 110, dailyHistory: { closingPrice: { date: "2026-09-30", price: 110, source: "local-history-unknown", adjustmentBasis: "unknown", session: "unknown" } } });
    expect(scan.coverage).toMatchObject({ universeMembers: 8 });
  }, 2);
});

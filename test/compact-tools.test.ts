import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { accountOutput, quotesOutput, scanOutput, sectorsOutput, notesOutput, SECTOR_COLUMNS } from "../src/mcp-output";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "node:path";

test("account projection retains dated risk evidence and owner intent, counts legacy lines and all trades", () => {
  const h = { symbol: "SYN", currency: "USD", weightPct: 2, quantity: 10, last: 30, unrealizedPct: 5,
    chg1d: 1, chg20d: 3, trend: "up", themes: ["Synthetic"], barsAsOf: "2026-10-30", nextLotCrosses1y: "2026-12-01",
    markAsOf: "2026-11-02", markBasis: "saved_account_mark", heldOver1yPct: 0,
    dailyHistory: { asOf: "2026-10-30", coverage: "1 missing benchmark session; 0 partial daily observations excluded." },
    ownerIntent: { since: "2026-01-01", action: "hold", horizonDays: 365, deskView: "wait", thesis: "Reason. ".repeat(60) } };
  const full: any = { source: "ibkr_last_live", asOf: "2026-11-02", note: "Missing later trades.",
    statement: { asOf: "2026-10-30", ageDays: 3, refresh: { status: "failed", results: ["retained evidence"] }, note: "Refresh failed.", tradeRecordNote: "Trade coverage has a gap." },
    cashPct: 5, investedPct: 95, holdings: [h, { ...h, symbol: "ZERO", weightPct: 0, last: 0 },
      { ...h, symbol: "SHORT", weightPct: -1 }, { ...h, symbol: "UNPRICED", weightPct: null, last: 0 },
      { ...h, symbol: "OPT", option: { underlying: "SYN", right: "put", expiry: "2026-12-01", strike: 30 } }],
    playMoney: { unlabelled: ["must stay"] }, restingOrders: { status: "unavailable" }, budgets: { max: 5 },
    recentTradesEod: { asOf: "2026-11-02", trades: Array.from({ length: 30 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, "0")}`, symbol: "SYN" })) } };
  const before = JSON.stringify(full), out: any = accountOutput(full, false, 42);
  expect(out).toMatchObject({ source: full.source, note: full.note, legacyHoldingsOmitted: 1, playMoney: full.playMoney,
    restingOrders: full.restingOrders, budgets: full.budgets, statement: { ageDays: 3, refresh: { status: "failed" } },
    recentTradesEod: { count: 42, omitted: 32 } });
  expect(out.statementWarning).toContain("Trade coverage has a gap");
  expect(out.holdings).toHaveLength(4);
  expect(out.holdings[0]).toMatchObject({ barsAsOf: h.barsAsOf, markAsOf: h.markAsOf, nextLotCrosses1y: h.nextLotCrosses1y, coverage: h.dailyHistory.coverage });
  expect(out.holdings[0]!.ownerIntent!.thesis.length).toBe(160);
  expect(out.holdings[0]).not.toHaveProperty("dailyHistory");
  expect(out.recentTradesEod!.trades).toHaveLength(10);
  expect(out.recentTradesEod!.trades[0]!.date).toBe("2026-10-30");
  expect(accountOutput(full, true)).toBe(full);
  expect(JSON.stringify(full)).toBe(before);
});

test("quotes retain errors and perpetuals without mistaking a receipt for a trade", () => {
  const full: any = { quotes: [{ symbol: "SYN", source: "ibkr", last: 30, bid: 29, ask: 31, changePct: 2,
    fallbackReason: "Broker disconnected; retained provider fallback.", updated: "2026-11-03T15:00:00Z", timing: { lastTrade: { at: null, session: "unknown" } }, perpetual: { price: 32, basis: "proxy" } },
    { symbol: "BAD", error: "No coverage", perpetual: { price: 5 } }],
    budget: { usedLast24h: 5, budget: 10, inFlight: 0, providerRemaining: null, reserveFloor: 2 } };
  const out: any = quotesOutput(full);
  expect(out.quotes[0]).toMatchObject({ lastTradeAt: null, session: "unknown", fallbackReason: full.quotes[0].fallbackReason, perpetual: full.quotes[0].perpetual });
  expect(out.quotes[0]).not.toHaveProperty("updated");
  expect(out.quotes[1]).toEqual(full.quotes[1]);
  expect(out.budget.warning).toContain("unavailable");
  expect((quotesOutput({ ...full, budget: { ...full.budget, usedLast24h: 10 } }).budget as { warning?: string }).warning).toContain("budget reached");
  expect(quotesOutput(full, true)).toBe(full);
});

test("scan retains caller's limit, coverage totals, missing identities and omitted counts", () => {
  const full: any = { matches: 20, rows: Array.from({ length: 4 }, (_, i) => ({ symbol: `SYN${i}`, asOf: "2026-11-02", dailyHistory: { coverage: "Missing history." } })),
    watchlist: { name: "Favorites", entries: [{ status: "ready" }, { status: "missing_history" }, { status: "unresolved" }] }, coverage: { scanned: 18, stale: 2 } };
  const out = scanOutput(full);
  expect(out).toMatchObject({ returned: 4, omitted: 16, coverage: full.coverage, watchlist: { total: 3, omitted: 3, coverageCounts: { ready: 1, missing_history: 1, unresolved: 1 } } });
  expect(JSON.stringify(out.watchlist)).not.toContain('"entries"');
  expect(out.rows[0]).toMatchObject({ coverage: "Missing history.", asOf: "2026-11-02" });
  expect(scanOutput(full, true)).toBe(full);
});

test("sectors keep dated denominators, rank order and benchmark-relative returns in shared columns", () => {
  const change = { from: "2026-10-26", asOf: "2026-11-02", sessions: 5, membershipBasis: "current basket restated",
    above50d: { denominator: 4, pctBefore: 25, pctNow: 50, changePp: 25 }, above200d: { denominator: 3 }, medianReturnPct: 2,
    returnDenominator: 4, newlyMakingHighsCount: 1, highsDenominator: 3 };
  const full: any = { themes: [{ theme: "Synthetic", median20d: 5, rank: 1, changes1w: change, changes4w: change,
    relativeReturns: { d20: { returnPct: 5, vsSpyPp: 3, vsQqqPp: 1, eligibleMembers: 4, totalMembers: 5 }, d60: {} },
    dailyMove: { from: "2026-10-30", asOf: "2026-11-02", members: 4, excludedCount: 1 } }],
    presentation: { matchingThemes: 10, returnedThemes: 1, nextOffset: 1 }, relativePerformance: { stocks: [{ symbol: "SYN" }] } };
  const out: any = sectorsOutput(full);
  const row = Object.fromEntries(SECTOR_COLUMNS.map((key, i) => [key, out.themes[0]![i]]));
  expect(row).toMatchObject({ theme: "Synthetic", rank: 1, relativeReturns20d: [5, 3, 1, 4, 5] });
  const c = Object.fromEntries(out.changeColumns.map((key: string, i: number) => [key, (row.changes1w as unknown[])[i]]));
  expect(c).toMatchObject({ window: 0, above50d: [4, 25, 50, 25], newlyMakingHighsCount: 1 });
  expect(out.windows[0]).toEqual([change.from, change.asOf, 5, change.membershipBasis]);
  expect(out.presentation).toMatchObject({ omitted: 9, nextOffset: 1 });
  expect(out.relativePerformance).toBe(full.relativePerformance);
  expect(sectorsOutput(full, true)).toBe(full);
});

test("note excerpts cannot hide truncation and exact old file links retrieve complete revised evidence", () => {
  const full: any = { notes: [{ file: "new.md", previousFiles: ["old.md"], title: "Synthetic", body: "Evidence. ".repeat(500), sources: ["https://example.org"], xItems: Array(100).fill("large") }] };
  const out: any = notesOutput(full);
  expect(out.notes[0]).toMatchObject({ file: "new.md", excerptClipped: true, bodyChars: full.notes[0].body.length });
  expect(out.notes[0].body.length).toBe(700);
  expect(out.notes[0]).not.toHaveProperty("xItems");
  expect(notesOutput(full, { query: "Synthetic" })).not.toBe(full);
  expect(notesOutput(full, { query: "notes/OLD.md" })).toBe(full);
  expect(notesOutput(full, { detail: true })).toBe(full);
  const archive: any = { source: "archive", results: [] };
  expect(notesOutput(archive)).toBe(archive);
});

test("real MCP schemas accept detail and exact-file retrieval restores original notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-compact-mcp-"));
  const client = new Client({ name: "compact-test", version: "1" });
  try {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes", "synthetic.md"), `---\ntitle: Synthetic\ncreatedAt: 2026-11-03T00:00:00Z\nsource: background\nsymbols: []\nsources: []\n---\n${"Evidence. ".repeat(500)}`);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root, OML_DIR: join(root, "absent"), IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    const tools = (await client.listTools()).tools;
    for (const name of ["account", "quotes", "scan", "sectors", "read_notes"]) expect(tools.find(t => t.name === name)!.inputSchema.properties).toHaveProperty("detail");
    const call = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: "read_notes", arguments: args });
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    const compact = await call({}), full = await call({ detail: true }), linked = await call({ query: "synthetic.md" });
    expect(compact.notes[0].body.length).toBe(700);
    expect(full.notes[0].body.length).toBeGreaterThan(4000);
    expect(linked).toEqual(full);
  } finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
}, 20000);

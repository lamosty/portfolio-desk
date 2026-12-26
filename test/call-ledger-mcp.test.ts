import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function fixture(run: (c: Client, root: string) => Promise<void>, mode = "enabled") {
  const root = mkdtempSync(join(tmpdir(), "desk-call-ledger-")), c = new Client({ name: "Synthetic call ledger", version: "1" });
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ benchmark: "SPY", ibkr: { timeoutMs: 20 }, ...(mode === "off" ? {} : { wildBets: { monthlyUsd: 900, ownerUsd: 250, deskUsd: 650, maxTicketUsd: 170 } }) }));
  mkdirSync(join(root, "market-history"));
  history(root, "SYN", [["2026-09-01", 100]]); history(root, "SPY", [["2026-09-01", 100]]);
  try {
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/call-ledger-server.ts", mode], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: join(root, "home"), DESK_DATA_DIR: root, OML_DIR: join(root, "sources"), DESK_HTTP_PACE_MS: "0", DESK_HTTP_STATE_DIR: join(root, "http") }, stderr: "pipe" }));
    await run(c, root);
  } finally { await c.close(); rmSync(root, { recursive: true, force: true }); }
}

function history(root: string, symbol: string, rows: [string, number][]) {
  writeFileSync(join(root, "market-history", symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: rows.map(([date, close]) => ({ date, close, high: close, low: close, complete: true, provenance: { source: "synthetic", adjustment: "splits", session: "regular", currency: "USD" } })) } }));
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await c.callTool({ name, arguments: args });
  const body = (r.content as { text: string }[])[0]!.text;
  if (r.isError) throw new Error(body);
  return JSON.parse(body);
}
async function rejected(c: Client, args: Record<string, unknown>, message?: string) {
  const r = await c.callTool({ name: "log_idea", arguments: { ...terms, ...args } });
  expect(r.isError).toBe(true);
  if (message) expect((r.content as { text: string }[])[0]!.text).toContain(message);
}
const terms = { symbol: "SYN", action: "buy", thesis: "Synthetic independent call.", model: "Synthetic logger", price: 100 };
const ticket = { ...terms, action: "long_call", bucket: "wild", expiry: "2026-09-18", contracts: 1, priceQuality: "mid-only", legs: [{ action: "buy", right: "call", strike: 110, price: 1, priceSource: "quote", priceBasis: "mid", priceQuality: "mid-only", quotedAt: "2026-09-01T12:00:00Z" }] };
test("MCP wild tickets use USD premiums, warn over both caps, split picker budgets and avoid amendment double-counts", async () => fixture(async (c, root) => {
  const first = await call(c, "log_idea", { ...ticket, origin: "owner" });
  expect(first.wild).toMatchObject({ picker: "owner", maxLossUsd: 100, premiumUsd: 100, owner: { budgetUsd: 250, spentUsd: 100, leftUsd: 150 } });
  expect(first.warning).toBeUndefined();
  expect(first.check.state).toBe("not_required");
  const second = await call(c, "log_idea", { ...ticket, origin: "owner", contracts: 2, expiry: "2026-09-17" });
  expect(second.wild.maxLossUsd).toBe(200);
  expect(second.warning).toContain("per-ticket cap"); expect(second.warning).toContain("month's budget");
  const desk = await call(c, "log_idea", { ...ticket, origin: "x:@synthetic" });
  expect(desk.wild).toMatchObject({ picker: "desk", desk: { spentUsd: 100, leftUsd: 550 } });
  await call(c, "log_idea", { ...terms, amends: first.logged, action: "long_call", thesis: "Synthetic evidence amendment." });
  for (const args of [{ ...ticket, action: "buy", legs: undefined, expiry: undefined }, { ...ticket, action: "short_put", legs: [{ ...ticket.legs[0], action: "sell", right: "put" }] }, { ...ticket, action: "call_debit_spread", legs: [...ticket.legs, { ...ticket.legs[0], action: "sell", strike: 120 }] }])
    await rejected(c, args, "requires one bought long call or long put");
  history(root, "SYN", [["2026-09-01", 100], ["2026-09-17", 115], ["2026-09-18", 115]]); history(root, "SPY", [["2026-09-01", 100], ["2026-09-17", 100], ["2026-09-18", 100]]);
  mkdirSync(join(root, "flex"));
  writeFileSync(join(root, "flex/trades-latest.xml"), '<FlexStatement accountId="SYNTHETIC" fromDate="20260901" toDate="20260901"><Trade symbol="SYN260918C00110000" assetCategory="OPT" currency="USD" tradeDate="20260901" buySell="BUY" quantity="1" tradePrice="1" multiplier="100"/><Trade symbol="SYN260917C00110000" assetCategory="OPT" currency="USD" tradeDate="20260901" buySell="BUY" quantity="2" tradePrice="1" multiplier="100"/></FlexStatement>');
  const board = await call(c, "scoreboard");
  expect(board.wild.owner).toMatchObject({ tickets: 2, graded: 2, hitRatePct: 100, totalPremiumUsd: 300, totalPayoffUsd: 1500, bestMultiple: 5, month: { spentUsd: 300, leftUsd: -50 } });
  expect(board.wild.desk).toMatchObject({ tickets: 1, graded: 1, totalPremiumUsd: 100, totalPayoffUsd: 500, month: { spentUsd: 100, leftUsd: 550 } });
  expect(board.summary.byBucket.wild.options.settled).toBe(3);
  const filtered = await call(c, "scoreboard", { origin: "owner", limit: 1 });
  expect(filtered.recent).toHaveLength(1);
  expect(filtered.wild).toEqual(board.wild);
  writeFileSync(join(root, "clock.txt"), "2026-09-30T22:30:00Z");
  const nextMonth = await call(c, "scoreboard");
  expect(nextMonth.wild).toMatchObject({ month: "2026-10", owner: { tickets: 2, month: { spentUsd: 0, leftUsd: 250 } }, desk: { tickets: 1, month: { spentUsd: 0, leftUsd: 650 } } });
}));

test("wild pending references and weekly evidence amendments spend nothing until fresh activation", async () => fixture(async c => {
  const root = await call(c, "log_idea", { ...ticket, entryMax: 95 });
  expect(root.wild.desk.spentUsd).toBe(0);
  const evidence = await call(c, "log_idea", { ...terms, action: "long_call", amends: root.logged });
  expect(evidence.wild.desk.spentUsd).toBe(0);
  const priced = await call(c, "log_idea", { ...ticket, price: 94, amends: evidence.logged, legs: [{ ...ticket.legs[0], price: 2 }] });
  expect(priced.wild.desk.spentUsd).toBe(200);
  const board = await call(c, "scoreboard");
  expect(board.wild.desk).toMatchObject({ tickets: 1, graded: 0, month: { spentUsd: 200, leftUsd: 450 } });
}));

test("wild is off by public default and does not need an account reading", async () => {
  await fixture(async c => { await rejected(c, ticket, "Wild bets are off"); }, "off");
  await fixture(async c => {
    const result = await call(c, "log_idea", ticket);
    expect(result.wild.maxLossUsd).toBe(100); expect(result.warning).toBeUndefined();
    const board = await call(c, "scoreboard");
    expect(board.wild.desk).toMatchObject({ tickets: 1, graded: 0, hitRatePct: null, month: { spentUsd: 100, leftUsd: 550 } });
  }, "unsized");
});

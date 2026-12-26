import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function probe(mode: string): Promise<any> {
  const proc = Bun.spawn(["bun", "test/fixtures/income-probe.ts", mode], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out.trim());
}

test("income preview excludes under-100 holdings and pledged shares, combines stock lots and spends no credits", async () => {
  const r = await probe("preview");
  expect(r.requests).toEqual([]);
  expect(r.result.costEstimate).toMatchObject({ candidates: ["AAA", "DDD"], expiryRange: { from: "2026-10-14", to: "2026-11-25" }, mode: "cached", maxNewRequests: 4, maxNewCredits: 4, planAllowanceRequestsPerDay: 10000 });
  expect(r.result.excluded).toEqual([
    { symbol: "CCC", reason: "Fewer than 100 unpledged USD-listed shares in the covered account." },
    { symbol: "BBB", reason: "Fewer than 100 unpledged USD-listed shares in the covered account." },
    { symbol: "FFF", reason: "Fewer than 100 unpledged USD-listed shares in the covered account." },
  ]);
});

test("covered income lists the complete 2–8-week window once and prices bid income without a ranking", async () => {
  const r = await probe("covered");
  expect(r.result.rows.map((row: any) => row.symbol)).toEqual(["AAA", "DDD"]);
  const row = r.result.rows[0];
  expect(row.coverage).toEqual({ receivedContracts: 14, duplicatesRemoved: 1, shownContracts: 10, excludedOutsideWindowOrSide: 3 });
  const contract = row.contracts.find((c: any) => c.strike === 100);
  expect(contract).toMatchObject({ expiry: "2026-10-30", dte: 30, delta: 0.25, multiplier: 100, executablePremium: 2, premiumUnit: "USD/share", premiumPctUnderlying: 2, annualizedPremiumPctUnderlying: 24.333, distanceToStrikePct: 0, coveredContractsAvailable: 1, priceBasis: "bid", quoteQuality: "executable", quotedAt: "2026-09-30T15:00:00.000Z" });
  expect(row.contracts.map((c: any) => c.expiry)).toContain("2026-10-14");
  expect(row.contracts.map((c: any) => c.expiry)).toContain("2026-11-25");
  expect(r.requests.length).toBe(4);
  for (const request of r.requests.filter((x: any) => x.path.includes("chain"))) {
    const q = new URLSearchParams(request.query);
    expect(q.get("mode")).toBe("cached");
    expect(q.get("nonstandard")).toBe("false");
    expect(q.get("columns")!.split(",")).toContain("bid");
    expect(q.get("columns")!.split(",")).toContain("ask");
  }
});

test("income flags earnings before expiry including a release before the two-week expiry range", async () => {
  const r = await probe("puts");
  const rows = r.result.rows[0].contracts;
  expect(rows.find((c: any) => c.strike === 95).earningsBeforeExpiry).toEqual([{ date: "2026-10-05", time: "after close", fiscal: "2026Q3", dateStatus: "estimated", dateSource: "provider_projection" }]);
  expect(rows.find((c: any) => c.strike === 100).earningsBeforeExpiry).toEqual([{ date: "2026-10-05", time: "after close", fiscal: "2026Q3", dateStatus: "estimated", dateSource: "provider_projection" }, { date: "2026-10-20", time: "before open", fiscal: "2026Q4", dateStatus: "estimated", dateSource: "provider_projection" }]);
  expect(rows.find((c: any) => c.strike === 100).spansEarnings).toBe(true);
});

test("legacy cached null EPS still flags unreported earnings inside an income contract window", async () => {
  const r = await probe("legacy");
  expect(r.requests.length).toBe(1);
  expect(r.result.rows[0].contracts[0].spansEarnings).toBe(true);
  expect(r.result.rows[0].contracts[0].earningsBeforeExpiry).toEqual([{ date: "2026-10-05", time: "after close", fiscal: "2026Q3", dateStatus: "estimated", dateSource: "provider_projection" }]);
});

test("put income deduplicates names and shows gross collateral and alternative capacities within passed cash", async () => {
  const r = await probe("puts");
  expect(r.result.costEstimate.candidates).toEqual(["AAA"]);
  expect(r.requests.length).toBe(2);
  expect(r.result.cashBudgetPctNav).toBe(10);
  const contract = r.result.rows[0].contracts.find((c: any) => c.strike === 95);
  expect(contract).toMatchObject({ delta: -0.25, premiumPctUnderlying: 2, annualizedPremiumPctUnderlying: 52.143, distanceToStrikePct: -5, collateralPctNav: 7.6, contractsWithinCashBudget: 1 });
});

test("crossed, stale, missing-time and zero-bid income quotes never advertise an executable premium", async () => {
  const r = await probe("puts");
  const rows = r.result.rows[0].contracts;
  for (const [strike, quality] of [[115, "stale"], [120, "crossed"], [125, "stale"], [130, "unavailable"], [135, "unavailable"]]) {
    const c = rows.find((c: any) => c.strike === strike);
    expect(c.quoteQuality).toBe(quality);
    expect(c.executable).toBe(false);
    expect(c.executablePremium).toBeNull();
    expect(c.premiumPctUnderlying).toBeNull();
    expect(c.annualizedPremiumPctUnderlying).toBeNull();
  }
  expect(rows.find((c: any) => c.strike === 115).observedBidPremiumPctUnderlying).toBe(2);
  expect(rows.find((c: any) => c.strike === 140).distanceToStrikePct).toBeNull();
  expect(rows.find((c: any) => c.strike === 140).premiumPctUnderlying).toBeNull();
  expect(rows.find((c: any) => c.strike === 145).delta).toBeNull();
});

test("income FX gaps leave collateral and cash capacity unavailable instead of assuming parity", async () => {
  const r = await probe("fx");
  expect(r.result.rows[0].contracts[0]).toMatchObject({ collateralPctNav: null, contractsWithinCashBudget: null, collateralUnavailable: "NAV or USD-to-base FX unavailable; no parity assumed." });
});

test("income earnings fetch failure is unknown coverage, never a claim of no earnings", async () => {
  const r = await probe("earnings-fail");
  expect(r.result.rows[0].earningsUnavailable).toBe("MarketData.app error: forced income earnings gap");
  expect(r.result.rows[0].contracts[0]).toMatchObject({ earningsBeforeExpiry: null, spansEarnings: null });
});

test("passed cash alone does not invent put candidates or spend credits", async () => {
  const r = await probe("cash-only");
  expect(r.requests).toEqual([]);
  expect(r.result.cashBudgetPctNav).toBe(10);
  expect(r.result.costEstimate.maxNewCredits).toBe(0);
  expect(r.result.next).toBe("Pass put candidate symbols (or universe=holdings); cashPctNav sizes a cash budget, it does not choose names.");
});

test("a missing account makes covered-share eligibility unknown rather than an empty confirmed book", async () => {
  const r = await probe("account-fail");
  expect(r.requests).toEqual([]);
  expect(r.result.account.unavailable).toBe("IBKR live unavailable (forced broker gap) and no saved live reading or Flex statement found.");
  expect(r.result.next).toBe("Account unavailable; covered-share eligibility could not be checked.");
});

test("real MCP option_chain schemas preserve income mode, candidate names and put cash budget", async () => {
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/income-probe.ts", "mcp"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  const client = new Client({ name: "income-test", version: "1" });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: "option_chain", arguments: { income: "short_put", symbols: ["AAA"], cashPctNav: 10, fetch: true } });
    expect(r.isError).toBeFalsy();
    const result = JSON.parse((r.content as { text: string }[])[0]!.text);
    expect(result.income).toBe("short_put");
    expect(result.cashBudgetPctNav).toBe(10);
    expect(result.rows[0].contracts[0].collateralPctNav).toBe(7.6);
  } finally { await client.close(); }
});

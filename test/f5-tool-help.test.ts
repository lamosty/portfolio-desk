import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { companyEconomics, economicsView, type Companyfacts } from "../src/data/fundamentals";
import { beforeResults } from "../src/data/earnings";

async function probe(mode = "regular") {
  const dir = mkdtempSync(join(tmpdir(), "desk-f5-tools-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/f5-tools-probe.ts", dir, mode], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_HTTP_STATE_DIR: dir, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("account opening uses saved site quotes and day returns without market subscriptions, names missing holdings, and keeps dates", async () => {
  const r = await probe();
  expect(r.account.openWith).toContain("S&P 500 +0.4%");
  expect(r.account.openWith).toContain("Nasdaq 100 +0.6%");
  expect(r.account.openWith).toContain("oil fund −1.2%");
  expect(r.account.openWith).toContain("bitcoin +2.0%");
  expect(r.account.openWith).toContain("account +1.6% today in euros");
  expect(r.account.openWith).toContain("Synthetic +4.0%");
  expect(r.account.openWith).toContain("Leaves out Missing");
  expect(r.account.openWithAsOf).toBe("2026-11-16T16:00:00.000Z");
  expect(r.account.holdings[0].beforeResults).toMatchObject({ date: "2026-11-23", confirmed: true, daysLeft: 7 });
  expect(r.symbol.peerValuation).toHaveLength(3);
  expect(r.symbol.peerValuation[0]).toMatchObject({ symbol: "SYN", priceSales: { value: 5 }, salesGrowthYoyPct: { value: 25 }, operatingMarginPct: { value: 15 }, profitBeforeTaxGrowthYoyPct: { value: 20 }, netIncomeGrowthYoyPct: { value: 80 } });
  expect(r.symbol.peerValuation[0].priceEarningsReported).toEqual({ value: null, reason: "Denominator is zero or negative" });
  expect(r.symbol.peerValuation[2].priceSales).toEqual({ value: null, reason: "Frozen unavailable peer" });
  expect(r.fundamentalCalls).toEqual(["SYN", "PEER", "BAD"]);
  expect(r.quoteCalls).toBe(0);
  expect(r.unchecked.peerValuation).toStartWith("not checked:");
  expect(r.unchecked.beforeResults).toBeUndefined();
  expect(r.invalid).toBe(true);
  expect(r.watch.plans[0].note).toContain("dodges the results or judges the company");
  expect(r.watch.plans[1].note).toBeUndefined();
  expect(r.watch.plans[2].note).toBeUndefined();
});

test("after-hours opening uses perpetual moves instead of the previous exchange close", async () => {
  const r = await probe("after-hours");
  expect(r.account.openWith).toContain("S&P 500 perpetual +1.0% since the last US close");
  expect(r.account.openWith).toContain("oil perpetual +1.0%");
  expect(r.account.openWith).not.toContain("S&P 500 +0.4%");
});

test("stale saved stock and bitcoin rows retain their dates instead of becoming current", async () => {
  const r = await probe("missing");
  expect(r.account.openWith).toContain("S&P 500 current move unavailable");
  expect(r.account.openWith).toContain("bitcoin current move unavailable");
  expect(r.account.openWith).not.toContain("bitcoin +2.0%");
  expect(r.account.openWith).toContain("saved price from 2026-11-13T20:00:00.000Z");
});

test("results window includes today and day 14, preserves estimates, excludes past/reported and day 15", () => {
  const now = "2026-11-16T16:00:00Z";
  expect(beforeResults([{ fiscal: "2026Q4", reportDate: "2026-11-30", dateStatus: "estimated" }], now)).toMatchObject({ daysLeft: 14, confirmed: false });
  expect(beforeResults([{ fiscal: "2026Q4", reportDate: "2026-11-16", dateStatus: "confirmed" }], now)).toMatchObject({ daysLeft: 0, confirmed: true });
  for (const row of [{ fiscal: "2026Q4", reportDate: "2026-12-01" }, { fiscal: "2026Q4", reportDate: "2026-11-15" }, { fiscal: "2026Q4", reportDate: "2026-11-17", reportedEPS: 1 }]) expect(beforeResults([row], now)).toBeUndefined();
});

test("trailing pretax and net income growth stay separate through a tax benefit, with missing reasons", () => {
  const facts: Companyfacts = { cik: 900000001, entityName: "Tax fixture", facts: { "us-gaap": {} } };
  const gaap = facts.facts["us-gaap"]!;
  for (const concept of ["Revenues", "NetIncomeLoss", "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"]) {
    gaap[concept] = { units: { USD: Array.from({ length: 8 }, (_, i) => {
      const year = i < 4 ? 2025 : 2026, q = i % 4;
      return { start: `${year}-${["01", "04", "07", "10"][q]}-01`, end: `${year}-${["03-31", "06-30", "09-30", "12-31"][q]}`, val: concept === "Revenues" ? 100 : concept === "NetIncomeLoss" ? i < 4 ? 10 : 20 : i < 4 ? 20 : 22, accn: `0900000001-27-${String(i).padStart(6, "0")}`, filed: "2027-02-01", form: "10-Q" };
    }) } };
  }
  const result = companyEconomics(facts, undefined, "2027-02-02");
  expect(result.ttm.profitBeforeTax.value).toBe(88);
  expect(result.ttm.profitBeforeTaxGrowthPct.value).toBe(10);
  expect(result.ttm.netIncomeGrowthPct.value).toBe(100);
  expect(economicsView(result).ttm.profitBeforeTaxGrowthPct.value).toBe(10);
  delete gaap.IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest;
  const missing = companyEconomics(facts, undefined, "2027-02-02");
  expect(missing.ttm.profitBeforeTax.value).toBeNull();
  expect(missing.ttm.profitBeforeTax.reason).toBeTruthy();
});

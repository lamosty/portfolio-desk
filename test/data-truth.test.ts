import { expect, test } from "bun:test";
import { join } from "node:path";

async function probe(mode: string): Promise<any> {
  const proc = Bun.spawn(["bun", "test/fixtures/data-probe.ts", mode], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out.trim());
}

test("missing live FX leaves weight and invested total unavailable", async () => {
  const a = await probe("fx");
  expect(a.holdings[0].weightPct).toBeNull();
  expect(a.holdings[0].weightUnavailable).toBe("No FX rate from USD to EUR.");
  expect(a.investedPct).toBeNull();
  const base = await probe("base");
  expect(base.holdings[0].weightPct).toBe(50);
});

test("symbol and scan refresh an expired account cache", async () => {
  expect(await probe("ttl")).toEqual({ calls: 2, heldWeightPct: 20, scanWeight: 20 });
});

test("whats_new distinguishes failed earnings coverage from no upcoming dates", async () => {
  const w = await probe("earnings");
  expect(w.holdingEarningsNext10d).toEqual([]);
  expect(w.holdingEarningsUnavailable).toEqual([{ symbol: "AAA", weightPct: 40, error: "MarketData.app error: forced earnings failure" }]);
});

test("option tools carry times and units and compare mid with bid/ask-side payoff without FX parity", async () => {
  const r = await probe("options");
  expect(r.chain.rows[0]).toMatchObject({ optionSymbol: "AAA261030C00100000", multiplier: 100, multiplierSource: "standard_contract_filter", updated: "2026-09-30T15:00:00.000Z" });
  expect(r.requests[0]).toContain("nonstandard=false");
  expect(r.calc).toMatchObject({ multiplier: 100, netPremium: -250, maxLoss: 250, maxProfit: 750 });
  expect(r.calc.totals).toEqual({ netPremium: -500, maxProfit: 1500, maxLoss: 500, capital: 500, capitalPctNav: null, maxLossPctNav: null });
  expect(r.calc.conservative).toMatchObject({ executable: true, evaluation: { netPremium: -400, maxProfit: 600, maxLoss: 400, breakeven: 104, capital: 400 }, totals: { netPremium: -800, maxLoss: 800, capitalPctNav: null } });
});

test("null provider quote values stay unavailable rather than acting as zero", async () => {
  expect(await probe("nulls")).toEqual({ optionSymbol: "AAA261030C00100000", source: "marketdata", fieldSources: {}, fallbackReason: "IBKR disconnected" });
});

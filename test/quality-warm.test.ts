import { expect, test } from "bun:test";
import { qualityWarmSelection } from "../src/data/quality-warm";
import { qualityFacts, qualityDocument } from "../src/data/sec-evidence";
import { companyEconomics } from "../src/data/fundamentals";
import { reportedEquityEstimate } from "../src/calc/quality-screen";
import { accounting, primary } from "./fixtures/quality-screen-data";

test("nightly selection is bounded to cached large US issuers and exposes missing selection evidence", () => {
  const base = { close: 100, closeDate: "2026-10-16", currency: "USD", form: "10-Q", count: 400e6, countDate: "2026-07-31", filed: "2026-08-01" };
  const r = qualityWarmSelection([{ ...base, symbol: "SYNTH" }, { ...base, symbol: "SMALL", count: 300e6 }, { ...base, symbol: "FOREIGN", form: "20-F" }, { ...base, symbol: "STALE", closeDate: "2026-10-15" }, { ...base, symbol: "NOCOUNT", count: undefined }], "2026-10-16");
  expect(r).toMatchObject({ candidates: ["SYNTH"], belowThreshold: 1, foreign: 1, requested: 5, missing: [{ symbol: "STALE", reason: "latest_usd_close_unavailable" }, { symbol: "NOCOUNT", reason: "cached_us_share_count_unavailable" }] });
});

test("eight fiscal quarters give weighted revenue growth and unrounded margin change; gaps remain unknown", () => {
  const data = accounting(), gaap = data.facts["us-gaap"]!;
  gaap.Revenues!.units.USD!.forEach((f, i) => f.val = i < 4 ? 100e9 : 120e9);
  gaap.OperatingIncomeLoss!.units.USD!.forEach((f, i) => f.val = i < 4 ? 20e9 : 30e9);
  const e = companyEconomics(data, undefined, "2026-10-16");
  expect(e.ttm.revenueGrowthPct.value).toBe(20);
  expect(e.ttm.operatingMarginTrendPp.value).toBeCloseTo(5, 10);
  expect(e.ttm.operatingMarginTrendPp.facts.length).toBe(16);
  gaap.OperatingIncomeLoss!.units.USD!.shift();
  expect(companyEconomics(data).ttm.operatingMarginTrendPp.value).toBeNull();
});

test("compact evidence preserves strict outstanding cap, growth, software FCF and split disclosures", () => {
  const data = accounting();
  data.facts["us-gaap"]!.PaymentsToDevelopSoftware = { units: { USD: data.facts["us-gaap"]!.Revenues!.units.USD!.map(f => ({ ...f, val: 1e9 })) } };
  const before = companyEconomics(data, undefined, "2026-10-16");
  const compact = qualityFacts(data, "2026-10-16"), after = companyEconomics(compact, undefined, "2026-10-16");
  for (const metric of ["revenueGrowthPct", "operatingMarginTrendPp", "freeCashFlow", "netIncome"] as const) expect(after.ttm[metric].value).toBe(before.ttm[metric].value);
  const p = primary();
  p.document.facts.push({ concept: "us-gaap:CommonStockTextBlock", context: "cover", value: "The company completed a stock split.", nil: false });
  const document = qualityDocument(p.document);
  expect(document.facts.some(f => String(f.value).includes("completed a stock split"))).toBe(true);
  expect(reportedEquityEstimate({ ...p, document }, "SYNTH", 70, "2026-10-16")).toEqual(reportedEquityEstimate(p, "SYNTH", 70, "2026-10-16"));
  expect(compact.facts["us-gaap"]!.CommonStockSharesOutstanding).toBeUndefined();
});

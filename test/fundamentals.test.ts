import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Companyfacts, FundamentalPrice, XbrlFact } from "../src/data/fundamentals";
import type { FilingRef } from "../src/data/sec";
// Keep the pre-feature archive runnable: each assertion must fail on its old public interface.
const api = await import("../src/data/fundamentals").catch(() => ({})) as typeof import("../src/data/fundamentals");
const recorded = (name: string): Companyfacts => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "sec-fundamentals", name + ".json"), "utf8"));
const price: FundamentalPrice = { value: 20, currency: "USD", asOf: "2026-09-30T14:00:00Z", source: "synthetic quote" };
const calc = (data: Companyfacts, p: FundamentalPrice | undefined = price) => api.companyEconomics(data, p, "2026-09-30");

const dates = [
  ["2023-07-01", "2023-09-30"], ["2023-10-01", "2023-12-31"], ["2024-01-01", "2024-03-31"], ["2024-04-01", "2024-06-30"],
  ["2024-07-01", "2024-09-30"], ["2024-10-01", "2024-12-31"], ["2025-01-01", "2025-03-31"], ["2025-04-01", "2025-06-30"],
  ["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"],
];
const fact = (start: string | undefined, end: string, val: number, n = 1): XbrlFact => ({ ...(start ? { start } : {}), end, val,
  accn: `0900000001-26-${String(n).padStart(6, "0")}`, filed: end < "2026-01-01" ? "2026-01-15" : "2026-08-01", form: "10-Q", fy: 2099, fp: "Q2" });
const synthetic = (): Companyfacts => {
  const flows = (val: number) => dates.map(([start, end], i) => fact(start!, end!, val, i + 1));
  return { cik: 900000001, entityName: "Synthetic issuer", facts: { "us-gaap": {
    Revenues: { units: { USD: flows(100) } }, GrossProfit: { units: { USD: flows(60) } }, OperatingIncomeLoss: { units: { USD: flows(20) } },
    NetIncomeLoss: { units: { USD: flows(10) } },
    NetCashProvidedByUsedInOperatingActivities: { units: { USD: flows(25) } }, PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: flows(4) } },
    CommonStockSharesOutstanding: { units: { shares: dates.map(([, end], i) => fact(undefined, end!, i < 8 ? 10 : 12, i + 1)) } },
    DebtCurrent: { units: { USD: [fact(undefined, "2026-06-30", 10)] } }, LongTermDebtNoncurrent: { units: { USD: [fact(undefined, "2026-06-30", 20)] } },
    ShortTermBorrowings: { units: { USD: [fact(undefined, "2026-06-30", 7)] } }, CashAndCashEquivalentsAtCarryingValue: { units: { USD: [fact(undefined, "2026-06-30", 5)] } },
  } } };
};

const liteAnnual = { form: "10-K", filed: "2026-08-17", reportDate: "2026-06-27", accession: "0001628280-26-057358", doc: "lite-20260627.htm" };
const aaoiProspectus: FilingRef = { form: "424B5", filed: "2026-08-21", accession: "0001104659-26-099685", doc: "tm2623389-1_424b5.htm" };

test("a recorded issuer selects one revenue concept with current fiscal quarters despite the preferred concept's equally recent annual total", () => {
  const r = api.companyEconomics(recorded("lite"), price, "2026-11-02", {}, [liteAnnual]);
  expect(r.revenueConcept).toBe("us-gaap:RevenueFromContractWithCustomerIncludingAssessedTax");
  expect(r.latestQuarterEnd).toBe("2026-06-27");
  expect(r.ttm.revenue.value).toBe(3014000000);
  expect(r.ttm.revenue.stale).toBeUndefined();
  expect(r.valuation.priceSales.value).not.toBeNull();
  expect(r.ttm.revenue.facts.every((id) => r.evidence[id]!.concept === r.revenueConcept)).toBe(true);
  expect(api.economicsView(r).ttm.revenue.value).toBe(3014000000);
});

test("a recorded issuer's stale revenue series retains its dated historical total, warns about the newer filing and withholds trailing sales multiples", () => {
  const d = recorded("lite");
  delete d.facts["us-gaap"]!.RevenueFromContractWithCustomerIncludingAssessedTax;
  const r = api.companyEconomics(d, price, "2026-11-02", {}, [liteAnnual]);
  expect(r.ttm.end).toBe("2025-06-28");
  expect(r.ttm.revenue.value).toBe(1645000000);
  expect(r.ttm.revenue.stale).toBe(true);
  expect(r.ttm.revenue.warning).toBe("Revenue is stale: its last quarter ends 28 Jun 2025, but the newer 10-K filed on 17 Aug 2026 covers the period ending 27 Jun 2026.");
  expect(r.ttm.revenue.warningSource).toEndWith("/lite-20260627.htm");
  for (const v of [r, api.economicsView(r)]) {
    expect(v.ttm.revenue.stale).toBe(true);
    expect(v.valuation.priceSales.value).toBeNull();
    expect(v.valuation.priceSales.reason).toBe(r.ttm.revenue.warning);
    expect(v.valuation.evSales.value).toBeNull();
    expect(v.valuation.evSales.reason).toContain("Revenue is stale");
  }
});

test("revenue freshness compares fiscal report periods, tolerates one quarter and ignores future filings", () => {
  const f = { ...liteAnnual, form: "10-Q", reportDate: "2026-09-30", filed: "2026-11-02" };
  const d = synthetic();
  expect(api.companyEconomics(d, price, "2026-11-02", {}, [f]).ttm.revenue.stale).toBeUndefined();
  // A late filing of the same period does not mean revenue missed a quarter.
  expect(api.companyEconomics(d, price, "2026-11-02", {}, [{ ...f, reportDate: "2026-06-30" }]).ttm.revenue.stale).toBeUndefined();
  expect(api.companyEconomics(d, price, "2026-09-30", {}, [f]).ttm.revenue.stale).toBeUndefined();
  const stale = api.companyEconomics(d, price, "2026-12-31", {}, [{ ...f, reportDate: "2026-12-31", filed: "2026-12-31" }]);
  expect(stale.ttm.revenue.stale).toBe(true);
  expect(stale.valuation.priceSales.value).toBeNull();
});

test("revenue coverage does not stitch missing quarters from different concepts", () => {
  const d = synthetic(), g = d.facts["us-gaap"]!;
  const all = g.Revenues!.units.USD!;
  g.Revenues!.units.USD = all.filter((f) => f.end < "2026-04-01");
  g.SalesRevenueNet = { units: { USD: all.filter((f) => f.end !== "2026-03-31") } };
  const r = calc(d);
  expect(r.revenueConcept).toBe("us-gaap:SalesRevenueNet");
  expect(r.latestQuarterEnd).toBe("2026-06-30");
  expect(r.ttm.revenue.value).toBeNull();
  expect(r.ttm.revenue.reason).toBe("Four consecutive quarters unavailable; no partial TTM");
});

test("a recorded issuer retains the periodic cover share count and date while warning about the later 424B5", () => {
  const r = api.companyEconomics(recorded("aaoi"), price, "2026-11-02", {}, [aaoiProspectus]);
  expect(r.valuation.commonShares.value).toBe(84569237);
  expect(r.valuation.commonShares.asOf).toBe("2026-08-03");
  expect(r.valuation.commonShares.warning).toBe("The company filed a 424B5 prospectus supplement on 21 Aug 2026, after this 3 Aug 2026 share count, so the count may be too low; check the latest filing.");
  expect(r.valuation.commonShares.warningSource).toBe("https://www.sec.gov/Archives/edgar/data/1158114/000110465926099685/tm2623389-1_424b5.htm");
  expect(api.economicsView(r).valuation.commonShares).toEqual(r.valuation.commonShares);
  expect(r.valuation.equityValue.value).toBe(20 * 84569237);
});

test("prospectus share facts cannot replace or be added to the periodic-report share count", () => {
  const d = recorded("aaoi"), fs = d.facts.dei!.EntityCommonStockSharesOutstanding!.units.shares!;
  fs.push({ ...fs.at(-1)!, form: "424B5", end: "2026-08-20", filed: "2026-08-21", val: 84906289, accn: aaoiProspectus.accession });
  const r = api.companyEconomics(d, price, "2026-11-02", {}, [aaoiProspectus]);
  expect(r.valuation.commonShares.value).toBe(84569237);
  expect(r.valuation.commonShares.asOf).toBe("2026-08-03");
  expect(r.valuation.commonShares.warning).toContain("21 Aug 2026");
});

test("share-count warning names the latest later prospectus and ignores earlier, same-day, future and other forms", () => {
  const d = recorded("aaoi");
  const ignored = [{ ...aaoiProspectus, filed: "2026-08-02" }, { ...aaoiProspectus, filed: "2026-08-03" },
    { ...aaoiProspectus, filed: "2026-11-03" }, { ...aaoiProspectus, form: "8-K" }];
  const noWarning = api.companyEconomics(d, price, "2026-11-02", {}, ignored);
  expect(noWarning.valuation.commonShares.warning).toBeUndefined();
  expect(noWarning.valuation.commonShares.asOf).toBe("2026-08-03");
  const latest = { ...aaoiProspectus, form: "424B3", filed: "2026-09-01" };
  const r = api.companyEconomics(d, price, "2026-11-02", {}, [latest, aaoiProspectus, ...ignored]);
  expect(r.valuation.commonShares.warning).toContain("424B3 prospectus supplement on 1 Sept 2026");
  expect(api.companyEconomics(d, price, "2026-11-02").valuation.commonShares.warning).toBeUndefined();
});

test.each(["lite", "stale", "warning", "refused", "failed", "malformed"])("fundamentals uses optional, daily-cached filing context without losing figures: %s", (role) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fundamental-filings-"));
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 0 } }));
    const p = Bun.spawnSync({ cmd: ["bun", "test/fixtures/fundamentals-filings-probe.ts", role], cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: dir,
        DESK_HTTP_STATE_DIR: join(dir, "http"), DESK_HTTP_PACE_MS: "0", OWNER_ADDRESSES: "owner@private-test.invalid", SEC_USER_AGENT: "oml-desk/0.1 research@example.test" } });
    expect(p.exitCode).toBe(0);
    const r = JSON.parse(p.stdout.toString());
    expect(r.privateHeaderSent).toBe(false);
    expect(r.calls.every((url: string) => /company_tickers\.json$|\/api\/xbrl\/companyfacts\/CIK\d+\.json$|\/submissions\/CIK\d+\.json$/.test(url))).toBe(true);
    if (["refused", "failed", "malformed"].includes(role)) {
      for (const v of [r.first, r.second]) {
        expect(v.ttm.revenue.value).toBe(calc(recorded("aaoi")).ttm.revenue.value);
        expect(v.valuation.commonShares.value).toBe(84569237);
        expect(v.filingListNote).toBe("The filing list is unavailable; revenue freshness and later prospectus supplements could not be checked.");
        expect(v.ttm.revenue.stale).toBeUndefined();
        expect(v.valuation.commonShares.warning).toBeUndefined();
      }
    } else {
      // An 18-hour-old submissions cache still supplies the second read. Even
      // an advertised archive must not cause another submissions/document request.
      expect(r.calls.filter((url: string) => url.includes("/submissions/")).length).toBe(1);
      expect(r.first.filingListNote).toBeUndefined();
      expect(r.second.filingListNote).toBeUndefined();
      expect(r.selected.map((f: FilingRef) => f.form)).toEqual(role === "warning" ? ["424B5", "10-Q"] : ["10-K"]);
      if (role === "warning") {
        expect(r.first.valuation.commonShares.warning).toContain("424B5 prospectus supplement on 21 Aug 2026");
        expect(r.second.valuation.commonShares.asOf).toBe("2026-08-03");
        expect(r.selected[1].reportDate).toBe("2026-06-30");
      } else {
        expect(r.first.ttm.revenue.value).toBe(role === "lite" ? 3014000000 : 1645000000);
        expect(r.first.ttm.end).toBe(role === "lite" ? "2026-06-27" : "2025-06-28");
        expect(r.first.ttm.revenue.stale).toBe(role === "stale" ? true : undefined);
        if (role === "stale") expect(r.first.valuation.priceSales.reason).toContain("Revenue is stale");
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recorded tech has eight fiscal quarters, weighted TTM margins, growth and endpoint share change", () => {
  const r = calc(recorded("microsoft"));
  expect(r.quarters.map((q) => q.end)).toEqual(["2024-09-30", "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"]);
  expect(r.ttm.revenue.value).toBe(331839000000);
  expect(r.ttm.revenueGrowthPct.value).toBe(17.79);
  expect(r.ttm.grossMarginPct.value).toBe(67.94);
  expect(r.ttm.operatingMarginPct.value).toBe(46.78);
  expect(r.ttm.freeCashFlow.value).toBe(66987000000);
  expect(r.ttm.shareCountChangePct.value).toBe(-0.09);
  expect(r.ttm.shareCountChangePct.basis).toBe("period-end common shares");
});

test("recorded fourth quarter is annual minus nine months with both filings attached", () => {
  const r = calc(recorded("microsoft")), q = r.quarters.at(-1)!;
  expect(q.start).toBe("2026-04-01");
  expect(q.revenue.value).toBe(90007000000);
  expect(q.freeCashFlow.value).toBe(19639000000);
  expect(q.freeCashFlow.facts.map((id) => r.evidence[id]!.accession).sort()).toEqual(["0001193125-26-191507", "0001193125-26-191507", "0001193125-26-323660", "0001193125-26-323660"]);
  const annual = q.freeCashFlow.facts.map((id) => r.evidence[id]!).find((f) => f.end === "2026-06-30")!;
  expect(annual.start).toBe("2025-07-01");
  expect(r.filings[annual.accession]!.filed).toBe("2026-07-29");
  expect(r.filings[annual.accession]!.source).toBe("https://www.sec.gov/Archives/edgar/data/789019/000119312526323660/0001193125-26-323660-index.html");
});

test("bank revenue is net of interest and GAAP earnings belong to common holders; missing industrial metrics stay absent", () => {
  const r = calc(recorded("jpmorgan"));
  expect(r.revenueConcept).toBe("us-gaap:RevenuesNetOfInterestExpense");
  expect(r.ttm.revenue.value).toBe(199408000000);
  expect(r.ttm.netIncome.value).toBe(63633000000);
  expect(r.ttm.grossMarginPct.value).toBeNull();
  expect(r.ttm.operatingMarginPct.value).toBeNull();
  expect(r.ttm.freeCashFlow.value).toBeNull();
  expect(r.ttm.netIncome.facts.every((id) => r.evidence[id]!.concept === "us-gaap:NetIncomeLossAvailableToCommonStockholdersBasic")).toBe(true);
  expect(r.valuation.evSales.value).toBeNull();
});

test("total revenue wins over a partial customer-contract concept in the recorded stablecoin issuer", () => {
  const r = calc(recorded("circle"));
  expect(r.revenueConcept).toBe("us-gaap:Revenues");
  expect(r.quarters.at(-1)!.revenue.value).toBe(701315000);
  expect(r.ttm.revenue.value).toBe(2905439000);
  expect(r.ttm.revenueGrowthPct.value).toBe(37.19);
  expect(r.ttm.grossMarginPct.value).toBeNull();
  expect(r.valuation.priceSales.value).toBeNull();
});

test("recorded IPO keeps GAAP losses and share conversions visible, without using average shares as current market cap", () => {
  const r = calc(recorded("figma"));
  expect(r.cik).toBe("0001579878");
  expect(r.ttm.revenue.value).toBe(1281471000);
  expect(r.ttm.revenueGrowthPct.value).toBe(43.43);
  expect(r.ttm.operatingMarginPct.value).toBe(-123.84);
  expect(r.ttm.netIncome.value).toBe(-1578125000);
  expect(r.ttm.freeCashFlow.value).toBe(232314000);
  expect(r.ttm.shareCountChangePct.value).toBe(145.26);
  expect(r.ttm.shareCountChangePct.basis).toBe("reported quarterly weighted-average basic shares");
  expect(r.valuation.commonShares.value).toBeNull();
  expect(r.valuation.priceSales.value).toBeNull();
  expect(r.valuation.priceEarningsGaap.value).toBeNull();
});

test("non-calendar fiscal periods retain actual dates and valid recorded debt/current-price valuation inputs", () => {
  const r = calc(recorded("apple"));
  expect(r.quarters.at(-1)!.end).toBe("2026-06-27");
  expect(r.ttm.revenue.value).toBe(466823000000);
  expect(r.ttm.grossMarginPct.value).toBe(48.65);
  expect(r.ttm.freeCashFlow.value).toBe(136683000000);
  expect(r.valuation.evSales.value).not.toBeNull();
  expect(r.valuation.price).toEqual(price);
  expect(r.valuation.debt.facts.every((id) => r.evidence[id]!.end === "2026-06-27")).toBe(true);
});

test("literal synthetic valuation ratios use instant common shares, summed GAAP profits/FCF and non-overlapping debt", () => {
  const r = calc(synthetic());
  expect(r.ttm.revenue.value).toBe(400);
  expect(r.ttm.netIncome.value).toBe(40);
  expect(r.ttm.freeCashFlow.value).toBe(84);
  expect(r.valuation.commonShares.value).toBe(12);
  expect(r.valuation.equityValue.value).toBe(240);
  expect(r.valuation.debt.value).toBe(30); // Short borrowing is already in DebtCurrent.
  expect(r.valuation.enterpriseValue.value).toBe(265);
  expect(r.valuation.priceSales.value).toBe(0.6);
  expect(r.valuation.evSales.value).toBe(0.66);
  expect(r.valuation.priceFreeCashFlow.value).toBe(2.86);
  expect(r.valuation.priceEarningsGaap.value).toBe(6);
});

test("year-to-date cash flow and capex are differenced, while fy/fp labels never change the quarter", () => {
  const d = synthetic(), g = d.facts["us-gaap"]!;
  g.NetCashProvidedByUsedInOperatingActivities!.units.USD = [fact("2026-01-01", "2026-03-31", 15, 1), fact("2026-01-01", "2026-06-30", 40, 2)];
  g.PaymentsToAcquirePropertyPlantAndEquipment!.units.USD = [fact("2026-01-01", "2026-03-31", 3, 1), fact("2026-01-01", "2026-06-30", 10, 2)];
  const r = calc(d), q = r.quarters.at(-1)!;
  expect([q.start, q.end, q.freeCashFlow.value]).toEqual(["2026-04-01", "2026-06-30", 18]);
  expect(q.freeCashFlow.facts.map((id) => r.evidence[id]!.value).sort((a, b) => a - b)).toEqual([3, 10, 15, 40]);
});

test("unpaired cumulative restatements stay uncertain; matching amended comparatives permit subtraction", () => {
  const d = synthetic(), g = d.facts["us-gaap"]!;
  const oldQ1 = { ...fact("2026-01-01", "2026-03-31", 15, 1), filed: "2026-04-15" };
  const oldYtd = { ...fact("2026-01-01", "2026-06-30", 40, 2), filed: "2026-07-15" };
  const amended = { ...fact("2026-01-01", "2026-06-30", 50, 3), filed: "2026-08-15", form: "10-Q/A" };
  g.NetCashProvidedByUsedInOperatingActivities!.units.USD = [oldQ1, oldYtd, amended];
  const r = calc(d), q = r.quarters.at(-1)!;
  expect(q.freeCashFlow.value).toBeNull();
  expect(q.freeCashFlow.reason).toContain("Changed cumulative facts lack same-filing comparative");
  expect(q.freeCashFlow.facts.map((id) => r.filings[r.evidence[id]!.accession]!.filed)).toContain("2026-08-15");
  g.NetCashProvidedByUsedInOperatingActivities!.units.USD.push({ ...amended, end: "2026-03-31", val: 20 });
  expect(calc(d).quarters.at(-1)!.freeCashFlow.value).toBe(26); // (50 - 20) - quarterly capex 4.
});

test("latest conflicting facts do not get arbitrarily ranked, while duplicate values do not multiply revenue", () => {
  const d = synthetic(), fs = d.facts["us-gaap"]!.Revenues!.units.USD!;
  fs.push({ ...fs.at(-1)!, accn: "0900000001-26-000099" });
  expect(calc(d).ttm.revenue.value).toBe(400);
  fs.at(-1)!.val = 150;
  const r = calc(d);
  expect(r.quarters.at(-1)!.revenue.value).toBeNull();
  expect(r.quarters.at(-1)!.revenue.reason).toContain("Conflicting values");
  expect(r.ttm.revenue.value).toBeNull();
});

test("a missing quarter prevents partial TTM and missing capex is not assumed zero", () => {
  const d = synthetic(), g = d.facts["us-gaap"]!;
  g.Revenues!.units.USD = g.Revenues!.units.USD!.filter((f) => f.end !== "2026-03-31");
  const r = calc(d);
  expect(r.ttm.revenue.value).toBeNull();
  expect(r.ttm.revenue.reason).toBe("Four consecutive quarters unavailable; no partial TTM");
  expect(r.coverage.gaps).toContainEqual({ after: "2025-12-31", before: "2026-04-01" });
  const noCapex = synthetic();delete noCapex.facts["us-gaap"]!.PaymentsToAcquirePropertyPlantAndEquipment;
  expect(calc(noCapex).ttm.freeCashFlow.value).toBeNull();
});

test("a 53-week fiscal year and fourteen-week final quarter are retained without calendar relabeling", () => {
  const periods = [["2025-02-02", "2025-05-03", 100], ["2025-05-04", "2025-08-02", 100], ["2025-08-03", "2025-11-01", 100], ["2025-02-02", "2025-11-01", 300], ["2025-02-02", "2026-02-07", 410]] as const;
  const d: Companyfacts = { cik: 900000001, entityName: "Synthetic 53-week fiscal year", facts: {
    "us-gaap": { Revenues: { units: { USD: periods.map(([s, e, v]) => fact(s, e, v)) } } },
  } };
  const r = calc(d);
  expect(r.quarters.map((q) => [q.start, q.end, q.revenue.value])).toEqual([["2025-02-02", "2025-05-03", 100], ["2025-05-04", "2025-08-02", 100], ["2025-08-03", "2025-11-01", 100], ["2025-11-02", "2026-02-07", 110]]);
  expect(r.ttm.revenue.value).toBe(410);
});

test("mixed currencies, missing quote time, losses and distinct simultaneous share counts do not yield false valuations", () => {
  const d = synthetic();
  expect(calc(d, { ...price, currency: "EUR" }).valuation.priceSales.value).toBeNull();
  expect(calc(d, { ...price, asOf: "unknown" }).valuation.priceSales.value).toBeNull();
  d.facts["us-gaap"]!.NetIncomeLoss!.units.USD!.forEach((f) => f.val = -10);
  expect(calc(d).valuation.priceEarningsGaap.value).toBeNull();
  d.facts["us-gaap"]!.CommonStockSharesOutstanding!.units.shares!.push({ ...fact(undefined, "2026-06-30", 5, 50) });
  expect(calc(d).valuation.priceSales.value).toBeNull();
});

test("unknown recent debt and preferred/noncontrolling claims cannot silently disappear from EV", () => {
  const d = synthetic();delete d.facts["us-gaap"]!.DebtCurrent;
  expect(calc(d).valuation.evSales.value).toBeNull();
  const withClaims = synthetic();withClaims.facts["us-gaap"]!.MinorityInterest = { units: { USD: [fact(undefined, "2026-06-30", 5)] } };
  expect(calc(withClaims).valuation.enterpriseValue.value).toBeNull();
  expect(calc(withClaims).valuation.enterpriseValue.reason).toContain("Preferred/noncontrolling claims");
});

// Actual MCP public schema and tool, backed by isolated recorded SEC/provider caches.
test("symbol exposes optional fundamentals through MCP with explicit synthetic private config and recorded facts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fundamentals-mcp-"));
  const cache = join(dir, "cache", "sec"), md = join(dir, "cache", "md");
  mkdirSync(cache, { recursive: true });mkdirSync(md, { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNBENCH", ibkr: { timeoutMs: 25 }, marketdata: { dailyBudget: 0 }, universesFile: "themes.json" }));
  writeFileSync(join(dir, "themes.json"), JSON.stringify({ universes: {} }));
  const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
  put("company_tickers.json", JSON.stringify({ 0: { ticker: "SYNTECH", cik_str: 789019, title: "Synthetic alias" } }));
  put("companyfacts-0000789019.json", JSON.stringify(recorded("microsoft")));
  put("submissions-0000789019.json", JSON.stringify({ filings: { recent: { form: [], filingDate: [], accessionNumber: [], primaryDocument: [] } } }));
  const client = new Client({ name: "fundamentals-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: dir, DESK_IBKR_CLIENT_ID: "98", IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    const response = await client.callTool({ name: "symbol", arguments: { symbol: "SYNTECH", withFundamentals: true } });
    expect(response.isError).toBeFalsy();
    const r = JSON.parse((response.content as { text: string }[])[0]!.text);
    expect(r.fundamentals.ttm.revenue.value).toBe(331839000000);
    expect(r.fundamentals.ttm.freeCashFlow.value).toBe(66987000000);
    expect(r.fundamentals.valuation.priceSales.value).toBeNull(); // No provider credential/default credit allowance.
    expect(r.fundamentals.priceError).toBeDefined();
    const url = "https://api.marketdata.app/v1/stocks/quotes/SYNTECH/?mode=cached";
    writeFileSync(join(md, `${createHash("sha1").update(url).digest("hex")}.json`), JSON.stringify({ at: Date.now(), body: { s: "ok", last: [20], updated: [1790776800] } }));
    const pricedResponse = await client.callTool({ name: "symbol", arguments: { symbol: "SYNTECH", withFundamentals: true } });
    const priced = JSON.parse((pricedResponse.content as { text: string }[])[0]!.text).fundamentals;
    expect(priced.valuation.price.value).toBe(20);
    expect(priced.valuation.price.currency).toBe("USD");
    expect(priced.valuation.price.asOf).toBe("2026-09-30T14:00:00.000Z");
    expect(priced.valuation.priceSales.value).toBe(0.45);
    expect(priced.valuation.priceEarningsGaap.value).toBe(1.11);
  } finally { await client.close();rmSync(dir, { recursive: true, force: true }); }
});

test("Companyfacts shares SEC pacing across two processes/data copies; repeated public reads are cached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fundamental-pacing-")), shared = join(dir, "shared"), callsFile = join(dir, "calls.jsonl");
  mkdirSync(shared);
  try {
    const children = ["one", "two"].map((role) => Bun.spawn(["bun", "test/fixtures/fundamentals-probe.ts", role], {
      cwd: join(import.meta.dir, ".."), env: { ...process.env, OML_DIR: join(dir, "absent"), DESK_DATA_DIR: join(dir, role), TMPDIR: shared, CALLS_FILE: callsFile, START_AT: String(Date.now() + 200), SEC_USER_AGENT: "synthetic-test research@example.test" }, stdout: "pipe", stderr: "pipe",
    }));
    const results = await Promise.all(children.map(async (p) => ({ code: await p.exited, data: JSON.parse(await new Response(p.stdout).text()) })));
    expect(results.map((r) => [r.code, r.data.cik, r.data.repeatedCik, r.data.calls.length])).toEqual([[0, 789019, 789019, 2], [0, 789019, 789019, 2]]);
    const starts = readFileSync(callsFile, "utf8").trim().split("\n").map((s) => JSON.parse(s)).sort((a, b) => a.at - b.at);
    expect(starts.length).toBe(4);
    expect(starts.slice(1).every((s, i) => s.at - starts[i].at >= 150)).toBe(true);
    expect(starts.filter((s) => s.source === "https://data.sec.gov/api/xbrl/companyfacts/CIK0000789019.json").length).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a blocked SEC Companyfacts read returns the actual failure, not missing/zero financials", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fundamental-blocked-"));
  try {
    const p = Bun.spawnSync({ cmd: ["bun", "test/fixtures/fundamentals-probe.ts", "blocked"], cwd: join(import.meta.dir, ".."),
      env: { ...process.env, OML_DIR: join(dir, "absent"), DESK_DATA_DIR: dir, TMPDIR: dir, SEC_USER_AGENT: "synthetic-test research@example.test" } });
    expect(p.exitCode).toBe(0);
    const r = JSON.parse(p.stdout.toString());
    expect(r.error).toBe("SEC EDGAR 403 for https://data.sec.gov/api/xbrl/companyfacts/CIK0000789019.json");
    expect(r.cik).toBeUndefined();
    expect(r.calls.length).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recorded SailPoint half-year cash after investment deducts cash capitalized software", () => {
 const r=calc(recorded("sailpoint"));
 const quarters=r.quarters.filter(q=>q.start>="2026-02-01"&&q.end<="2026-07-31");
 expect(quarters.map(q=>q.end)).toEqual(["2026-04-30","2026-07-31"]);
 expect(quarters.reduce((sum,q)=>sum+q.freeCashFlow.value!,0)).toBe(69929000);
 expect(quarters[1]!.freeCashFlow.basis).toBe("Operating cash flow less equipment purchases and capitalized software development cash payments.");
 const view=api.economicsView(r);expect(view.quarters.at(-1)!.freeCashFlow.basis).toBe("Operating cash flow less equipment purchases and capitalized software development cash payments.");
});
test("recorded ICE total debt does not add its overlapping current portion twice",()=>{
 const r=calc(recorded("ice"));expect(r.valuation.debt.value).toBe(19846000000);
 expect(r.valuation.debt.facts.map(id=>r.evidence[id]!.concept)).toEqual(["us-gaap:DebtLongtermAndShorttermCombinedAmount"]);
 expect(r.quarters.filter(q=>q.start>="2026-01-01"&&q.end<="2026-06-30").reduce((sum,q)=>sum+q.freeCashFlow.value!,0)).toBe(2886000000);
});
test("software asset additions do not substitute for cash software payments",()=>{
 const d=synthetic();d.facts["us-gaap"]!.CapitalizedComputerSoftwareAdditions={units:{USD:dates.map(([s,e],i)=>fact(s!,e!,100,i+1))}};
 const r=calc(d);expect(r.ttm.freeCashFlow.value).toBe(84);
 expect(r.quarters.at(-1)!.freeCashFlow.basis).toBe("Operating cash flow less equipment purchases; capitalized software cash spending is not reported in standard facts.");
});

test("reported software cash spending without a matched quarter stays unknown instead of zero",()=>{
 const d=synthetic();d.facts["us-gaap"]!.PaymentsToDevelopSoftware={units:{USD:[fact("2025-01-01","2025-12-31",12)]}};
 const r=calc(d);expect(r.quarters.at(-1)!.freeCashFlow.value).toBeNull();expect(r.ttm.freeCashFlow.value).toBeNull();
});
test("conflicting reported combined debt stays uncertain instead of falling back to overlapping components",()=>{
 const d=synthetic();d.facts["us-gaap"]!.DebtLongtermAndShorttermCombinedAmount={units:{USD:[fact(undefined,"2026-06-30",30),fact(undefined,"2026-06-30",35,2)]}};
 const r=calc(d);expect(r.valuation.debt.value).toBeNull();expect(r.valuation.debt.reason).toBe("Conflicting values in the latest filing date; inspect filings");
});

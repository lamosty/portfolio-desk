import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accounting, ACCESSION, instance } from "./fixtures/quality-screen-data";
import type { Bar } from "../src/data/bars";
import { financialExclusion, percentileRanks, rankWholeField, wholeFieldAccounting, wholeFieldAnchoredVwap, wholeFieldGate, wholeFieldTechnicals, wholeFieldTtmFlow } from "../src/calc/whole-field-ranking";
import { compactWholeFieldFacts } from "../src/data/whole-field-sec";
import { config } from "../src/config";
import { publicSecUserAgent } from "../src/data/sec";
import { financialReportingFacts } from "../src/calc/whole-field-reporting";
import { primaryShareCounts, primaryShareChange, listedUnitRatio, htmlOutstandingClasses } from "../src/data/whole-field-primary";
import type { EvidenceDocument } from "../src/data/sec-evidence-worker";
import { parseInstance } from "../src/data/sec-evidence-worker";

test("annual plus current YTD minus prior YTD cash flow works without quarter cash flows", () => {
  const data = accounting();
  for (const tag of ["NetCashProvidedByUsedInOperatingActivities", "PaymentsToAcquirePropertyPlantAndEquipment"]) data.facts["us-gaap"]![tag]!.units.USD = data.facts["us-gaap"]![tag]!.units.USD!.filter(f => f.start === "2025-01-01" || f.start === "2026-01-01" && f.end === "2026-06-30");
  const a = wholeFieldAccounting(data, "2026-10-15");
  expect(a).toMatchObject({ reportedQuarters: 8, filingPeriodStart: "2025-07-01", filingPeriodEnd: "2026-06-30", operatingCashFlowTtm: 160e9, capitalSpendingTtm: 32e9, freeCashFlowTtm: 128e9, freeCashFlowMarginPct: 32 });
  expect(a.cashFlowBasis).toContain("annual + current YTD - prior YTD");
});

test("reported total productive-asset capital spending includes software without double counting PPE", () => {
  const data = accounting();
  data.facts["us-gaap"]!.PaymentsToAcquireProductiveAssets = structuredClone(data.facts["us-gaap"]!.PaymentsToAcquirePropertyPlantAndEquipment!);
  data.facts["us-gaap"]!.PaymentsToAcquireProductiveAssets!.units.USD!.forEach(f => f.val *= 1.25);
  expect(wholeFieldAccounting(data, "2026-10-15")).toMatchObject({ operatingCashFlowTtm: 160e9, capitalSpendingTtm: 40e9, freeCashFlowTtm: 120e9 });
  delete data.facts["us-gaap"]!.PaymentsToAcquirePropertyPlantAndEquipment;
  expect(wholeFieldAccounting(data, "2026-10-15").freeCashFlowTtm).toBe(120e9);
});

test("annual/YTD signs, mismatched periods, conflicting bridge, missing capex and future facts are not fabricated", () => {
  const data = accounting();
  const cash = data.facts["us-gaap"]!.NetCashProvidedByUsedInOperatingActivities!.units.USD!;
  cash.find(f => f.start === "2026-01-01" && f.end === "2026-06-30")!.val += 1e9;
  expect(wholeFieldAccounting(data, "2026-10-15").freeCashFlowTtm).toBeNull();
  const noCapex = accounting(); delete noCapex.facts["us-gaap"]!.PaymentsToAcquirePropertyPlantAndEquipment;
  expect(wholeFieldAccounting(noCapex, "2026-10-15").freeCashFlowTtm).toBeNull();
  const negative = accounting(); negative.facts["us-gaap"]!.PaymentsToAcquirePropertyPlantAndEquipment!.units.USD!.forEach(f => f.val = -Math.abs(f.val));
  expect(wholeFieldAccounting(negative, "2026-10-15").freeCashFlowTtm).toBeNull();
  const future = accounting(); Object.values(future.facts["us-gaap"]!).forEach(c => Object.values(c.units).flat().forEach(f => f.filed = "2027-01-01"));
  expect(wholeFieldAccounting(future, "2026-10-15").reportedQuarters).toBe(0);
  expect(wholeFieldTtmFlow(accounting(), ["NetCashProvidedByUsedInOperatingActivities"], "EUR", "2025-07-01", "2026-06-30", [], "2026-10-15").value).toBeNull();
});

test("fiscal 52/53-week quarters follow actual dates, not misleading fiscal labels", () => {
  const data = accounting();
  const periods = [["2024-07-01", "2024-09-30"], ["2024-10-01", "2024-12-31"], ["2025-01-01", "2025-03-31"], ["2025-04-01", "2025-06-30"], ["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"]];
  const shifted = [["2024-06-30", "2024-09-28"], ["2024-09-29", "2024-12-28"], ["2024-12-29", "2025-03-29"], ["2025-03-30", "2025-06-28"], ["2025-06-29", "2025-09-27"], ["2025-09-28", "2025-12-27"], ["2025-12-28", "2026-03-28"], ["2026-03-29", "2026-06-27"]];
  for (const concept of Object.values(data.facts["us-gaap"]!)) concept.units.USD = (concept.units.USD ?? []).flatMap(f => { const i = periods.findIndex(p => p[0] === f.start && p[1] === f.end); return i >= 0 ? [{ ...f, start: shifted[i]![0]!, end: shifted[i]![1]!, fy: 2040, fp: "FY" }] : []; });
  expect(wholeFieldAccounting(data, "2026-10-15")).toMatchObject({ reportedQuarters: 8, filingPeriodStart: "2025-06-29", filingPeriodEnd: "2026-06-27", freeCashFlowTtm: 128e9 });
});

test("retail 12/12/12/16-week fiscal quarters retain the long fourth quarter", () => {
  const data = accounting();
  const periods = [["2024-09-02", "2024-11-24"], ["2024-11-25", "2025-02-16"], ["2025-02-17", "2025-05-11"], ["2025-05-12", "2025-08-31"], ["2025-09-01", "2025-11-23"], ["2025-11-24", "2026-02-15"], ["2026-02-16", "2026-05-10"], ["2026-05-11", "2026-08-30"]];
  for (const [tag, amount] of [["Revenues", 100e9], ["OperatingIncomeLoss", 20e9], ["NetIncomeLoss", 10e9], ["NetCashProvidedByUsedInOperatingActivities", 40e9], ["PaymentsToAcquirePropertyPlantAndEquipment", 8e9]] as const) data.facts["us-gaap"]![tag] = { units: { USD: periods.map(([start, end]) => ({ start: start!, end: end!, val: amount, filed: "2026-10-01", form: "10-Q", accn: ACCESSION })) } };
  expect(wholeFieldAccounting(data, "2026-10-15")).toMatchObject({ reportedQuarters: 8, filingPeriodStart: "2025-09-01", filingPeriodEnd: "2026-08-30", freeCashFlowTtm: 128e9, revenueGrowthPct: 0 });
});

test("at least five quarters and exactly $20 billion pass; unknown is distinct from failed", () => {
  expect(wholeFieldGate(20e9, 5, 1)).toMatchObject({ status: "gated", reasons: [] });
  expect(wholeFieldGate(20e9 - 1, 8, 1).status).toBe("excluded");
  expect(wholeFieldGate(20e9, 4, 1).status).toBe("excluded");
  expect(wholeFieldGate(20e9, 5, 0).status).toBe("excluded");
  expect(wholeFieldGate(20e9, 5, null).status).toBe("gap");
  expect(wholeFieldGate(Infinity, 5, 1).status).toBe("gap");
  expect(wholeFieldGate(null, 4, null)).toMatchObject({ status: "excluded", reasons: ["fewer_than_five_reported_quarters", "market_value_unavailable", "ttm_free_cash_flow_unavailable"] });
});

test("banks, brokers and insurers are excluded from scoring without excluding ordinary property companies", () => {
  const facts=(tags:string[])=>tags.map(concept=>({concept,value:1,end:"2026-06-30",filed:"2026-08-01",accession:ACCESSION}));
  expect(financialExclusion("6022",facts(["Deposits","LoansAndLeasesReceivableNetReportedAmount"]))).toBe("bank_or_bank_holding_company");
  expect(financialExclusion("6712",facts(["Deposits","InterestExpenseDeposits"]))).toBe("bank_or_bank_holding_company");
  expect(financialExclusion("6211",facts(["PayablesToCustomers","ReceivablesFromBrokersDealersAndClearingOrganizations"]))).toBe("broker_or_securities_dealer");
  expect(financialExclusion("6311",facts(["LiabilityForFuturePolicyBenefits","PremiumsEarnedNet"]))).toBe("insurance");
  expect(financialExclusion("6798")).toBeNull();
  expect(financialExclusion("3571")).toBeNull();
  expect(financialExclusion(null)).toBeNull();
  for(const name of ["Synthetic miner (miner regression)","Synthetic crypto exchange (exchange regression)","Synthetic treasury company (treasury regression)"]) expect(financialExclusion("6199",facts(["DepositsAssetsNoncurrent"])),name).toBeNull();
  expect(financialExclusion("6022")).toBeNull();
});

test("four equal percentile ranks preserve ties and missing data without hidden reweighting", () => {
  expect(percentileRanks([1, 2, 2, 4, null])).toEqual([0, 50, 50, 100, null]);
  expect(percentileRanks([7, 7])).toEqual([50, 50]); expect(percentileRanks([7, null])).toEqual([50, null]);
  const row = { revenueGrowthPct: 1, freeCashFlowMarginPct: 1, freeCashFlowYieldPct: 1, drawdownPct: 1 };
  const ranks = rankWholeField([{ ...row, symbol: "B" }, { ...row, symbol: "A" }, { ...row, symbol: "MISSING", drawdownPct: null }]);
  expect(ranks.map(r => [r.symbol, r.rank, r.totalScore])).toEqual([["A", 1, 50], ["B", 1, 50], ["MISSING", null, null]]);
  expect(ranks[2]!.drawdownRank).toBeNull();
  expect(ranks[2]!.revenueGrowthRank).toBe(50);
});

test("reported claims liabilities and financial holding-company bank reporting prevent false negatives",()=>{
  const facts=(tags:string[])=>tags.map(concept=>({concept,value:1,end:"2026-06-30",filed:"2026-08-01",accession:ACCESSION}));
  for(const liability of ["LiabilityForClaimsAndClaimsAdjustmentExpense","LiabilityForUnpaidClaimsAndClaimsAdjustmentExpenseNet","ShortdurationInsuranceContractsLiabilityForUnpaidClaimsAndAllocatedClaimAdjustmentExpenseNet"])
    expect(financialExclusion("6331",facts([liability,"PremiumsEarnedNet"])) ).toBe("insurance");
  expect(financialExclusion("6324",facts(["LiabilityForClaimsAndClaimsAdjustmentExpense","PolicyholderBenefitsAndClaimsIncurredNet"]))).toBe("insurance");
  expect(financialExclusion("6211",facts(["Deposits","InterestExpenseDeposits"]))).toBe("bank_or_bank_holding_company");
  expect(financialExclusion("6282",facts(["LiabilityForFuturePolicyBenefits","PolicyholderBenefitsAndClaimsIncurredNet"]))).toBe("insurance");
  expect(financialExclusion("6331",facts(["LiabilityForFuturePolicyBenefits"]))).toBe("insurance");
  expect(financialExclusion("6211",facts(["ReceivablesFromCustomers","OtherPayablesToBrokerDealersAndClearingOrganizations"]))).toBe("broker_or_securities_dealer");
  expect(financialExclusion("6199",facts(["DepositsAssetsNoncurrent","InterestIncomeExpenseNonoperatingNet"]))).toBeNull();
});

test("primary outstanding class totals fix two-class gaps without adding issued or treasury shares",()=>{
  const d:EvidenceDocument={contexts:{a:{id:"a",cik:"900000001",end:"2026-06-30",dimensions:{"us-gaap:StatementClassOfStockAxis":"us-gaap:CommonClassAMember"}},b:{id:"b",cik:"900000001",end:"2026-06-30",dimensions:{"us-gaap:StatementClassOfStockAxis":"us-gaap:CommonClassBMember"}},c:{id:"c",cik:"900000001",end:"2026-06-30",dimensions:{"us-gaap:StatementClassOfStockAxis":"us-gaap:CommonClassCMember"}}},units:{shares:{kind:"product",numerator:[{namespace:"http://www.xbrl.org/2003/instance",name:"shares"}],denominator:[]}},facts:[]};
  d.facts=[{concept:"dei:EntityCommonStockSharesOutstanding",context:"a",unit:"shares",value:200,nil:false},{concept:"dei:EntityCommonStockSharesOutstanding",context:"b",unit:"shares",value:30,nil:false},{concept:"dei:EntityCommonStockSharesOutstanding",context:"c",unit:"shares",value:0,nil:false},{concept:"us-gaap:CommonStockSharesIssued",context:"a",unit:"shares",value:300,nil:false}];
  expect(primaryShareCounts(d,"https://www.sec.gov/synthetic","2026-08-01","10-Q")[0]).toMatchObject({count:230,classes:{"us-gaap:CommonClassAMember":200,"us-gaap:CommonClassBMember":30,"us-gaap:CommonClassCMember":0}});
  d.contexts.newA={...d.contexts.a!,id:"newA",end:"2026-07-31"};d.facts.push({concept:"dei:EntityCommonStockSharesOutstanding",context:"newA",unit:"shares",value:210,nil:false});
  expect(primaryShareCounts(d,"https://www.sec.gov/synthetic","2026-08-01","10-Q")[0]).toMatchObject({date:"2026-06-30",count:230});
  d.contexts.total={id:"total",cik:"900000001",end:"2026-06-30",dimensions:{}};d.facts.push({concept:"dei:EntityCommonStockSharesOutstanding",context:"total",unit:"shares",value:230,nil:false});
  expect(primaryShareCounts(d,"https://www.sec.gov/synthetic","2026-08-01","10-Q")[0]!.count).toBe(230);
});

test("same-filing restated share comparison removes split-mixed 400 percent growth and cap",()=>{
  const d:EvidenceDocument={contexts:{now:{id:"now",cik:"900000001",start:"2026-04-01",end:"2026-06-30",dimensions:{}},old:{id:"old",cik:"900000001",start:"2025-04-01",end:"2025-06-30",dimensions:{}}},units:{shares:{kind:"product",numerator:[{namespace:"http://www.xbrl.org/2003/instance",name:"shares"}],denominator:[]}},facts:[{concept:"us-gaap:WeightedAverageNumberOfSharesOutstandingBasic",context:"now",unit:"shares",value:995,nil:false},{concept:"us-gaap:WeightedAverageNumberOfSharesOutstandingBasic",context:"old",unit:"shares",value:1000,nil:false}]};
  const change=primaryShareChange(d,[]);expect(change.value).toBeCloseTo(-0.5);
  const data=accounting();data.facts.dei={EntityCommonStockSharesOutstanding:{units:{shares:[{end:"2025-11-01",val:200,filed:"2025-11-10",form:"10-Q",accn:ACCESSION}]}}};
  const a=wholeFieldAccounting(data,"2026-10-15",{count:{date:"2026-06-30",count:995,classes:{},filed:"2026-08-01",form:"10-Q",source:"https://www.sec.gov/synthetic",basis:"same filing post-split shares"},changePct:change.value,changeBasis:change.basis,source:"https://www.sec.gov/synthetic",filed:"2026-08-01",form:"10-Q",ordinaryPerListedUnit:1,conversionSource:null});
  expect(a.sharesOutstanding).toBe(995);expect(a.listedEquivalentShares).toBe(995);expect(a.shareCountChangePct).toBeCloseTo(-0.5);
  const future=wholeFieldAccounting(data,"2026-10-15",{count:{date:"2026-06-30",count:995,classes:{},filed:"2026-10-16",form:"10-Q",source:"https://www.sec.gov/synthetic",basis:"future filing"},changePct:change.value,changeBasis:change.basis,source:"https://www.sec.gov/synthetic",filed:"2026-10-16",form:"10-Q",ordinaryPerListedUnit:1,conversionSource:null});
  expect(future.sharesOutstanding).not.toBe(995);expect(future.shareCountChangePct).toBeNull();
});

test("dated foreign HTML explicitly uses outstanding A/B/C, not issued or treasury; ADR factors require words",()=>{
  const h="Balance Sheets as of December 31, 2025 and June 30, 2026. Shares issued (Class A: 300 and 400, respectively, Class B: 40 and 50, respectively); shares outstanding (Class A: 200 and 238, respectively, Class B: 33 and 34, respectively, and Class C: nil). Treasury shares 162.";
  expect(htmlOutstandingClasses(h,"https://www.sec.gov/synthetic","2026-08-12","6-K")).toMatchObject({date:"2026-06-30",count:272,classes:{A:238,B:34,C:0}});
  expect(htmlOutstandingClasses(h.replace("2026.","202<span>6</span>."),"https://www.sec.gov/synthetic","2026-08-12","6-K")?.count).toBe(272);
  expect(htmlOutstandingClasses(h.replace("shares outstanding","shares issued"),"x","2026-08-12","6-K")).toBeNull();
  expect(listedUnitRatio("Each ADR equals five ordinary shares.")).toBe(5);expect(listedUnitRatio("Each ADS represents five Common Shares.")).toBe(5);expect(listedUnitRatio("A depositary share is quoted in USD.")).toBeNull();
});

function prices(n = 270): Bar[] {
  const out: Bar[] = []; let date = new Date("2025-01-01T00:00:00Z");
  while (out.length < n) { const day = date.toISOString().slice(0, 10); if (![0, 6].includes(date.getUTCDay())) out.push({ date: day, close: out.length === 20 ? 200 : 100, high: out.length === 20 ? 210 : 110, low: 90, volume: 10, volumeComplete: true, complete: true, provenance: { source: "synthetic", session: "regular", currency: "USD", adjustment: "split-adjusted", volumeBasis: "observed synthetic volume" } }); date = new Date(date.getTime() + 864e5); }
  return out;
}
test("technicals require complete session windows and include 20/50/200 averages", () => {
  const bars = prices(), sessions = bars.map(b => b.date), through = sessions.at(-1)!;
  expect(wholeFieldTechnicals(bars, through, sessions)).toMatchObject({ drawdownPct: 50, distanceSma20Pct: 0, distanceSma50Pct: 0, distanceSma200Pct: 0, return20Pct: 0, return60Pct: 0, closingHighDate: bars[20]!.date });
  const gap = bars.filter((_, i) => i !== 21);
  expect(wholeFieldTechnicals(gap, through, sessions).drawdownPct).toBeNull();
  expect(wholeFieldTechnicals(gap, through, sessions).distanceSma200Pct).toBe(0);
  expect(wholeFieldTechnicals(bars.slice(-10), through, sessions).close).toBe(100);
  expect(wholeFieldTechnicals(bars.slice(-10), through, sessions).drawdownPct).toBeNull();
});

test("compact primary parsing skips unrelated large narratives without losing shares",()=>{
  const xml=instance(`<us-gaap:UnrelatedTextBlock contextRef="cover">${"x".repeat(520000)}</us-gaap:UnrelatedTextBlock>`);
  expect(()=>parseInstance(xml)).toThrow("SEC fact text limit");
  const compact=parseInstance(xml,{acceptFact:c=>c==="dei:EntityCommonStockSharesOutstanding"});
  expect(primaryShareCounts(compact,"https://www.sec.gov/synthetic","2026-08-01","10-Q")[0]!.count).toBe(1e9);
});

test("daily anchored VWAP uses typical prices and observed volumes, with earnings timing", () => {
  const bars = prices(4), sessions = bars.map(b => b.date);
  bars[1]!.high = 210; bars[1]!.low = 90; bars[1]!.close = 150; bars[1]!.volume = 30;
  expect(wholeFieldAnchoredVwap(bars, sessions.at(-1)!, sessions, sessions[1]!, "before-open").value).toBe(130);
  expect(wholeFieldAnchoredVwap(bars, sessions.at(-1)!, sessions, sessions[1]!, "after-close")).toMatchObject({ value: 100, anchorDate: sessions[1], startDate: sessions[2] });
  expect(wholeFieldAnchoredVwap(bars, sessions.at(-1)!, sessions, sessions[1]!, "unknown").reason).toBe("anchor_timing_unavailable");
  bars[2]!.volume = undefined;
  expect(wholeFieldAnchoredVwap(bars, sessions.at(-1)!, sessions, sessions[1]!, "session").reason).toBe("anchor_observed_ohlcv_unavailable");
  bars[2]!.volume = 10; bars[2]!.high = undefined;
  expect(wholeFieldAnchoredVwap(bars, sessions.at(-1)!, sessions, sessions[1]!, "session").value).toBeNull();
  expect(wholeFieldAnchoredVwap(bars.slice(1), sessions.at(-1)!, sessions, sessions[0]!, "session").reason).toBe("anchor_window_sessions_missing");
});

test("compact facts contain required concepts only and a public User-Agent cannot retain private identity", () => {
  const data = accounting(); data.facts["us-gaap"]!.UnneededPrivatePayload = { units: { USD: [{ val: 3, end: "2026-06-30", filed: "2026-08-01", form: "10-Q", accn: ACCESSION }] } };
  const compact = compactWholeFieldFacts(data, "2026-10-15");
  expect(compact.facts["us-gaap"]!.UnneededPrivatePayload).toBeUndefined();
  expect(compact.facts["us-gaap"]!.NetCashProvidedByUsedInOperatingActivities).toBeDefined();
  expect(publicSecUserAgent("oml-desk/1.2 Synthetic Person private@example.invalid")).toBe("oml-desk/1.2 (private market research; no public contact configured)");
  expect(publicSecUserAgent("Private Person private@example.invalid\r\nX-Owner: secret")).toBe("oml-desk/0.1 (private market research; no public contact configured)");
  const role = "sec-research@fixture.test", previous = config().sec;
  config().sec = { contact: role };
  try {
    expect(publicSecUserAgent(`oml-desk/1.2 Private Person private@example.invalid (${role})`)).toBe(`oml-desk/1.2 (private market research; ${role})`);
    for (const other of ["prefix" + role, role + ".example", role.replace("sec-research", "personal")])
      expect(publicSecUserAgent(other)).toBe("oml-desk/0.1 (private market research; no public contact configured)");
  } finally { config().sec = previous; }
});

test("whole-field run joins saved holdings, preserves gaps, writes complete outputs and reads without network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-whole-field-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/whole-field-probe.ts", dir], { cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR:dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "legacy"), SEC_USER_AGENT: "oml-desk/1.2 Synthetic Person private@private.test research@example.test" }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    const result = JSON.parse(output);
    expect(result).toMatchObject({ safeHeaders: true, noRawArchive: true, cachedFetches: 0, allColumns: true, heldJoined: true, foreignVisible: true, bankUnscored: true, brokerCalls: 0, mcpRegistered: true, mcpAllViews: true,datedEvidence:true,extremeChangesFlagged:true, earningsVwap: 100, earningsVwapStart: "2026-08-03", scoreCount: 1 });
    const csv = readFileSync(join(dir, "output", result.csv), "utf8");
    expect(csv.split("\n")[0]).toContain("distanceSma20Pct,distanceSma50Pct,distanceSma200Pct,highAnchoredVwap");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20000);

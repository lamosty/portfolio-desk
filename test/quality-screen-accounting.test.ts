import { expect, test } from "bun:test";
import { acceptedFcf, annualYtdFcf, comparativeAverageShares, disclosedSplits, reportedEquityEstimate, strictRatio } from "../src/calc/quality-screen";
import { accounting, primary, instance, source } from "./fixtures/quality-screen-data";
test("affirmative primary outstanding cap, average measure separate and generic ratios discarded", () => {
  const e = primary(), cap = reportedEquityEstimate(e, "SYNTH", 70, "2026-10-13");
  expect(cap).toMatchObject({ value: 70e9, count: 1e9, countDate: "2026-07-31", countAgeDays: 74 });
  expect(comparativeAverageShares(e).value).toBeCloseTo(-10);
  expect(strictRatio(cap, { value: 40e9 }).value).toBe(1.75);
  expect(strictRatio(cap, { value: 128e9 }).value).toBe(70 / 128);
});
test("confirmed split normalizes exactly once; reverse, restated and unknown cap suppress ratios", () => {
  const e = primary(undefined,"2026-10-01"); const s = { effectiveDate: "2026-09-01", newShares: 2, oldShares: 1, source };
  expect(reportedEquityEstimate(e, "SYNTH", 35, "2026-10-13", [s]).value).toBe(70e9);
  expect(reportedEquityEstimate(e, "SYNTH", 70, "2026-10-13", [{ ...s, alreadyRestated: true }]).value).toBe(70e9);
  expect(reportedEquityEstimate(e, "SYNTH", 210, "2026-10-13", [{ ...s, newShares: 1, oldShares: 3 }]).value).toBe(70e9);
  const unknown = reportedEquityEstimate(e, "OTHER", 70, "2026-10-13"); expect(strictRatio(unknown, { value: 40e9 }).value).toBeNull();
  const revised = primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">Shares and earnings per share were retrospectively revised for the split.</us-gaap:EarningsPerShareTextBlock>'));
  expect(comparativeAverageShares(revised).value).toBeCloseTo(-10);
});
test("literal compatible annual/YTD component bridge agrees with four quarters", () => {
  const b = annualYtdFcf(accounting(), "2026-06-30", "2026-10-13"); expect(b.value).toBe(128e9); expect(b).toMatchObject({ start: "2025-07-01", end: "2026-06-30" });
  expect(acceptedFcf({ value: 128e9 }, b).value).toBe(128e9);
  expect(acceptedFcf({ value: 1 }, b)).toEqual({ value: null, reason: "quarter_bridge_fcf_conflict" });
  expect(strictRatio({ value: 70e9 }, acceptedFcf({ value: 1 }, b)).value).toBeNull();
  expect(strictRatio({ value: 70e9 }, { value: -1 }).value).toBeNull();
});
test("missing/nonpositive software and negative PPE, amended/currency bridge stays unavailable", () => {
  const d = accounting(); d.facts['us-gaap']!.PaymentsToAcquirePropertyPlantAndEquipment!.units.USD = [];
  expect(annualYtdFcf(d, "2026-06-30", "2026-10-13").value).toBeNull();
  const n = accounting(); n.facts['us-gaap']!.PaymentsToAcquirePropertyPlantAndEquipment!.units.USD!.forEach(f => f.val = -1);
  expect(annualYtdFcf(n, "2026-06-30", "2026-10-13").value).toBeNull();
  const a = accounting(); a.facts['us-gaap']!.NetCashProvidedByUsedInOperatingActivities!.units.USD!.forEach(f => f.form = "10-Q/A");
  expect(annualYtdFcf(a, "2026-06-30", "2026-10-13").value).toBeNull();
});
test('primary disclosed split event before count is not double normalized, future unresolved known basis rejects',()=>{
 const past=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On June 24, 2026, the company effected a reverse stock split at a ratio of 1-for-3. Shares were retrospectively revised.</us-gaap:EarningsPerShareTextBlock>'));
 expect(disclosedSplits(past).splits[0]!.effectiveDate).toBe('2026-06-24');
 expect(reportedEquityEstimate(past,'SYNTH',70,'2026-10-13').value).toBe(70e9);
 const next=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On September 1, 2026, the company effected a stock split at a ratio of 2-for-1.</us-gaap:EarningsPerShareTextBlock>'),'2026-10-01');
 expect(reportedEquityEstimate(next,'SYNTH',35,'2026-10-13').value).toBe(70e9);
 const unknown=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On September 1, 2026, the company effected a stock split.</us-gaap:EarningsPerShareTextBlock>'),'2026-10-01');
 expect(reportedEquityEstimate(unknown,'SYNTH',70,'2026-10-13').value).toBeNull();
});
test('missing applicable software, restated cross-filing and negative derived spending bridge fail',()=>{
 const s=accounting();s.facts['us-gaap']!.PaymentsToDevelopSoftware={units:{USD:[{start:'2026-01-01',end:'2026-06-30',val:1,accn:'0900000001-26-000001',filed:'2026-08-01',form:'10-Q'}]}};
 expect(annualYtdFcf(s,'2026-06-30','2026-10-13').value).toBeNull();
 const d=accounting();const p=d.facts['us-gaap']!.PaymentsToAcquirePropertyPlantAndEquipment!.units.USD!;p.find(f=>f.start==='2025-01-01'&&f.end==='2025-12-31')!.val=0;
 expect(annualYtdFcf(d,'2026-06-30','2026-10-13').value).toBe(160e9);
 p.find(f=>f.start==='2026-01-01'&&f.end==='2026-06-30')!.val=0;
 expect(annualYtdFcf(d,'2026-06-30','2026-10-13').value).toBeNull();
 const a=accounting();a.facts['us-gaap']!.NetCashProvidedByUsedInOperatingActivities!.units.USD!.push({start:'2025-01-01',end:'2025-06-30',val:1,accn:'0900000001-25-000003',filed:'2025-08-01',form:'10-Q'});
 expect(annualYtdFcf(a,'2026-06-30','2026-10-13').value).toBeNull();
});
test('duplicate confirmed split records normalize once; contradictory same-date ratios are unknown',()=>{
 const s={effectiveDate:'2026-09-01',newShares:2,oldShares:1,source};
 expect(reportedEquityEstimate(primary(undefined,'2026-10-01'),'SYNTH',35,'2026-10-13',[s,s]).value).toBe(70e9);
 expect(reportedEquityEstimate(primary(undefined,'2026-10-01'),'SYNTH',35,'2026-10-13',[s,{...s,newShares:3}]).value).toBeNull();
});

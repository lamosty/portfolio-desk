import { expect, test } from "bun:test";
import { closingMeasures, qualifyPrice, absent, washoutGrowth } from "../src/calc/quality-screen";
import type { Bar } from "../src/data/bars";
const rows = (last = 80): Bar[] => Array.from({ length: 252 }, (_, i) => ({ date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), close: i === 251 ? last : 100, high: 10000, complete: true, provenance: { source: "synthetic", session: "regular", currency: "USD", adjustment: "splits" } }));
const calc = (b: Bar[]) => closingMeasures(b, b.at(-1)!.date, b.map(x => x.date));
test("IBKR to MarketData handoff preserves identical split-only closes; other bases and unknown sources fail", () => {
  const b = rows();
  for (const [i, bar] of b.entries()) bar.provenance = { ...bar.provenance!, source: i < 200 ? "ibkr-tws-historical-bars" : "marketdata-app", adjustment: "split-adjusted price; dividends unadjusted" };
  expect(calc(b)).toMatchObject({ close: 80, closingHigh: 100 });
  b[0]!.provenance!.adjustment = "dividend-adjusted";
  expect(calc(b)).toEqual({ reason: "closing_basis_conflict" });
  b[0]!.provenance!.adjustment = "unknown";
  expect(calc(b)).toEqual({ reason: "closing_basis_unverified" });
  b[0]!.provenance!.adjustment = "split-adjusted price; dividends unadjusted";
  b[0]!.provenance!.source = "unverified-collector";
  expect(calc(b)).toEqual({ reason: "closing_basis_conflict" });
});
test("washout flag uses inclusive unrounded 25% boundary, positive growth, and explicit missing evidence", () => {
  expect(washoutGrowth(75, 100, { value: 1 }).value).toBe(true);
  expect(washoutGrowth(75.000001, 100, { value: 1 }).value).toBe(false);
  expect(washoutGrowth(70, 100, { value: 0 }).value).toBe(false);
  expect(washoutGrowth(70, 100, { value: 0 }, 1).value).toBe(true);
  expect(washoutGrowth(70, 100, { value: -1 }).value).toBe(false);
  expect(washoutGrowth(70, 100, absent("missing_comparative"))).toEqual({ value: null, reason: "missing_comparative" });
});
test("literal 252 closing high ignores intraday high; exact window means", () => {
  const m = calc(rows()); expect(m).toMatchObject({ close: 80, closingHigh: 100, sma200: 99.9, sma50: 99.6 });
  expect(calc(rows().slice(1))).toEqual({ reason: "252_complete_current_closes_unavailable" });
});
test("raw inclusive price and strict cap/profit gates; rounding cannot qualify", () => {
  const m = calc(rows(85)); expect(qualifyPrice(m, { value: 30e9 + 1 }, { value: 1 }, {})).toBe("match");
  expect(qualifyPrice(m, { value: 30e9 }, { value: 1 }, {})).toBe("excluded");
  expect(qualifyPrice(m, { value: 31e9 }, { value: 0 }, {})).toBe("excluded");
  expect(qualifyPrice(calc(rows(85.00001)), { value: 31e9 }, { value: 1 }, { nearSma200Pct: 0 })).toBe("eligible");
  expect(qualifyPrice(m, absent("unknown"), { value: 1 }, {})).toBe("unknown");
});
test("missing session, partial close, foreign calendar and conflicting basis reject", () => {
  const b = rows(); b[0]!.complete = false; expect(calc(b)).toEqual({ reason: "closing_basis_unverified" });
  const c = rows(); c[0]!.provenance!.currency = "EUR"; expect(calc(c)).toEqual({ reason: "closing_basis_unverified" });
  const d = rows(); d[0]!.provenance!.adjustment = "none"; expect(calc(d)).toEqual({ reason: "closing_basis_conflict" });
  const e = rows(); expect(closingMeasures(e, e.at(-1)!.date, e.slice(1).map(b => b.date))).toEqual({ reason: "closing_window_sessions_missing" });
});
test('computed positive and negative SMA boundaries are inclusive; raw just-outside remains eligible',()=>{
 for(const [last,expected] of [[104,'match'],[96,'match'],[104.000001,'eligible'],[95.999999,'eligible']] as const){
  const b=rows(last);b[250]!.close=200-last;const m=calc(b);
  expect(m.sma200).toBe(100);expect(m.belowHighPct!).toBeLessThan(15);
  expect(qualifyPrice(m,{value:31e9},{value:1},{})).toBe(expected);
  expect(qualifyPrice(m,{value:30e9},{value:1},{})).toBe('excluded');
  expect(qualifyPrice(m,{value:31e9},{value:0},{})).toBe('excluded');
  expect(qualifyPrice(m,absent('unknown'),{value:1},{})).toBe('unknown');
 }
 const exact=calc(rows(100));expect(qualifyPrice(exact,{value:31e9},{value:1},{nearSma200Pct:0})).toBe('match');
 const outside=rows(104);outside[250]!.close=96;
 expect(qualifyPrice(calc(outside),{value:31e9},{value:1},{nearSma200Pct:2})).toBe('eligible');
});
test('computed closing-high boundaries match at default 15% and configured 20%; outside guards stay strict',()=>{
 for(const [high,last,threshold,expected] of [[104,88.4,15,'match'],[104,88.400001,15,'eligible'],[104,88.399999,15,'match'],[100,80,20,'match'],[100,80.000001,20,'eligible'],[100,79.999999,20,'match']] as const){
  const b=rows(last);b[0]!.close=high;const m=calc(b);
  expect(m.closingHigh).toBe(high);
  const args=threshold===15?{}:{minBelowHighPct:threshold};
  expect(qualifyPrice(m,{value:31e9},{value:1},args)).toBe(expected);
  expect(qualifyPrice(m,{value:31e9},{value:1},{...args,nearSma200Pct:0})).toBe(expected);
  expect(qualifyPrice(m,{value:30e9},{value:1},args)).toBe('excluded');
  expect(qualifyPrice(m,{value:31e9},{value:0},args)).toBe('excluded');
  expect(qualifyPrice(m,absent('unknown'),{value:1},args)).toBe('unknown');
 }
});
test('oldest close evicted exactly',()=>{
 const b=rows();b[0]!.close=999;const next={...b.at(-1)!,date:'2026-01-01',close:80};const full=[...b,next];
 expect(closingMeasures(full,next.date,full.map(b=>b.date))).toMatchObject({closingHigh:100,sma200:99.8});
});

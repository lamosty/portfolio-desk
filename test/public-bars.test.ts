import { expect, test } from "bun:test";
import { publicDailyRows, publicMinuteDailyRows } from "../src/data/public-bars";
const payload = () => ({ chart: { result: [{ meta: { symbol: "SYNTH", currency: "USD", exchangeTimezoneName: "America/New_York", instrumentType: "EQUITY" },
  timestamp: [Date.parse("2026-11-02T14:30:00Z") / 1000, Date.parse("2026-11-03T14:30:00Z") / 1000],
  indicators: { quote: [{ open: [100, 101], high: [103, 104], low: [99, 100], close: [102, 103], volume: [10, 20] }], adjclose: [{ adjclose: [50, 51] }] } }] } });
test("public daily repair uses raw quote OHLC and excludes an unsettled close", () => {
  expect(publicDailyRows(payload(), "SYNTH", "2026-11-02", "2026-11-03", "2026-11-03T20:00:00Z")).toEqual([
    { date: "2026-11-02", open: 100, high: 103, low: 99, close: 102, volume: 10 }]);
});
test("a wrong symbol, non-US venue or currency cannot repair US history", () => {
  for (const patch of [{ symbol: "OTHER" }, { currency: "EUR" }, { exchangeTimezoneName: "Europe/London" }, { instrumentType: "CRYPTOCURRENCY" }]) {
    const p = payload(); Object.assign(p.chart.result[0]!.meta, patch);
    expect(publicDailyRows(p, "SYNTH", "2026-11-02", "2026-11-03", "2026-11-03T23:00:00Z")).toEqual([]);
  }
});
test("invalid prices remain missing; duplicate dates are rejected", () => {
  const p = payload(); p.chart.result[0]!.indicators.quote[0]!.low[0] = 110;
  expect(publicDailyRows(p, "SYNTH", "2026-11-02", "2026-11-03", "2026-11-03T23:00:00Z").map(b => b.date)).toEqual(["2026-11-03"]);
  const duplicate = payload(); duplicate.chart.result[0]!.timestamp[1] = duplicate.chart.result[0]!.timestamp[0]!;
  expect(() => publicDailyRows(duplicate, "SYNTH", "2026-11-02", "2026-11-03", "2026-11-03T23:00:00Z")).toThrow("duplicate");
});

function minutePayload(date = "2026-11-03") {
  const p: any = payload(), r = p.chart.result[0];
  Object.assign(r.meta, { regularMarketTime: Date.parse(date + "T21:00:03Z") / 1000,
    regularMarketPrice: 101, regularMarketDayHigh: 103, regularMarketDayLow: 98, regularMarketVolume: 5000 });
  r.timestamp = Array.from({length:390}, (_,i) => Date.parse(date + "T14:30:00Z") / 1000 + i * 60);
  r.indicators.quote = [{ open: Array(390).fill(100), high: Array(390).fill(102), low: Array(390).fill(99), close: Array(390).fill(101) }];
  return p;
}
test("a final regular quote and observed opening minute complete a settled day without an after-hours price", () => {
  const p = minutePayload(), r = p.chart.result[0];
  r.timestamp.push(Date.parse("2026-11-03T21:00:00Z") / 1000);
  for (const key of ["open","high","low","close"]) r.indicators.quote[0][key].push(200);
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-03","2026-11-03","2026-11-03T23:00:00Z")).toEqual([
    {date:"2026-11-03",open:100,high:103,low:98,close:101,volume:5000}]);
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-03","2026-11-03","2026-11-03T20:00:00Z")).toEqual([]);
});
test("historical minute aggregation requires every regular minute and never invents volume", () => {
  const p = minutePayload("2026-11-02"), r = p.chart.result[0];
  r.meta.regularMarketTime = Date.parse("2026-11-03T21:00:03Z") / 1000;
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-02","2026-11-02","2026-11-03T23:00:00Z")).toEqual([
    {date:"2026-11-02",open:100,high:102,low:99,close:101}]);
  r.indicators.quote[0].close[30] = null;
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-02","2026-11-02","2026-11-03T23:00:00Z")).toEqual([]);
});
test("partial-minute evidence cannot borrow an undated, intraday, future or inconsistent quote", () => {
  for (const patch of [{regularMarketTime:undefined},{regularMarketTime:Date.parse("2026-11-03T20:59:00Z")/1000},
    {regularMarketTime:Date.parse("2026-11-03T22:00:00Z")/1000},
    {regularMarketTime:Date.parse("2026-11-04T21:00:00Z")/1000},{regularMarketTime:Date.parse("2026-11-02T21:00:00Z")/1000},
    {regularMarketDayHigh:100},{currency:"EUR"}]) {
    const p=minutePayload(),r=p.chart.result[0]; r.timestamp=r.timestamp.slice(0,2);Object.assign(r.meta,patch);
    expect(publicMinuteDailyRows(p,"SYNTH","2026-11-03","2026-11-03","2026-11-03T23:00:00Z")).toEqual([]);
  }
  const p=minutePayload(),r=p.chart.result[0];r.timestamp=r.timestamp.slice(1,3);
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-03","2026-11-03","2026-11-03T23:00:00Z")).toEqual([]);
  const duplicate=minutePayload();duplicate.chart.result[0].timestamp[1]=duplicate.chart.result[0].timestamp[0];
  expect(()=>publicMinuteDailyRows(duplicate,"SYNTH","2026-11-03","2026-11-03","2026-11-03T23:00:00Z")).toThrow("duplicate minutes");
});
test("minute aggregation uses the published early close and ignores its later timestamps", () => {
  const p=minutePayload("2026-11-27");
  p.chart.result[0].meta.regularMarketTime=Date.parse("2026-11-28T21:00:03Z")/1000;
  expect(publicMinuteDailyRows(p,"SYNTH","2026-11-27","2026-11-27","2026-11-28T23:00:00Z")).toEqual([
    {date:"2026-11-27",open:100,high:102,low:99,close:101}]);
});

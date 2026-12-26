import { expect, test } from "bun:test";
import { dailyReturns, RETURN_METHOD, returnInputs, type ReturnInput } from "../src/web/returns";
import { parseFlexWealth } from "../src/data/flex";
// @ts-expect-error Pure shared renderer.
import { performanceView } from "../web/js/site-view.js";
// @ts-expect-error Browser preferences, no build step.
import { returnSelection } from "../web/js/site-returns.js";
const dates = ["2026-09-30", "2026-10-01", "2026-10-02"];
const input = (nav = [100, 100, 100], rows: { date: string; amount: number }[] = []): ReturnInput => ({
  valuations: dates.map((date, i) => ({ date, nav: nav[i]!, currency: "EUR", settled: true })),
  flows: [{ from: dates[0]!, through: dates[2]!, available: true, transactionDetail: true, currency: "EUR", rows }],
  benchmark: dates.map((date, i) => ({ date, close: 100 + i })), fx: dates.map(date => ({ date, close: 1.1 })),
  sessions: dates, startDate: dates[0]!, through: dates[2]!, currency: "EUR",
});

test("a deposit is not an investment return and the following day links geometrically", () => {
  const result = dailyReturns(input([100, 1100, 1210], [{ date: dates[1]!, amount: 1000 }]));
  expect(result.history[1]?.portfolioPct).toBeCloseTo(0);
  expect(result.portfolioPct).toBeCloseTo(10);
  expect(result.note).toBe(RETURN_METHOD);
  expect(result.gaps).toEqual([]);
});

test("a large deposit on a down day leaves only the market loss", () => {
  const result = dailyReturns(input([100, 1095, 1095], [{ date: dates[1]!, amount: 1000 }]));
  expect(result.history[1]?.portfolioPct).toBeCloseTo(-5);
  expect(result.portfolioPct).toBeCloseTo(-5);
});

test("withdrawals, transfers, income and interest retain their correct meaning", () => {
  const withdrawal = dailyReturns(input([100, 60, 66], [{ date: dates[1]!, amount: -40 }]));
  expect(withdrawal.history[1]?.portfolioPct).toBeCloseTo(0);
  expect(withdrawal.portfolioPct).toBeCloseTo(10);
  const emptied = dailyReturns({ ...input([100, 0, 0], [{ date: dates[1]!, amount: -100 }]), through: dates[1]! });
  expect(emptied.portfolioPct).toBeCloseTo(0); expect(emptied.gaps).toEqual([]);
  const statement = parseFlexWealth(`<FlexStatement accountId="SYNTHETIC" fromDate="20260930" toDate="20261002"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="20261001" total="160"/><CashTransactions><CashTransaction dateTime="20261001;120000" type="Transfers" currency="EUR" amount="50"/><CashTransaction dateTime="20261001;120000" type="Dividends" currency="EUR" amount="5"/><CashTransaction dateTime="20261001;120000" type="Broker Interest Received" currency="EUR" amount="5"/></CashTransactions></FlexStatement>`)!;
  expect(statement.flows.available).toBe(true);
  expect(statement.flows.rows).toEqual([{ date: dates[1]!, amount: 50 }]);
  const result = dailyReturns({ ...input([100, 160, 160]), flows: [statement.flows] });
  expect(result.history[1]?.portfolioPct).toBeCloseTo(10);
});

test("a missing statement is a gap and later observations never bridge it silently", () => {
  const data = input([100, 110, 121]); data.valuations.splice(1, 1);
  const result = dailyReturns(data);
  expect(result.history.map(r => r.portfolioPct)).toEqual([0, null, null]);
  expect(result.gaps[0]?.date).toBe(dates[1]);
  expect(result.gaps[0]?.reason).toContain("statement missing");
  const noFlows = dailyReturns({ ...input(), flows: [] });
  expect(noFlows.history[1]?.portfolioPct).toBeNull();
  expect(noFlows.gaps[0]?.reason).toContain("not fully covered");
});

test("both lines use the same daily FX; a missing rate breaks both lines", () => {
  const data = input([100, 100, 100]); data.valuations.forEach(v => v.currency = "USD"); data.flows[0]!.currency = "USD";
  data.benchmark.forEach(v => v.close = 100); data.fx[1]!.close = 1.21;
  const eur = dailyReturns(data), usd = dailyReturns({ ...data, currency: "USD" });
  expect(eur.history[1]?.portfolioPct).toBeCloseTo((1.1 / 1.21 - 1) * 100);
  expect(eur.history[1]?.benchmarkPct).toBeCloseTo(eur.history[1]!.portfolioPct!);
  expect(usd.history[1]?.portfolioPct).toBeCloseTo(0);
  data.fx.splice(1, 1);
  const gap = dailyReturns(data);
  expect(gap.history[1]?.portfolioPct).toBeNull(); expect(gap.history[1]?.benchmarkPct).toBeNull();
  expect(gap.history[1]?.gap).toContain("rate missing");
  expect(gap.history[2]?.portfolioPct).toBeCloseTo(0);
});

test("daily statement values are retained and browser toggles default to euro since start", () => {
  const statement = parseFlexWealth(`<FlexStatement accountId="SYNTHETIC" fromDate="20260930" toDate="20261002"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="20260930" total="100"/><EquitySummaryByReportDateInBase reportDate="20261001" total="110"/><ConversionRate reportDate="20261001" fromCurrency="USD" toCurrency="EUR" rate="0.9"/><CashTransactions/></FlexStatement>`)!;
  expect(statement.dailyNav).toHaveLength(2);
  expect(returnInputs([], [statement]).valuations.map(v => v.nav)).toEqual([100, 110]);
  const baseline = dailyReturns(input()), dollar = { ...baseline, currency: "USD" };
  const p = { ...baseline, variants: { EUR: { start: baseline }, USD: { year: dollar } } };
  expect(returnSelection(p, { getItem: () => null }).currency).toBe("EUR");
  expect(returnSelection(p, { getItem: (k: string) => k.endsWith('currency') ? 'USD' : 'year' })).toMatchObject({ currency: "USD", selectedWindow: "year" });
  const html = String(performanceView(baseline));
  expect(html).toContain(RETURN_METHOD); expect(html).toContain("Euro");
  expect(html).not.toContain("Deposits not removed yet"); expect(html).not.toContain("exact");
});

test("a weekend flow without its own statement is a gap, never Monday money", () => {
  const data = input([100, 1100, 1100]);
  data.sessions = ["2026-10-02", "2026-10-05", "2026-10-06"];
  data.startDate = data.sessions[0]!; data.through = data.sessions[2]!;
  data.valuations.forEach((v, i) => v.date = data.sessions[i]!);
  data.benchmark.forEach((v, i) => v.date = data.sessions[i]!);
  data.fx.forEach((v, i) => v.date = data.sessions[i]!);
  data.flows[0] = { ...data.flows[0]!, from: data.sessions[0]!, through: data.sessions[2]!, rows: [{ date: "2026-10-04", amount: 1000 }] };
  const result=dailyReturns(data);
  expect(result.portfolioPct).toBeNull();
  expect(result.gaps.find(g=>g.date==='2026-10-04')?.reason).toContain('statement missing');
});

test("a Sunday deposit uses Sunday's reported value before Monday's investment gain", () => {
  const dates=['2026-10-02','2026-10-04','2026-10-05'];
  const data=input();
  data.sessions=[dates[0]!,dates[2]!];data.startDate=dates[0]!;data.through=dates[2]!;
  data.valuations=dates.map((date,i)=>({date,nav:[100,1100,1210][i]!,currency:'EUR',settled:true}));
  data.fx=dates.map(date=>({date,close:1.1}));
  data.benchmark=data.sessions.map(date=>({date,close:100}));
  data.flows=[{from:dates[0]!,through:dates[2]!,available:true,transactionDetail:true,currency:'EUR',rows:[{date:dates[1]!,amount:1000}]}];
  const result=dailyReturns(data);
  expect(result.history[1]?.date).toBe(dates[1]);
  expect(result.history[1]?.portfolioPct).toBeCloseTo(0);
  expect(result.portfolioPct).toBeCloseTo(10);
  expect(result.todayPct).toBeCloseTo(10);
  expect(result.todayChange).toEqual({ amount: 110, currency: 'EUR', date: dates[2]! });
  expect(result.history[1]?.benchmarkPct).toBeNull();
  expect(result.history[2]?.benchmarkPct).toBeCloseTo(0);
});

test("a rejected daily factor also leaves Today unavailable", () => {
  const result=dailyReturns({...input([100,500,500],[{date:'2026-10-01',amount:1000}]),through:'2026-10-01'});
  expect(result.portfolioPct).toBeNull();expect(result.todayPct).toBeNull();expect(result.todayChange).toBeNull();
  expect(result.gaps[0]?.reason).toContain('could not be calculated');
});

test("an invalid negative ending value cannot publish a positive return", () => {
  const result=dailyReturns({...input([100,-50,-50],[{date:'2026-10-01',amount:-200}]),through:'2026-10-01'});
  expect(result.portfolioPct).toBeNull();expect(result.todayPct).toBeNull();
  expect(result.gaps[0]?.reason).toContain('statement missing');
});

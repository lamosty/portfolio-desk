import "./fixtures/scoring-config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { config, type DeskConfig } from "../src/config";
import { closeReturns, driverDays, fitDrivers, portfolioSensitivities, mixReturn, periodReturn, splitLine, splitPeriod, type Close, type DriverDay } from "../src/calc/drivers";
import { accountDriverDays, accountDrivers, hiddenBet, stockSensitivities, twinSensitivities } from "../src/drivers";
import type { Bar } from "../src/data/bars";
import type { FlexWealth, WealthFlows } from "../src/data/flex";
import type { WealthPoint } from "../src/wealth";
import { expectedHistorySessions } from "../src/data/volume";

// Deterministic noise so the fits are reproducible.
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; }; }
const addDay = (d: string, n = 1) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
/** Real US sessions, so the account wiring's calendar agrees with the synthetic prices. */
const usDates = (from: string, count: number) => expectedHistorySessions([], "2027-12-31", from).slice(0, count);
const drivers = { deal: { from: "2027-07-06", baseline: "2027-07-02", through: "2027-09-30" } };

function synthetic(betas = { market: 1.2, tilt: 0.6, bitcoin: 0.3 }, noise = 0.004, n = 120, from = "2026-06-01") {
  const r = rng(7), dates = usDates(from, n + 1);
  let m = 100, q = 100, b = 100, y = 100;
  const spy: Close[] = [{ date: dates[0]!, close: m }], qqq: Close[] = [{ date: dates[0]!, close: q }], btc: Close[] = [{ date: dates[0]!, close: b }], stock: Close[] = [{ date: dates[0]!, close: y }];
  for (const date of dates.slice(1)) {
    const rm = r() * 0.03, rt = r() * 0.02, rb = r() * 0.08;
    m *= 1 + rm; q *= 1 + rm + rt; b *= 1 + rb;
    y *= 1 + betas.market * rm + betas.tilt * rt + betas.bitcoin * rb + r() * noise * 2;
    spy.push({ date, close: m }); qqq.push({ date, close: q }); btc.push({ date, close: b }); stock.push({ date, close: y });
  }
  return { dates, spy, qqq, btc, stock };
}

test("the fit recovers known sensitivities and reports how much the drivers explain", () => {
  const s = synthetic();
  const fit = fitDrivers(driverDays(closeReturns(s.stock), { market: s.spy, nasdaq: s.qqq, bitcoin: s.btc }))!;
  expect(fit.days).toBe(120);
  expect(fit.betas.market).toBeCloseTo(1.2, 1);
  expect(fit.betas.tilt).toBeCloseTo(0.6, 1);
  expect(fit.betas.bitcoin).toBeCloseTo(0.3, 1);
  expect(fit.r2).toBeGreaterThan(0.9);
  expect(fitDrivers(driverDays(closeReturns(s.stock.slice(0, 15)), { market: s.spy, nasdaq: s.qqq, bitcoin: s.btc }))).toBeUndefined();
});

test("a driver with no close inside an interval drops that day instead of reading as no move", () => {
  const s = synthetic(undefined, undefined, 30);
  const gappy = s.btc.filter(c => c.date !== s.dates[10]);
  const days = driverDays(closeReturns(s.stock), { market: s.spy, nasdaq: s.qqq, bitcoin: gappy });
  expect(days.length).toBe(28);
  expect(days.some(d => d.date === s.dates[11])).toBe(false);
  expect(days.some(d => d.date === s.dates[10])).toBe(false);
});

test("period points are sensitivity times the compounded driver move; the rest is picks and timing", () => {
  const day = (date: string, y: number, market: number, nasdaq: number, bitcoin: number): DriverDay => ({ date, y, market, tilt: nasdaq - market, bitcoin });
  const period = [day("2026-11-09", 0.02, 0.01, 0.02, -0.05), day("2026-11-10", -0.01, -0.005, -0.01, 0.02)];
  const fit = { betas: { market: 0.8, tilt: 0.5, bitcoin: 0.2 }, residualSd: 0.005, betaCov: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] };
  const s = splitPeriod(period, fit)!;
  const total = 1.02 * 0.99 - 1, mkt = 1.01 * 0.995 - 1, nas = 1.02 * 0.99 - 1, btc = 0.95 * 1.02 - 1;
  expect(s.totalPct).toBeCloseTo(total * 100, 1);
  expect(s.marketPts).toBeCloseTo(0.8 * mkt * 100, 1);
  expect(s.tiltPts).toBeCloseTo(0.5 * (nas - mkt) * 100, 1);
  expect(s.bitcoinPts).toBeCloseTo(0.2 * btc * 100, 1);
  expect(s.leftoverPts).toBeCloseTo((total - 0.8 * mkt - 0.5 * (nas - mkt) - 0.2 * btc) * 100, 1);
  // Noise only: 1.96 x 0.5% x sqrt(2 days).
  expect(s.marginPts).toBeCloseTo(1.96 * 0.5 * Math.SQRT2, 1);
  expect(s.leftoverClear).toBe(false);
  expect(splitLine(s)).toBe(`You +1.0%. Market +0.4, tech tilt +0.2, bitcoin −0.6, your picks and timing +1.0 (± 1.4, can't be told from zero).`);
  const sure = splitPeriod(period, { ...fit, residualSd: 0.0001 })!;
  expect(sure.leftoverClear).toBe(true);
  expect(splitLine(sure)).toEndWith("your picks and timing +1.0 (± 0.0).");
});

test("sensitivity uncertainty widens the margin when the drivers moved a lot", () => {
  const period: DriverDay[] = [{ date: "2026-11-09", y: -0.05, market: 0, tilt: 0, bitcoin: -0.2 }];
  const quiet = splitPeriod(period, { betas: { market: 1, tilt: 0, bitcoin: 0.2 }, residualSd: 0.005, betaCov: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] })!;
  const unsure = splitPeriod(period, { betas: { market: 1, tilt: 0, bitcoin: 0.2 }, residualSd: 0.005, betaCov: [[0, 0, 0], [0, 0, 0], [0, 0, 0.01]] })!;
  // Bitcoin −20% times a 0.1 standard error adds 2 points of standard error.
  expect(unsure.marginPts).toBeCloseTo(1.96 * Math.sqrt(0.25 + 4), 1);
  expect(quiet.marginPts).toBeLessThan(unsure.marginPts);
});

test("portfolio sensitivities are the weighted sum of holdings", () => {
  const p = portfolioSensitivities([{ weight: 0.5, betas: { market: 1, tilt: 0, bitcoin: 0 } }, { weight: 0.1, betas: { market: 0.6, tilt: -0.2, bitcoin: 1.5 } }]);
  expect(p.market).toBeCloseTo(0.56);
  expect(p.tilt).toBeCloseTo(-0.02);
  expect(p.bitcoin).toBeCloseTo(0.15);
});

// ----- account wiring -----

const flows: WealthFlows = { from: "2026-06-01", through: "2026-12-31", currency: "EUR", available: true, transactionDetail: true, rows: [] };
function account(betas = { market: 0.8, tilt: 0.5, bitcoin: 0.2 }, holiday?: string, from = "2026-06-01") {
  const s = synthetic(betas, 0.002, 130, from);
  const bars = (rows: Close[]): Bar[] => rows.map(c => ({ ...c }));
  const history = (symbol: string): Bar[] => symbol === "SPY" ? bars(s.spy) : symbol === "QQQ" ? bars(s.qqq) : symbol === "BTC" ? bars(s.btc) : [];
  // A euro account at a fixed rate, so euro and dollar driver moves are the same.
  const dates = [...s.dates];
  if (holiday) dates.splice(dates.findIndex(d => d > holiday), 0, holiday);
  const statements: FlexWealth[] = dates.map(date => ({ account: "SYNTHETIC", currency: "EUR", date, marks: [], fx: { EUR: 1, USD: 0.9 }, flows }));
  const nav = new Map(s.stock.map(c => [c.date, c.close]));
  const points: WealthPoint[] = [];
  for (const [i, date] of dates.entries()) {
    const prev = dates[i - 1];
    // On the holiday the account doesn't move; the next session carries the whole interval.
    const value = nav.get(date) ?? nav.get(prev!)!;
    const before = prev ? nav.get(prev) ?? nav.get(dates[i - 2]!)! : value;
    points.push({ date, observedAt: date, valuationDate: date, source: "flex_eod", accountKey: "k", currency: "EUR", nav: value, flows: [flows], returnBasis: "broker_reported",
      ...(prev ? { nativeReturn: { from: addDay(prev), through: date, twrPct: (value / before - 1) * 100, startingNav: before, endingNav: value } } : {}) });
  }
  return { s, history, statements, points };
}

test("account days come from broker returns; a statement on a US holiday folds into the next session", () => {
  const plain = account();
  const days = accountDriverDays(plain.points, plain.statements, plain.history);
  expect(days.length).toBe(130);
  const withHoliday = account(undefined, "2026-09-07");
  const folded = accountDriverDays(withHoliday.points, withHoliday.statements, withHoliday.history);
  expect(folded.length).toBe(130);
  expect(folded.some(d => d.date === "2026-09-07")).toBe(false);
  const after = folded.find(d => d.date === "2026-09-08")!;
  expect(after.y).toBeCloseTo(days.find(d => d.date === "2026-09-08")!.y, 10);
});

test("a broken broker return chain leaves that session out", () => {
  const a = account();
  const i = a.points.findIndex(p => p.date === "2026-10-14");
  a.points[i] = { ...a.points[i]!, nativeReturn: undefined };
  const days = accountDriverDays(a.points, a.statements, a.history);
  expect(days.some(d => d.date === "2026-10-14")).toBe(false);
  expect(days.some(d => d.date === "2026-10-15")).toBe(true);
});

test("the Sunday line splits the completed week and a fictional deal period", () => {
  const a = account(undefined, undefined, "2027-03-01");
  const last = a.s.dates.at(-1)!;
  expect(last >= "2027-08-06").toBe(true);
  const keep = (rows: WealthPoint[]) => rows.filter(p => p.date <= "2027-08-06");
  const r = accountDrivers(keep(a.points), a.statements, "2027-08-08T10:00:00Z", a.history, drivers);
  expect(r.notKnown).toEqual([]);
  expect(r.week!.from).toBe("2027-08-02");
  expect(r.week!.through).toBe("2027-08-06");
  expect(r.sinceDeal!.from).toBe("2027-07-06");
  const days = accountDriverDays(keep(a.points), a.statements, a.history);
  expect(r.sinceDeal).toEqual(splitPeriod(days.filter(d => d.date > drivers.deal.baseline && d.date <= drivers.deal.through), fitDrivers(days.slice(-63))!));
  expect(r.fit!.days).toBe(63);
  expect(r.fit!.sensitivities.market).toBeCloseTo(0.8, 1);
  expect(r.line).toStartWith("This week: You ");
  expect(r.line).toContain(" Since Jul 6: You ");
  expect(r.line).toMatch(/those three explain \d+% of its daily moves over the last 63 sessions\.$/);
  expect(r).not.toHaveProperty("sinceRestart");
});

test("a fictional restart adds its own split from the day after its baseline to the last return", () => {
  const a = account(undefined, undefined, "2027-03-01");
  const keep = a.points.filter(p => p.date <= "2027-08-06");
  const r = accountDrivers(keep, a.statements, "2027-08-08T10:00:00Z", a.history, { ...drivers, restart: { baseline: "2027-06-30" } });
  const days = accountDriverDays(keep, a.statements, a.history);
  expect(r.sinceRestart).toEqual(splitPeriod(days.filter(d => d.date > "2027-06-30"), fitDrivers(days.slice(-63))!));
  expect(r.line).toContain(" Since Jun 30: You ");
});

test("an unset deal omits its split and missing-history warnings", () => {
  const a = account();
  const points = a.points.filter(p => p.date <= "2026-11-13");
  const i = points.findIndex(p => p.date === "2026-10-28");
  points[i] = { ...points[i]!, nativeReturn: undefined };
  const r = accountDrivers(points, a.statements, "2026-11-15T10:00:00Z", a.history, {});
  expect(r).not.toHaveProperty("sinceDeal");
  expect(r.line).not.toContain("Since ");
  expect(r.notKnown).toEqual([]);
  expect(r.week).toBeDefined();
});

test("the deal label and end come from the configured dates", () => {
  const a = account();
  const r = accountDrivers(a.points, a.statements, "2026-11-15T10:00:00Z", a.history,
    { deal: { from: "2026-11-02", baseline: "2026-10-30", through: "2026-11-06" } });
  expect(r.sinceDeal).toMatchObject({ from: "2026-11-02", through: "2026-11-06" });
  expect(r.line).toContain("Since Nov 2: You ");
});

test("a week whose Friday return hasn't arrived, or a missing day, is not known rather than partial", () => {
  const a = account(undefined, undefined, "2027-03-01");
  const early = accountDrivers(a.points.filter(p => p.date <= "2027-08-05"), a.statements, "2027-08-08T10:00:00Z", a.history, drivers);
  expect(early.week).toBeUndefined();
  expect(early.line).toStartWith("This week: not known.");
  expect(early.sinceDeal).toBeDefined();
  const i = a.points.findIndex(p => p.date === "2027-07-20");
  a.points[i] = { ...a.points[i]!, nativeReturn: undefined };
  const gap = accountDrivers(a.points.filter(p => p.date <= "2027-08-06"), a.statements, "2027-08-08T10:00:00Z", a.history, drivers);
  expect(gap.sinceDeal).toBeUndefined();
  expect(gap.notKnown.join(" ")).toContain("2027-07-20");
  expect(gap.week).toBeDefined();
});

test("too little history gives no split", () => {
  const a = account();
  const r = accountDrivers(a.points.slice(0, 10), a.statements, "2026-11-15T10:00:00Z", a.history);
  expect(r.fit).toBeUndefined();
  expect(r.line).toContain("not known");
});

test("single names use only closes before the date; tracked funds are exact", () => {
  const s = synthetic({ market: 0.6, tilt: -0.1, bitcoin: 1.5 }, 0.003, 300);
  const cut = s.dates[200]!;
  // After the cut the stock turns into pure market; a look-ahead would show it.
  const stock: Bar[] = s.stock.map((c, i) => i <= 200 ? c : { date: c.date, close: s.stock[200]!.close * s.spy[i]!.close / s.spy[200]!.close });
  const history = (symbol: string): Bar[] => symbol === "SPY" ? s.spy : symbol === "QQQ" ? s.qqq : symbol === "BTC" ? s.btc : symbol === "FICX" ? stock : [];
  const r = stockSensitivities("FICX", addDay(cut), history)!;
  expect(r.through).toBe(cut);
  expect(r.sensitivities.bitcoin).toBeCloseTo(1.5, 1);
  expect(stockSensitivities("QQQ", cut, history)).toMatchObject({ sensitivities: { market: 1, tilt: 1, bitcoin: 0 }, twin: true });
  expect(stockSensitivities("NOPE", cut, history)).toBeUndefined();
});

test("generic USD driver funds keep exact factors; additional instruments require explicit configuration", () => {
  for (const symbol of ["SPY", "VOO", "IVV"]) expect(twinSensitivities(symbol)).toEqual({ market: 1, tilt: 0, bitcoin: 0 });
  for (const symbol of ["QQQ", "QQQM"]) expect(twinSensitivities(symbol)).toEqual({ market: 1, tilt: 1, bitcoin: 0 });
  for (const symbol of ["BTC", "IBIT"]) expect(twinSensitivities(symbol)).toEqual({ market: 0, tilt: 0, bitcoin: 1 });
  for (const symbol of ["ZZZA", "ZZZB", "ZZZC", "ZZZD"]) expect(twinSensitivities(symbol)).toBeUndefined();
  config().drivers = { instrumentFactors: {
    ZZZA: { market: 1, tilt: 0, bitcoin: 0 }, ZZZB: { market: 1, tilt: 1, bitcoin: 0 },
    ZZZC: { market: 0, tilt: 0, bitcoin: 1 }, ZZZD: { market: 0, tilt: 0, bitcoin: 1 },
  } };
  expect(stockSensitivities("zzza", "2026-09-30", () => [])).toMatchObject({ twin: true, sensitivities: { market: 1, tilt: 0, bitcoin: 0 } });
  expect(twinSensitivities("ZZZB")).toEqual({ market: 1, tilt: 1, bitcoin: 0 });
  for (const symbol of ["ZZZC", "ZZZD"]) expect(twinSensitivities(symbol)).toEqual({ market: 0, tilt: 0, bitcoin: 1 });
  expect(twinSensitivities("SPY")).toEqual({ market: 1, tilt: 0, bitcoin: 0 });
});

test("a buy's hidden bets: the portfolio's sensitivities before and after, with left-out holdings counted", () => {
  const s = synthetic({ market: 0.6, tilt: -0.1, bitcoin: 1.5 }, 0.003, 300);
  const history = (symbol: string): Bar[] => symbol === "SPY" ? s.spy : symbol === "QQQ" ? s.qqq : symbol === "BTC" || symbol === "ZZZB" ? s.btc : symbol === "FAKE" ? s.stock : [];
  config().drivers = { instrumentFactors: { ZZZC: { market: 1, tilt: 0, bitcoin: 0 } } };
  const option = "FICY 261218C00200000";
  const holdings = [
    { symbol: "ZZZC", assetClass: "STK", currency: "EUR", weightPct: 50 },
    { symbol: "ZZZB", assetClass: "STK", currency: "USD", weightPct: 10 },
    { symbol: option, assetClass: "OPT", currency: "USD", weightPct: 1 },
    { symbol: "ZZZA", assetClass: "STK", currency: "EUR", weightPct: 5 },
    { symbol: "GONE", assetClass: "STK", currency: "USD", weightPct: null },
  ];
  const today = s.dates.at(-1)!;
  const h = hiddenBet(holdings, { symbol: "FAKE", weightPct: 2 }, today, history);
  expect(h.before).toEqual({ market: 0.5, tilt: 0, bitcoin: 0.1 });
  expect(h.after).toMatchObject({ market: 0.51, bitcoin: 0.13 });
  expect(h.buy?.sensitivities.bitcoin).toBeCloseTo(1.5, 1);
  expect(h.leftOut.map(x => x.symbol)).toEqual([option, "ZZZA", "GONE"]);
  expect(h.leftOutPct).toBe(6);
  expect(h.line).toStartWith("Hidden bets, if paid from cash: bitcoin 0.10 to 0.13, ");
  expect(h.line).toContain("Reading incomplete: 6.0%");
  expect(h.leftOut.at(-1)).toMatchObject({ symbol: "GONE", weightPct: null, reason: "weight unknown" });
  expect(h.line).not.toContain("-0.00");
  const none = hiddenBet(holdings, { symbol: "NOPE", weightPct: 2 }, today, history);
  expect(none.buy).toBeUndefined();
  expect(none.after).toEqual(none.before);
  expect(none.line).toStartWith("Hidden bets: no reading for NOPE (under 60 days of history or missing driver closes); today the portfolio is 0.50 of the market, 0.00 of the tech tilt and 0.10 of bitcoin.");
});

test("returns require both session endpoints and allow only calendar-confirmed closures", () => {
  const rows = [{ date: "2026-11-24", close: 100 }, { date: "2026-11-25", close: 110 }];
  const series = { market: rows, nasdaq: rows, bitcoin: rows };
  const betas = { market: 0, tilt: 0, bitcoin: 1 };
  expect(mixReturn(betas, series, "2026-11-24", "2026-11-25")).toBeCloseTo(.1);
  expect(mixReturn(betas, series, "2026-11-24", "2026-11-26")).toBeCloseTo(.1);
  expect(mixReturn(betas, series, "2026-11-25", "2026-11-27")).toBeUndefined();
  expect(mixReturn(betas, series, "2026-11-23", "2026-11-25")).toBeUndefined();
  expect(periodReturn(rows, "2026-11-25", "2026-11-29")).toBeUndefined();
});

test("missing target and FX observations drop both adjacent fitted intervals", () => {
  const a = account();
  const date = a.points[10]!.date, next = a.points[11]!.date;
  const missingFx = a.statements.map(s => s.date === date ? { ...s, fx: {} } : s);
  const days = accountDriverDays(a.points, missingFx, a.history);
  expect(days).toHaveLength(128);
  expect(days.some(d => d.date === date || d.date === next)).toBe(false);
  const s = a.s;
  const missingTarget = driverDays(closeReturns(s.stock.filter(b => b.date !== date)), { market: s.spy, nasdaq: s.qqq, bitcoin: s.btc });
  expect(missingTarget).toHaveLength(128);
});

test("missing statements and conflicting adjacent NAVs never enter the account fit", () => {
  const a = account();
  const i = 10, date = a.points[i]!.date, next = a.points[i + 1]!.date;
  const points = a.points.filter(p => p.date !== date);
  const missing = accountDriverDays(points, a.statements.filter(s => s.date !== date), a.history);
  expect(missing.some(d => d.date === next)).toBe(false);
  for (const field of ["startingNav", "endingNav"] as const) {
    const broken = a.points.map((p, n) => n === i ? { ...p, nativeReturn: { ...p.nativeReturn!, [field]: p.nativeReturn![field] + 1 } } : p);
    expect(accountDriverDays(broken, a.statements, a.history).some(d => d.date === date)).toBe(false);
  }
});

test("account attribution rejects non-euro and changed currencies with a named reason", () => {
  const a = account();
  for (const mixed of [false, true]) {
    const points = a.points.map((p, i) => !mixed || i > 10 ? { ...p, currency: "USD" } : p);
    const statements = a.statements.map((s, i) => !mixed || i > 10 ? { ...s, currency: "USD" } : s);
    expect(accountDriverDays(points, statements, a.history)).toEqual([]);
    const out = accountDrivers(points, statements, "2026-11-15T12:00:00Z", a.history);
    expect(out.fit).toBeUndefined();
    expect(out.notKnown.join(" ")).toContain("USD");
  }
  expect(accountDrivers(a.points, a.statements.map(s => ({ ...s, currency: "GBP" })), undefined, a.history).line).toContain("GBP");
});

test("a stock fit more than three US sessions old is unavailable and disclosed", () => {
  const s = synthetic(undefined, undefined, 120);
  const last = s.dates.at(-1)!;
  const future = expectedHistorySessions([], "2027-12-31", last).filter(d => d > last);
  const history = (symbol: string) => symbol === "SPY" ? s.spy : symbol === "QQQ" ? s.qqq : symbol === "BTC" ? s.btc : s.stock;
  expect(stockSensitivities("OLD", future[3]!, history)).toBeDefined();
  expect(stockSensitivities("OLD", future[4]!, history)).toBeUndefined();
  const out = hiddenBet([{ symbol: "OLD", assetClass: "STK", currency: "USD", weightPct: 10 }], { symbol: "SPY", weightPct: 2 }, future[4]!, history);
  expect(out.leftOut[0]!.reason).toContain(last);
  expect(out.line).toContain(last);
  expect(out.before.market).toBe(0);
});

test("unknown holding weights remain explicit omissions", () => {
  const out = hiddenBet([{ symbol: "UNPRICED", assetClass: "STK", currency: "USD", weightPct: null }], { symbol: "SPY", weightPct: 2 }, "2026-11-16", () => []);
  expect(out.leftOut).toEqual([{ symbol: "UNPRICED", weightPct: null, reason: "weight unknown" }]);
  expect(out.line).toContain("incomplete");
  expect(out.line).toContain("UNPRICED: weight unknown");
});

test("exact observed endpoints outside the published calendar remain usable", () => {
  for (const dates of [["2025-12-29", "2025-12-30"], ["2029-01-02", "2029-01-03"]]) {
    const rows = dates.map((date, i) => ({ date, close: 100 + i * 10 }));
    const drivers = { market: rows, nasdaq: rows, bitcoin: rows };
    expect(periodReturn(rows, dates[0]!, dates[1]!)).toBeCloseTo(.1);
    const days = driverDays(closeReturns(rows), drivers);
    expect(days).toHaveLength(1);
    expect(days[0]!.market).toBeCloseTo(.1);
    expect(driverDays(closeReturns(rows), { ...drivers, bitcoin: rows.slice(1) })).toEqual([]);
    expect(driverDays(closeReturns(rows), { ...drivers, bitcoin: rows.slice(0, 1) })).toEqual([]);
  }
});

test("a complete year-end 2025 history still produces its stock fit", () => {
  const dates: string[] = [];
  for (let ms = Date.parse("2025-09-15"); ms <= Date.parse("2025-12-30"); ms += 864e5) {
    const day = new Date(ms), date = day.toISOString().slice(0, 10);
    if (![0, 6].includes(day.getUTCDay()) && !["2025-11-27", "2025-12-25"].includes(date)) dates.push(date);
  }
  const all: Record<string, Close[]> = { SPY: [], QQQ: [], BTC: [], SYN: [] };
  let market = 100, nasdaq = 100, bitcoin = 100, stock = 100;
  dates.forEach((date, i) => {
    if (i) {
      const m = Math.sin(i * .7) * .01, t = Math.cos(i * .43) * .008, b = Math.sin(i * .17) * .03;
      market *= 1 + m; nasdaq *= 1 + m + t; bitcoin *= 1 + b; stock *= 1 + .8 * m + .4 * t + .2 * b;
    }
    for (const [symbol, close] of Object.entries({ SPY: market, QQQ: nasdaq, BTC: bitcoin, SYN: stock })) all[symbol]!.push({ date, close });
  });
  const fit = stockSensitivities("SYN", "2025-12-31", symbol => all[symbol] ?? []);
  expect(fit).toBeDefined();
  expect(fit!.days).toBe(dates.length - 1);
  expect(fit!.sensitivities.market).toBeCloseTo(.8, 8);
});

let previousDrivers: DeskConfig["drivers"];
beforeEach(() => { previousDrivers = config().drivers; config().drivers = undefined; });
afterEach(() => { config().drivers = previousDrivers; });

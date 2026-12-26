import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macroWatchLines, morningWarning, type MacroPoint, type MacroWatchInputs } from "../src/morning-warning";
import { parseWatchFx, parseJapanYields, parseSwapOperations, runMacroWatch, type MacroFetchers } from "../scripts/macro-watch";
import { cdsView, type CdsName, type CdsView, type CdsWatch } from "../src/calc/cds";
import { CDS_OFF } from "../src/data/dtcc-cds";

const names: CdsName[] = [{ key: "ficx", name: "Fictional Cloud", match: /^FICTIONAL CLOUD CORP/ }, { key: "ficy", name: "Sample Data", match: /^SAMPLE DATA HOLDINGS INC/ }];
const watch: CdsWatch = { names, label: "Sample credit watch", about: "the credit of sample issuers", alertAboveBp: 400 };

const asOf = "2030-03-14";
const weeks = (last: string, values: number[]) => values.map((value, i) => ({ date: new Date(Date.parse(`${last}T00:00:00Z`) - (values.length - 1 - i) * 7 * 86_400_000).toISOString().slice(0, 10), value }));
const tokyo = (values: number[]): MacroPoint[] => values.map((value, i) => ({ date: `2030-03-${String(7 + i).padStart(2, "0")}`, value }));
/** Weekdays from one day to another, both included (the invented years have no holiday list). */
const weekdays = (from: string, to: string) => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t); if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
};
/** SOFR and IORB rows for the given days: the reserve rate at 4.15 and SOFR `bp` basis points away (per day or one for all). */
const rates = (days: string[], bp: number | ((day: string) => number)) => ({
  sofr: days.map(date => ({ date, value: Math.round((4.15 + (typeof bp === "number" ? bp : bp(date)) / 100) * 1e4) / 1e4 })),
  iorb: days.map(date => ({ date, value: 4.15 })),
});
const calm: MacroWatchInputs = {
  dollarIndex: [{ date: "2030-03-08", value: 121.4 }], euro: { date: asOf, value: 1.12 }, yen: { date: asOf, value: 150.2 },
  swapOperations: [{ counterparty: "Test Bank", settlementDate: "2030-03-13", maturityDate: "2030-03-20", amount: 120_000_000 }],
  swapLines: [{ date: "2030-03-12", value: 120 }], foreignTreasuries: weeks("2030-03-12", [2_600_000, 2_590_000, 2_585_000, 2_580_000, 2_570_000]),
  japan30y: tokyo([3.1, 3.12, 3.15, 3.13, 3.2, 3.25]),
  balanceSheet: weeks("2030-03-13", [7_000_000, 7_010_000, 7_000_000, 6_990_000, 7_000_000, 6_980_000]),
  treasuryAccount: weeks("2030-03-13", [800_000, 790_000, 810_000, 800_000, 820_000, 800_000]),
  reverseRepo: weeks("2030-03-13", [100, 90, 95, 100, 110, 100]),
  reserves: weeks("2030-03-13", [3_050_000, 3_000_000]),
  ...rates(weekdays("2030-02-18", asOf), -5),
};
const state = (lines: ReturnType<typeof macroWatchLines>) => Object.fromEntries(lines.map(l => [l.id, l.state]));
const line = (over: Partial<MacroWatchInputs>, id: string, day = asOf) => macroWatchLines({ ...calm, ...over }, day).find(l => l.id === id)!;

test("calm inputs keep all seven lines quiet", () => {
  expect(state(macroWatchLines(calm, asOf))).toEqual({ dollar: "quiet", "swap-lines": "quiet", "foreign-treasuries": "quiet", "japan-30y": "quiet",
    "net-liquidity": "quiet", "repo-reserve-gap": "quiet", reserves: "quiet" });
});

test("net liquidity crosses on a four-week drop of $200 billion or more, and reads as unavailable when stale", () => {
  const drop = (last: number) => ({ balanceSheet: weeks("2030-03-13", [7_000_000, 7_000_000, 7_000_000, 6_950_000, 6_900_000, last]),
    treasuryAccount: weeks("2030-03-13", Array(6).fill(800_000)), reverseRepo: weeks("2030-03-13", Array(6).fill(100)) });
  expect(line(drop(6_801_000), "net-liquidity").state).toBe("quiet");
  const hot = line(drop(6_800_000), "net-liquidity");
  expect(hot.state).toBe("crossed");
  expect(hot.text).toBe("Net liquidity: $5,900 billion on 2030-03-13, down $200 billion in four weeks.");
  expect(line({ balanceSheet: weeks("2030-02-20", [7_000_000, 6_000_000]) }, "net-liquidity").state).toBe("unavailable");
  expect(line({ reverseRepo: [] }, "net-liquidity").state).toBe("unavailable");
});

test("bank reserves cross below $2.8 trillion, and read as unavailable when stale", () => {
  expect(line({ reserves: [{ date: "2030-03-13", value: 2_800_000 }] }, "reserves").state).toBe("quiet");
  const hot = line({ reserves: [{ date: "2030-03-13", value: 2_790_000 }] }, "reserves");
  expect(hot.state).toBe("crossed"); expect(hot.text).toBe("Bank reserves: $2.79 trillion on 2030-03-13.");
  expect(line({ reserves: [{ date: "2030-02-20", value: 2_000_000 }] }, "reserves").state).toBe("unavailable");
});

test("the repo gap needs three straight counted business days at 5 basis points or more", () => {
  const days = weekdays("2030-02-18", asOf);
  expect(line(rates(days, d => d >= "2030-03-13" ? 5 : 0), "repo-reserve-gap").state).toBe("quiet");
  const hot = line(rates(days, d => d >= "2030-03-12" ? 5 : 0), "repo-reserve-gap");
  expect(hot.state).toBe("crossed");
  expect(hot.text).toContain("3 straight business days: 2030-03-12 (5), 2030-03-13 (5), 2030-03-14 (5)");
  expect(line(rates(days, d => d >= "2030-03-12" ? 4 : 0), "repo-reserve-gap").state).toBe("quiet");
  expect(line(rates(weekdays("2030-02-18", "2030-03-07"), 9), "repo-reserve-gap").state).toBe("unavailable");
  expect(line({ iorb: [] }, "repo-reserve-gap").state).toBe("unavailable");
  expect(line(rates(days, 0), "repo-reserve-gap").text).toContain("repo rate level with the reserve rate on 2030-03-14");
  expect(line(rates(days, -1), "repo-reserve-gap").text).toContain("repo rate 1 basis point below the reserve rate");
});

test("month-edge days are dropped: they neither count nor break a run, and a month-end spike alone stays quiet", () => {
  // March 2030 ends Thu 28, Fri 29; April starts Mon 1, Tue 2. The edges read 0 here and the run still counts across them.
  const across = rates(weekdays("2030-03-04", "2030-04-03"), d => ["2030-03-26", "2030-03-27", "2030-04-03"].includes(d) ? 6 : 0);
  const hot = line(across, "repo-reserve-gap", "2030-04-03");
  expect(hot.state).toBe("crossed");
  expect(hot.text).toContain("2030-03-26 (6), 2030-03-27 (6), 2030-04-03 (6)");
  // A spike on the last two days of March and the first two of April: four days at 20 basis points, none counted.
  const spike = rates(weekdays("2030-03-04", "2030-04-02"), d => d >= "2030-03-28" ? 20 : 0);
  expect(line(spike, "repo-reserve-gap", "2030-04-02").state).toBe("quiet");
  // Before April's data exists, the last two business days of March come from the calendar.
  expect(line(rates(weekdays("2030-03-04", "2030-03-29"), d => d >= "2030-03-27" ? 20 : 0), "repo-reserve-gap", "2030-03-29").state).toBe("quiet");
});

test("swap lines cross above $1 billion: $1.2 billion crosses and $0.8 billion stays quiet", () => {
  expect(line({ swapLines: [{ date: "2030-03-12", value: 1_200 }] }, "swap-lines").state).toBe("crossed");
  expect(line({ swapLines: [{ date: "2030-03-12", value: 800 }] }, "swap-lines").state).toBe("quiet");
  expect(line({ swapOperations: [{ counterparty: "Test Bank", settlementDate: "2030-03-10", maturityDate: "2030-03-20", amount: 1_200_000_000 }] }, "swap-lines").state).toBe("crossed");
});

test("each line crosses on its own threshold, including the daily dollar stand-ins", () => {
  const cases: [MacroWatchInputs, string][] = [
    [{ dollarIndex: [{ date: "2030-03-08", value: 128.2 }] }, "dollar"], [{ euro: { date: asOf, value: 1.049 } }, "dollar"], [{ yen: { date: asOf, value: 162.4 } }, "dollar"],
    [{ swapOperations: [{ counterparty: "Test Bank", settlementDate: "2030-03-10", maturityDate: "2030-06-02", amount: 10_500_000_000 }] }, "swap-lines"],
    [{ swapLines: [{ date: "2030-03-12", value: 10_001 }] }, "swap-lines"],
    [{ foreignTreasuries: weeks("2030-03-12", [2_600_000, 2_580_000, 2_570_000, 2_560_000, 2_550_000]) }, "foreign-treasuries"],
    [{ japan30y: tokyo([3.1, 3.12, 3.15, 3.2, 3.3, 3.4]) }, "japan-30y"],
  ];
  for (const [change, id] of cases) {
    const lines = macroWatchLines({ ...calm, ...change }, asOf);
    expect(lines.filter(l => l.state === "crossed").map(l => l.id as string)).toEqual([id]);
  }
  expect(macroWatchLines({ ...calm, japan30y: tokyo([3.1, 3.12, 3.15, 3.2, 3.3, 3.4]) }, asOf)[3]!.text).toContain("up 0.30 points in five trading days");
});

test("matured or unsettled swaps do not count, and stale or missing data reads as unavailable, never quiet", () => {
  const ops = [{ counterparty: "Test Bank", settlementDate: "2030-03-15", maturityDate: "2030-03-22", amount: 50e9 }, { counterparty: "Test Bank", settlementDate: "2030-03-01", maturityDate: asOf, amount: 50e9 }];
  expect(macroWatchLines({ ...calm, swapOperations: ops }, asOf)[1]!.state).toBe("quiet");
  const stale = macroWatchLines({ dollarIndex: [{ date: "2030-02-20", value: 130 }], euro: { date: "2030-03-07", value: 1.0 }, swapLines: [{ date: "2030-02-20", value: 20_000 }],
    foreignTreasuries: [{ date: "2030-03-12", value: 2_000_000 }], japan30y: tokyo([3, 3.5]) }, asOf);
  expect(stale.map(l => l.state)).toEqual(Array(7).fill("unavailable"));
});

test("the owner's six-row morning table and its switch are unchanged by the new lines", () => {
  const before = morningWarning(new Map(), asOf);
  expect(before.rows).toHaveLength(6);
  expect(before.renderedTable).not.toContain("dollar");
});

function fetchers(over: Partial<MacroWatchInputs> = {}, broken: string[] = []): MacroFetchers & { calls: string[] } {
  const got = { ...calm, ...over }, calls: string[] = [];
  const fail = (what: string) => { if (broken.includes(what)) throw new Error(`${what} refused`); };
  return { calls,
    creditSwaps: async () => cdsView([{ key: "ficx", date: asOf, spreadBp: 300, trades: 1, maturity: "2034-12-20", coupon: 0.01 }],
      [{ key: "ficx", name: "Fictional Cloud" }], asOf, asOf),
    fred: async id => {
      calls.push(id); fail(id);
      const byId: Record<string, MacroPoint[] | undefined> = { DTWEXBGS: got.dollarIndex, SWPT: got.swapLines, WMTSECL1: got.foreignTreasuries, WALCL: got.balanceSheet,
        WTREGEN: got.treasuryAccount, RRPONTSYD: got.reverseRepo, WRESBAL: got.reserves, SOFR: got.sofr, IORB: got.iorb };
      if (!(id in byId)) throw new Error(`unexpected FRED id ${id}`);
      return byId[id]!;
    },
    yahoo: async symbol => { calls.push(symbol); fail(symbol); return symbol === "EURUSD=X" ? got.euro! : got.yen!; },
    swapOperations: async () => { calls.push("nyfed"); fail("nyfed"); return got.swapOperations!; },
    japan30y: async history => { calls.push(history ? "mof-history" : "mof"); fail("mof"); return got.japan30y!; },
  };
}
async function withRoot(work: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "desk-macro-watch-"));
  try { await work(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const signal = () => new AbortController().signal;

test("a crossing reaches the lead once per episode and re-arms only after the line is quiet again", () => withRoot(async root => {
  const sent: string[] = [], failures: string[] = [];
  const run = (over: Partial<MacroWatchInputs>, now = `${asOf}T07:10:00Z`) => runMacroWatch({ root, now, signal: signal(), fetch: fetchers(over),
    send: async text => { sent.push(text); return "accepted"; }, failure: async text => { failures.push(text); return "accepted"; } });
  await run({});
  expect(sent).toHaveLength(0);
  const hot = { yen: { date: asOf, value: 163.1 } };
  expect((await run(hot)).told).toEqual(["dollar"]);
  expect(sent[0]).toContain("163.1 yen per dollar"); expect(sent[0]).toContain("The other lines now:");
  await run(hot, `${asOf}T17:10:00Z`);
  await run({ ...hot, yen: undefined as never, euro: undefined as never, dollarIndex: [] });
  expect(sent).toHaveLength(1);
  await run({});
  await run(hot);
  expect(sent).toHaveLength(2); expect(failures).toHaveLength(0);
}));

test("a liquidity crossing reaches the lead once, re-arms after quiet, and a failed read leaves the line unavailable", () => withRoot(async root => {
  const sent: string[] = [], failures: string[] = [];
  const run = (over: Partial<MacroWatchInputs>, broken: string[] = []) => runMacroWatch({ root, now: `${asOf}T07:10:00Z`, signal: signal(), fetch: fetchers(over, broken),
    send: async text => { sent.push(text); return "accepted"; }, failure: async text => { failures.push(text); return "accepted"; } });
  const low = { reserves: [{ date: "2030-03-13", value: 2_700_000 }] };
  expect((await run(low)).told).toEqual(["reserves"]);
  expect(sent[0]).toContain("Macro watch: one line crossed."); expect(sent[0]).toContain("Bank reserves: $2.70 trillion on 2030-03-13.");
  await run(low);
  const blind = await run(low, ["WRESBAL"]);
  expect(blind.lines.find(l => l.id === "reserves")!.state).toBe("unavailable"); expect(blind.errors[0]).toContain("bank-reserves");
  await run(low);
  expect(sent).toHaveLength(1);
  await run({}); await run(low);
  expect(sent).toHaveLength(2);
  for (const id of ["SOFR", "IORB"]) expect((await run({}, [id])).lines.find(l => l.id === "repo-reserve-gap")!.state).toBe("unavailable");
  expect((await run({}, ["WTREGEN"])).errors[0]).toContain("net-liquidity");
  expect(failures).toHaveLength(0);
}));

test("a refused crossing notice is tried again next run; an uncertain one is not",() => withRoot(async root => {
  const results = ["failed", "accepted"] as const; let i = 0, sends = 0;
  const run = (answer?: "uncertain") => runMacroWatch({ root, now: `${asOf}T07:10:00Z`, signal: signal(), fetch: fetchers({ euro: { date: asOf, value: 1.04 } }),
    send: async () => { sends++; return answer ?? results[i++]!; }, failure: async () => "accepted" });
  await run(); await run(); await run();
  expect(sends).toBe(2);
  await withRoot(async other => {
    let n = 0;
    for (let k = 0; k < 2; k++) await runMacroWatch({ root: other, now: `${asOf}T07:10:00Z`, signal: signal(), fetch: fetchers({ euro: { date: asOf, value: 1.04 } }),
      send: async () => { n++; return "uncertain"; }, failure: async () => "accepted" });
    expect(n).toBe(1);
  });
}));

test("FX admits the quoted yen pair, rejects unrelated, malformed and future rates", () => {
  const now = Date.parse("2030-03-14T07:10:00Z");
  const yen = { symbol: "USDJPY=X", currency: "JPY", regularMarketPrice: 155, regularMarketTime: now / 1000 };
  const parse = (data: unknown) => parseWatchFx("JPY=X", data, now);
  expect(parse(yen)).toEqual({ date: "2030-03-14", value: 155 });
  expect(parse({ ...yen, symbol: "JPY=X" })).toEqual(parse(yen));
  expect(parseWatchFx("EURUSD=X", { ...yen, symbol: "EURUSD=X", currency: "USD", regularMarketPrice: 1.1 }, now).value).toBe(1.1);
  for (const bad of [{ symbol: "EURJPY=X" }, { currency: "USD" }, { regularMarketPrice: Infinity },
    { regularMarketPrice: "155" }, { regularMarketPrice: 0 }, { regularMarketTime: now / 1000 + 1 },
    { regularMarketTime: String(now / 1000) }, { regularMarketTime: NaN }])
    expect(() => parse({ ...yen, ...bad })).toThrow("invalid");
});

test("source and line have distinct problem thresholds and recover independently", () => withRoot(async root => {
  const failures: string[] = [];
  const run = (broken: string[]) => runMacroWatch({ root, now: `${asOf}T07:10:00Z`, signal: signal(), fetch: fetchers({}, broken),
    send: async () => "accepted", failure: async text => { failures.push(text); return "accepted"; } });
  for (let k = 0; k < 2; k++) await run(["nyfed"]);
  expect(failures).toHaveLength(0);
  await run(["nyfed"]);
  expect(failures).toHaveLength(1); expect(failures[0]).toContain("swap-operations source failed on 3 runs in a row");
  await run(["nyfed"]); await run(["nyfed"]);
  expect(failures).toHaveLength(2); expect(failures[1]).toContain("swap-lines line had no current data on 4 runs");
  await run([]); for (let k = 0; k < 3; k++) await run(["nyfed"]);
  expect(failures).toHaveLength(3); expect(failures[2]).toContain("swap-operations source failed");
  expect(JSON.parse(readFileSync(join(root, "macro-watch-state.json"), "utf8")).sourceFailures["swap-operations"]).toBe(3);
}));

test("invalid credit settings cannot block independent readings", () => withRoot(async root => {
  const { scheduledCredit } = await import("../scripts/macro-watch");
  const selection = scheduledCredit(() => { throw new Error("invalid settings"); });
  expect(selection.issue).toContain("DTCC");
  const f = fetchers({ dollarIndex: [{ date: asOf, value: 129 }] });
  let calls = 0;
  f.creditSwaps = async () => { calls++; throw new Error("unexpected credit read"); };
  const out = await runMacroWatch({ root, now: asOf + "T07:10:00Z", fetch: f, signal: signal(), credit: selection.credit,
    send: async () => "accepted", failure: async () => "accepted" });
  expect(calls).toBe(0);
  expect(out.told).toEqual(["dollar"]);
  expect(f.calls).toContain("nyfed");
}));

test("the full yield history is read only when the saved rows cannot bridge a new month", () => withRoot(async root => {
  const firstOfMonth = [{ date: "2030-03-13", value: 3.2 }, { date: "2030-03-14", value: 3.22 }];
  const opts = (f: ReturnType<typeof fetchers>) => ({ root, now: `${asOf}T07:10:00Z`, signal: signal(), fetch: f, send: async () => "accepted" as const, failure: async () => "accepted" as const });
  const cold = fetchers({ japan30y: firstOfMonth });
  await runMacroWatch(opts(cold));
  expect(cold.calls.filter(c => c.startsWith("mof"))).toEqual(["mof", "mof-history"]);
  const warm = fetchers();
  await runMacroWatch(opts(warm));
  const again = fetchers({ japan30y: firstOfMonth });
  await runMacroWatch(opts(again));
  expect(again.calls.filter(c => c.startsWith("mof"))).toEqual(["mof"]);
}));

test("parsers read the finance ministry file and the New York Fed response, and refuse other shapes", () => {
  const csv = "Interest Rate (March 2030),,,(Unit : %)\nDate,1Y,10Y,30Y,40Y\n2030/3/1,1.6,2.8,3.9,4.0\n2030/3/4,1.6,2.8,-,4.0\n2030/3/5,1.6,2.8,3.95,4.0\n,,,,\n\"note\",,,,\n";
  expect(parseJapanYields(csv)).toEqual([{ date: "2030-03-01", value: 3.9 }, { date: "2030-03-05", value: 3.95 }]);
  expect(() => parseJapanYields("Date,1Y\n2030/3/1,1.6\n")).toThrow();
  expect(parseSwapOperations({ fxSwaps: { operations: [{ counterparty: "Test Bank", settlementDate: "2030-03-13", maturityDate: "2030-03-20", amount: 5000000.0, termInDays: 7 }] } }))
    .toEqual([{ counterparty: "Test Bank", settlementDate: "2030-03-13", maturityDate: "2030-03-20", amount: 5_000_000 }]);
  expect(() => parseSwapOperations({ fxSwaps: {} })).toThrow();
});

test("credit crossings have their own delivery and hysteresis, with the dollar notice unchanged", () => withRoot(async root => {
  const sent: string[] = [];
  const credit = (spreadBp: number): CdsView => cdsView([
    { key: "ficx", date: asOf, spreadBp, trades: 2, maturity: "2034-12-20", coupon: 0.01 },
    { key: "ficx", date: "2030-02-14", spreadBp: 350, trades: 1, maturity: "2034-12-20", coupon: 0.01 },
    { key: "ficy", date: asOf, spreadBp: 900, trades: 1, maturity: "2034-12-20", coupon: 0.05 },
  ], names, asOf, asOf);
  const run = (value: number | null, hotDollar = true) => {
    const f = fetchers(hotDollar ? { yen: { date: asOf, value: 163.1 } } : {});
    f.creditSwaps = async () => value === null ? { unavailable: "No current trade" } : credit(value);
    return runMacroWatch({ root, now: `${asOf}T17:10:00Z`, signal: signal(), fetch: f, credit: watch,
      send: async text => { sent.push(text); return "accepted"; }, failure: async () => "accepted" });
  };
  const first = await run(412);
  expect(first.told).toEqual(["dollar", "ficx-cds"]);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("Macro watch: one line crossed.");
  expect(sent[0]).not.toContain("Fictional Cloud"); expect(sent[0]).not.toContain("credit");
  expect(sent[1]).toContain("Sample credit watch: Fictional Cloud's five-year credit swap is 412 basis points");
  expect(sent[1]).toContain("20 trading days ago it was 350"); expect(sent[1]).toContain("Sample Data: 900");
  await run(412); await run(390); await run(null); await run(390);
  expect(sent).toHaveLength(2);
  const saved = JSON.parse(readFileSync(join(root, "macro-watch-state.json"), "utf8"));
  expect(saved.lines["ficx-cds"].crossed).toBe(true); expect(saved.lines["ficx-cds"].told).toBeTruthy();
  await run(375); await run(390);
  expect(sent).toHaveLength(2);
  await run(410);
  expect(sent).toHaveLength(3); expect(sent[2]).toContain("Sample credit watch");
}));

test("a failed DTCC refresh uses source failure and line-gap bookkeeping", () => withRoot(async root => {
  const f = fetchers(), problems: string[] = [];
  f.creditSwaps = async () => { throw new Error("DTCC unavailable"); };
  for (let i = 0; i < 4; i++) await runMacroWatch({ root, now: `${asOf}T17:10:00Z`, signal: signal(), fetch: f, credit: watch,
    send: async () => "accepted", failure: async text => { problems.push(text); return "accepted"; } });
  expect(problems).toHaveLength(2);
  expect(problems[0]).toContain("dtcc-credit-swaps source failed on 3 runs");
  expect(problems[1]).toContain("ficx-cds line had no current data on 4 runs");
}));

test("with no credit-swap names the watch leaves the credit line out, asks DTCC nothing and says so", () => withRoot(async root => {
  let asked = 0;
  const f = fetchers();
  f.creditSwaps = async () => { asked++; throw new Error("must not be called"); };
  for (const credit of [undefined, { ...watch, names: [] }]) {
    const result = await runMacroWatch({ root, now: `${asOf}T17:10:00Z`, signal: signal(), fetch: f, credit,
      send: async () => "accepted", failure: async () => "accepted" });
    expect(result.lines.map(l => l.id)).toEqual(["dollar", "swap-lines", "foreign-treasuries", "japan-30y", "net-liquidity", "repo-reserve-gap", "reserves"]);
    expect(result).toHaveProperty("creditSwaps", CDS_OFF);
    expect(result.errors).toEqual([]);
  }
  expect(asked).toBe(0);
}));

test("an opted-out credit watch cannot report an inherited outage or forget an active crossing", () => withRoot(async root => {
  const problems: string[] = [], notices: string[] = [];
  let starts = 0;
  const read = () => readFileSync(join(root, "macro-watch-state.json"), "utf8");
  const poll = (mode: "hot" | "gap" | "off" | "other", dryRun = false) => {
    const f = fetchers();
    const credit = mode === "off" ? { ...watch, names: [] } : mode === "other" ? { ...watch, names: names.slice(1) } : watch;
    f.creditSwaps = async () => {
      starts++;
      if (mode === "gap" || mode === "off") throw new Error("DTCC unavailable");
      return cdsView([{ key: "ficx", date: asOf, spreadBp: 425, trades: 2, maturity: "2034-12-20", coupon: 0.01 }], names, asOf, asOf);
    };
    return runMacroWatch({ root, now: asOf + "T17:10:00Z", signal: signal(), fetch: f, credit, dryRun,
      send: async text => { notices.push(text); return "accepted"; },
      failure: async text => { problems.push(text); return "failed"; } });
  };
  await poll("hot");
  for (let i = 0; i < 4; i++) await poll("gap");
  expect(starts).toBe(5);
  expect(problems).toHaveLength(2);
  expect(problems[1]).toContain("ficx-cds");
  const before = read();
  await poll("off", true);
  expect(read()).toBe(before);
  expect((await poll("off")).creditSwaps).toBe(CDS_OFF);
  expect(starts).toBe(5);
  expect(problems).toHaveLength(2);
  const state = JSON.parse(read());
  expect(state.sourceFailures["dtcc-credit-swaps"]).toBe(0);
  expect(state.lineGaps["ficx-cds"]).toBe(0);
  expect(state.lines["ficx-cds"].told).toBeTruthy();
  await poll("gap");
  expect(problems).toHaveLength(2);
  await poll("hot");
  expect(notices).toHaveLength(1);
  for (let i = 0; i < 4; i++) await poll("gap");
  const count = problems.length;
  await poll("other");
  expect(problems).toHaveLength(count);
  expect(JSON.parse(read()).lineGaps["ficx-cds"]).toBe(0);
}));

test("a missing FX quote preserves a reported crossing, while excluded FX is omitted from every threshold and source", () => withRoot(async root => {
  const calls: string[] = [], sent: string[] = [], problems: string[] = [];
  const run = async (value: number, yahooEnabled: boolean, missing: string[] = []) => {
    const f = fetchers({ dollarIndex: [{ date: asOf, value }] }, missing);
    const result = await runMacroWatch({ root, now: asOf + "T07:10:00Z", yahooEnabled, signal: signal(), fetch: f,
      send: async text => { sent.push(text); return "accepted"; },
      failure: async text => { problems.push(text); return "accepted"; } });
    calls.push(...f.calls);
    return result;
  };
  expect((await run(129, true)).told).toEqual(["dollar"]);
  expect((await run(119, true, ["JPY=X"])).lines[0]?.state).toBe("unavailable");
  expect((await run(129, true)).told).toEqual([]);
  expect(sent).toHaveLength(1);
  calls.length = 0;
  expect((await run(119, false, ["DTWEXBGS"])).lines[0]?.state).toBe("unavailable");
  expect((await run(129, false)).told).toEqual([]);
  const quiet = await run(119, false);
  expect(quiet.lines[0]?.state).toBe("quiet");
  expect(quiet.lines[0]?.text).toContain("index above 128");
  expect(quiet.lines[0]?.text).not.toMatch(/euro|yen/i);
  expect((await run(129, false)).told).toEqual(["dollar"]);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("FRED");
  expect(sent[1]).not.toMatch(/Yahoo|euro rate|yen rate/);
  expect(calls).not.toContain("EURUSD=X");
  expect(calls).not.toContain("JPY=X");
  expect(problems).toEqual([]);
}));

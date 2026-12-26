import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fedContractSymbol, fedPathView, fedPathWindow, type FedContract } from "../src/data/fed-path";
import type { Series } from "../src/data/fred";

const CLOSE_DATE = "2030-05-31";
const series = new Map<string, Series>([["DFEDTARL", 4.25], ["DFEDTARU", 4.5], ["EFFR", 4.33]].map(([id, value]) => [String(id), {
  id: String(id), title: String(id), units: "Percent", frequency: "Daily", obs: [{ date: CLOSE_DATE, value: Number(value) }],
}] as const));
const contract = (month: string, average: number): FedContract => ({ month, symbol: fedContractSymbol(month),
  closes: [{ date: CLOSE_DATE, close: 100 - average }], savedAt: "2030-06-01T10:00:00Z" });
const view = (decisions: string[], contracts: FedContract[]) => fedPathView("2030-06-01", decisions, decisions, contracts, series);
// https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFEDTARL%2CDFEDTARU%2CEFFR&cosd=2024-09-17&coed=2024-09-20
const SEPTEMBER_ROWS = [
  { date: "2024-09-17", DFEDTARL: 5.25, DFEDTARU: 5.5, EFFR: 5.33 },
  { date: "2024-09-18", DFEDTARL: 5.25, DFEDTARU: 5.5, EFFR: 5.33 },
  { date: "2024-09-19", DFEDTARL: 4.75, DFEDTARU: 5, EFFR: 4.83 },
  { date: "2024-09-20", DFEDTARL: 4.75, DFEDTARU: 5, EFFR: 4.83 },
];

test("one meeting uses the following meeting-free anchor and two 25-basis-point outcomes", () => {
  // July anchors June's end at 4.205%. June 18 has 18 days at the old
  // rate and 12 at the new one: (4.28*30 - 4.205*12)/18 = 4.33%.
  // The expected cut is 0.125%, hence 50% hold and 50% cut by 0.25%.
  const result = view(["2030-06-18"], [contract("2030-06", 4.28), contract("2030-07", 4.205)]);
  const meeting = result.meetings[0]!;
  expect(result.asOf).toBe(CLOSE_DATE);
  expect(result.currentRange).toEqual({ lower: 4.25, upper: 4.5, lowerDate: CLOSE_DATE, upperDate: CLOSE_DATE });
  expect(meeting.expectedRate).toBeCloseTo(4.205, 6);
  expect(meeting.inferredStartRate).toBeCloseTo(4.33, 6);
  expect(meeting.probabilities).toEqual([{ lower: 4, upper: 4.25, probabilityPct: 50 }, { lower: 4.25, upper: 4.5, probabilityPct: 50 }]);
  expect(meeting.contractMonths.map(c => c.month)).toEqual(["2030-06", "2030-07"]);
});

test("two consecutive meetings propagate backward from the anchor then combine the binary tree", () => {
  // August anchors July's end at 4.08%. July's average is
  // (4.205*24 + 4.08*7)/31, so back-solving July gives 4.205% at
  // its start, which is June's end. June then back-solves to 4.33%.
  // Each meeting prices a half-probability 0.25% cut: the combined
  // tree is 25% two cuts, 50% one cut, 25% unchanged.
  const result = view(["2030-06-18", "2030-07-24"], [contract("2030-06", 4.28),
    contract("2030-07", (4.205 * 24 + 4.08 * 7) / 31), contract("2030-08", 4.08)]);
  expect(result.meetings[0]!.expectedRate).toBeCloseTo(4.205, 6);
  expect(result.meetings[1]!.expectedRate).toBeCloseTo(4.08, 6);
  expect(result.meetings[1]!.probabilities).toEqual([{ lower: 3.75, upper: 4, probabilityPct: 25 },
    { lower: 4, upper: 4.25, probabilityPct: 50 }, { lower: 4.25, upper: 4.5, probabilityPct: 25 }]);
  expect(result.meetings[0]!.contractMonths.map(c => c.month)).toEqual(["2030-06", "2030-07", "2030-08"]);
});

test("an intervening full anchor fixes the following meeting's start before backward propagation", () => {
  // As in CME's October-to-November example, October fixes November's
  // start at 4.205%. December fixes its end at 4.08%. November's
  // independently priced average must not replace that anchored start.
  const result = view(["2030-09-18", "2030-11-20"], [contract("2030-09", 4.28), contract("2030-10", 4.205),
    contract("2030-11", 4.4), contract("2030-12", 4.08)]);
  expect(result.meetings[1]!.inferredStartRate).toBeCloseTo(4.205, 6);
  expect(result.meetings[1]!.expectedRate).toBeCloseTo(4.08, 6);
  expect(result.meetings[1]!.contractMonths.map(c => c.month)).toEqual(["2030-10", "2030-12"]);
  expect(result.meetings[1]!.probabilities).toEqual([{ lower: 3.75, upper: 4, probabilityPct: 25 },
    { lower: 4, upper: 4.25, probabilityPct: 50 }, { lower: 4.25, upper: 4.5, probabilityPct: 25 }]);
});

test("a pre-decision close includes that decision in the tree even after it is hidden from display", () => {
  const contracts = [contract("2030-06", 4.28), contract("2030-07", (4.205 * 24 + 4.08 * 7) / 31), contract("2030-08", 4.08)];
  for (const c of contracts) c.closes[0]!.date = "2030-06-17";
  const history = new Map<string, Series>([...series].map(([id, s]) => [id, { ...s, obs: [...s.obs,
    { date: "2030-06-19", value: id === "DFEDTARL" ? 4 : id === "DFEDTARU" ? 4.25 : 4.08 }] }] as const));
  const result = fedPathView("2030-06-20", ["2030-07-24"], ["2030-06-18", "2030-07-24"], contracts, history);
  expect(result.asOf).toBe("2030-06-17");
  expect(result.currentRange?.lower).toBe(4.25);
  expect(result.meetings.map(m => m.date)).toEqual(["2030-07-24"]);
  // Two half-probability cuts still produce three ranges. Filtering out
  // June first would incorrectly leave only one half-probability cut.
  expect(result.meetings[0]!.probabilities).toEqual([{ lower: 3.75, upper: 4, probabilityPct: 25 },
    { lower: 4, upper: 4.25, probabilityPct: 50 }, { lower: 4.25, upper: 4.5, probabilityPct: 25 }]);
});

test("a decision-day close keeps the meeting pending until FRED reflects the new range", () => {
  // Public FRED rows: the September 18 decision took effect on September 19.
  const history = new Map<string, Series>(["DFEDTARL", "DFEDTARU", "EFFR"].map(id => [id, {
    id, title: id, units: "Percent", frequency: "Daily",
    obs: SEPTEMBER_ROWS.map(row => ({ date: row.date, value: row[id as "DFEDTARL" | "DFEDTARU" | "EFFR"] })),
  }]));
  // Synthetic closes price September's 50-basis-point cut at certainty,
  // followed by a 25-basis-point cut in November: 5.25 -> 4.75 -> 4.50.
  for (const row of SEPTEMBER_ROWS) {
    const contracts = [contract("2024-09", (5.33 * 18 + 4.83 * 12) / 30), contract("2024-10", 4.83),
      contract("2024-11", (4.83 * 7 + 4.58 * 23) / 30), contract("2024-12", 4.58)];
    for (const c of contracts) c.closes[0]!.date = row.date;
    const result = fedPathView("2024-09-21", ["2024-11-07"], ["2024-09-18", "2024-11-07"], contracts, history);
    expect(result.asOf).toBe(row.date);
    expect(result.currentRange?.lower).toBe(row.DFEDTARL);
    expect(result.currentRange?.upper).toBe(row.DFEDTARU);
    expect(result.meetings.map(m => m.date)).toEqual(["2024-11-07"]);
    expect(result.meetings[0]!.probabilities).toEqual([{ lower: 4.5, upper: 4.75, probabilityPct: 100 }]);
  }
});

test("September 19 futures withhold odds if either saved FRED bound predates the completed cut's effective date", () => {
  for (const staleIds of [["DFEDTARL", "DFEDTARU"], ["DFEDTARL"], ["DFEDTARU"]]) {
    const history = new Map<string, Series>(["DFEDTARL", "DFEDTARU", "EFFR"].map(id => [id, {
      id, title: id, units: "Percent", frequency: "Daily",
      obs: SEPTEMBER_ROWS.filter(row => !staleIds.includes(id) || row.date <= "2024-09-18")
        .map(row => ({ date: row.date, value: row[id as "DFEDTARL" | "DFEDTARU" | "EFFR"] })),
    }]));
    const contracts = [contract("2024-09", (5.33 * 18 + 4.83 * 12) / 30), contract("2024-10", 4.83),
      contract("2024-11", (4.83 * 7 + 4.58 * 23) / 30), contract("2024-12", 4.58)];
    for (const c of contracts) c.closes[0]!.date = "2024-09-19";
    const result = fedPathView("2024-09-20", ["2024-11-07"], ["2024-09-18", "2024-11-07"], contracts, history);
    expect(result.asOf).toBe("2024-09-19");
    expect(result.meetings.map(m => m.date)).toEqual(["2024-11-07"]);
    expect(result.meetings[0]!.missing).toBe(true);
    expect(result.meetings[0]!.probabilities).toBeUndefined();
    expect(result.meetings[0]!.reason).toContain("2024-09-19");
    expect(result.missing.map(m => m.id)).toEqual(staleIds);
  }
});

test("a month-end meeting uses the next month rather than dividing by zero post-meeting days", () => {
  const result = view(["2030-06-30"], [contract("2030-06", 4.33), contract("2030-07", 4.08)]);
  expect(result.meetings[0]!.expectedRate).toBeCloseTo(4.08, 6);
  expect(result.meetings[0]!.probabilities).toEqual([{ lower: 4, upper: 4.25, probabilityPct: 100 }]);
});

test("a meeting-free anchor propagates forward only one meeting when the later anchor is missing", () => {
  const result = view(["2030-08-18", "2030-09-24"], [contract("2030-07", 4.33),
    contract("2030-08", (4.33 * 18 + 4.205 * 13) / 31), contract("2030-09", 4.08)]);
  expect(result.meetings[0]!.expectedRate).toBeCloseTo(4.205, 6);
  expect(result.meetings[0]!.probabilities).toEqual([{ lower: 4, upper: 4.25, probabilityPct: 50 }, { lower: 4.25, upper: 4.5, probabilityPct: 50 }]);
  expect(result.meetings[1]!.missing).toBe(true);
});

test("a missing meeting contract leaves its row and every later cumulative probability unavailable", () => {
  const result = view(["2030-06-18", "2030-07-24"], [{ month: "2030-06", symbol: fedContractSymbol("2030-06"), closes: [], missing: "timed out" },
    contract("2030-07", (4.205 * 24 + 4.08 * 7) / 31), contract("2030-08", 4.08)]);
  expect(result.meetings[0]!.missing).toBe(true);
  expect(result.meetings[0]!.probabilities).toBeUndefined();
  expect(result.meetings[1]!.missing).toBe(true);
  expect(result.meetings[1]!.probabilities).toBeUndefined();
  expect(result.missing).toContainEqual({ id: "ZQM30.CBT", reason: "timed out" });
});

test("contracts with no common close date are not spliced into probabilities", () => {
  const anchor = contract("2030-07", 4.205);
  anchor.closes[0]!.date = "2030-05-30";
  const result = view(["2030-06-18"], [contract("2030-06", 4.28), anchor]);
  expect(result.asOf).toBeNull();
  expect(result.meetings[0]!.missing).toBe(true);
  expect(result.meetings[0]!.probabilities).toBeUndefined();
});

test("a missing FRED target range cannot produce probabilities", () => {
  const missingRange = new Map(series);
  missingRange.delete("DFEDTARL");
  const result = fedPathView("2030-06-01", ["2030-06-18"], ["2030-06-18"], [contract("2030-06", 4.28), contract("2030-07", 4.205)], missingRange);
  expect(result.currentRange).toBeNull();
  expect(result.meetings[0]!.missing).toBe(true);
  expect(result.missing).toContainEqual({ id: "DFEDTARL", reason: "No FRED observation on or before the futures close" });
});

test("the published calendar window includes the first meeting-free anchor after the horizon", () => {
  const window = fedPathWindow("2026-01-01");
  expect(window.decisions[0]).toBe("2026-01-28");
  expect(window.months[0]).toBe("2026-01");
  expect(window.months.at(-1)).toBe("2027-02");
  expect(fedContractSymbol("2030-12")).toBe("ZQZ30.CBT");
  expect(fedContractSymbol("2031-01")).toBe("ZQF31.CBT");
});

test("the window fetches a full meeting-free month before the first decision and the intervening anchors", () => {
  const window = fedPathWindow("2026-10-29");
  expect(window.decisions[0]).toBe("2026-12-09");
  expect(window.months[0]).toBe("2026-11");
  expect(window.months).toContain("2027-02");
  expect(window.months).toContain("2027-05");
  expect(window.months).toContain("2027-08");
});

test("saved pre-decision and decision-day snapshots backfill the contract omitted by today's initial window", () => {
  const dir = mkdtempSync(join(tmpdir(), "fed-path-backfill-"));
  const script = `import {fedPathWindow,fedContractSymbol,readFedPathContracts} from './src/data/fed-path';
    import {config} from './src/config';
    import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
    const today='2026-06-18',initial=fedPathWindow(today),rows=[];
    const cache=join(process.env.DESK_DATA_DIR,'cache/fed-path');mkdirSync(cache,{recursive:true});
    let calls=0;globalThis.fetch=async()=>{calls++;throw Error('Network forbidden');};
    for(const observed of ['2026-06-16','2026-06-17']){
      const full=fedPathWindow(today,observed);
      for(const month of full.months){const symbol=fedContractSymbol(month);writeFileSync(join(cache,symbol+'.json'),JSON.stringify({at:Date.now(),symbol,closes:[{date:observed,close:95.67}]}));}
      config().ownTermsSources = [];
      const off=await readFedPathContracts(today,Date.now()+1000);
      if(!off.contracts.length||off.contracts.some(c=>c.closes.length||!c.missing?.includes('off'))) throw Error('Disabled Yahoo returned a saved contract or omitted the exclusion');
      config().ownTermsSources = ["yahoo"];
      const result=await readFedPathContracts(today,Date.now()+1000);
      rows.push({observed,backfilled:result.contracts.some(c=>c.month==='2026-06'&&c.closes.length),displayFirst:result.window.decisions[0]});
    }
    console.log(JSON.stringify({calls,initial:initial.months.includes('2026-06'),rows}));process.exit(0);`;
  const probe = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."),
    env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, timeout: 5000 });
  expect(probe.exitCode).toBe(0);
  expect(JSON.parse(probe.stdout.toString())).toEqual({ calls: 0, initial: false, rows: [
    { observed: "2026-06-16", backfilled: true, displayFirst: "2026-07-29" },
    { observed: "2026-06-17", backfilled: true, displayFirst: "2026-07-29" },
  ] });
});

test("deadline returns dated saved closes and explicit missing contracts without awaiting a stuck provider", () => {
  const dir = mkdtempSync(join(tmpdir(), "fed-path-")), cache = join(dir, "cache", "fed-path");
  mkdirSync(cache, { recursive: true });
  const script = `import {readFedContracts} from './src/data/fed-path';
    import {config} from './src/config';
    import {writeFileSync} from 'node:fs';
    config().ownTermsSources = ["yahoo"];
    writeFileSync(${JSON.stringify(join(cache, "ZQM30.CBT.json"))},JSON.stringify({at:1,symbol:'ZQM30.CBT',closes:[{date:'2030-05-31',close:95.72}]}));
    globalThis.fetch=async()=>new Promise(()=>{});
    const began=Date.now(),rows=await readFedContracts(['2030-06','2030-07'],Date.now()+25);
    console.log(JSON.stringify({elapsed:Date.now()-began,rows}));process.exit(0);`;
  const probe = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."),
    env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, timeout: 5000 });
  expect(probe.exitCode).toBe(0);
  const result = JSON.parse(probe.stdout.toString());
  expect(result.elapsed).toBeLessThan(1000);
  expect(result.rows[0]).toMatchObject({ symbol: "ZQM30.CBT", savedAt: "1970-01-01T00:00:00.001Z",
    closes: [{ date: "2030-05-31", close: 95.72 }], fromSavedCopy: { reason: "timed out" } });
  expect(result.rows[1]).toMatchObject({ symbol: "ZQN30.CBT", closes: [], missing: "timed out" });
});

test("uncached Fed-path series report unavailable inside their block without adding macro warnings or missing rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "fed-path-macro-"));
  const script = `import {setSystemTime} from 'bun:test';import {macro} from './src/tools';
    import {withCachedData} from './src/data/access';import {FED_PATH_SERIES} from './src/data/fed-path';
    setSystemTime(new Date('2026-01-01T12:00:00Z'));
    let calls=0;globalThis.fetch=async()=>{calls++;throw Error('Network forbidden');};
    const result=await withCachedData(()=>macro({}));
    console.log(JSON.stringify({calls,
      warnings:(result.errors??[]).filter(error=>FED_PATH_SERIES.some(id=>error.startsWith(id+':'))),
      missing:(result.missing??[]).filter(row=>FED_PATH_SERIES.includes(row.id)),
      fedMissing:result.fedPath.missing.filter(row=>FED_PATH_SERIES.includes(row.id)).map(row=>({id:row.id,hasReason:!!row.reason})).sort((a,b)=>a.id.localeCompare(b.id)),
      unavailable:result.fedPath.meetings.length>0&&result.fedPath.meetings.every(row=>row.missing&&!!row.reason&&!row.probabilities)}));process.exit(0);`;
  const probe = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."),
    env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, timeout: 5000 });
  expect(probe.exitCode).toBe(0);
  expect(JSON.parse(probe.stdout.toString())).toEqual({ calls: 0, warnings: [], missing: [], unavailable: true,
    fedMissing: [{ id: "DFEDTARL", hasReason: true }, { id: "DFEDTARU", hasReason: true }, { id: "EFFR", hasReason: true }] });
});

import { config } from "../src/config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { europeView } from "../src/data/europe-view";
import { macroSeriesSpec, mergeMacroSeries, type MacroRow } from "../src/data/macro-series";

// Invented values only; the dates and levels are shaped like the real series, not copied from them.
const dirs: string[] = [];
let previous: string[] | undefined;
beforeEach(() => { previous = config().ownTermsSources; config().ownTermsSources = ["yahoo"]; });
afterEach(() => { config().ownTermsSources = previous; });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "desk-macro-europe-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Weekdays from `from` to `to`, both included. */
function weekdays(from: string, to: string) {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 864e5) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}
const store = (root: string, key: string, rows: MacroRow[], fetchedAt = "2026-12-05T12:00:00.000Z") => mergeMacroSeries(root, macroSeriesSpec(key)!, rows, fetchedAt);

test("Dutch gas: last close, changes over 5, 20 and 60 sessions and a year, and its place in the whole stored history", () => {
  const root = scratch();
  const dates = weekdays("2025-06-02", "2026-12-04"), last = dates.length - 1, yearAgo = dates.indexOf("2025-12-04");
  const values = dates.map(() => 60);
  values[0] = 10; values[100] = 120; values[last] = 50; values[last - 5] = 40; values[last - 20] = 100; values[last - 60] = 25; values[yearAgo] = 40;
  store(root, "eu-gas", dates.map((date, i) => ({ date, value: values[i]! })));
  store(root, "eurusd", weekdays("2026-11-02", "2026-12-04").map(date => ({ date, value: 1.1 })));
  const { series, missing } = europeView(root, "2026-12-06");
  expect(missing).toEqual([]);
  // Below 50: the first row (10), the 60-session row (25) and the two rows at 40.
  expect(series[0]).toEqual({ key: "eu-gas", label: "Dutch gas (TTF front-month futures)", unit: "EUR per MWh", status: "current", date: "2026-12-04", value: 50,
    changePct: { sessions5: 25, sessions20: -50, sessions60: 100, year1: 25 }, firstStoredDate: "2025-06-02",
    history: { since: "2025-06-02", sessions: dates.length, low: { value: 10, date: "2025-06-02" }, high: { value: 120, date: dates[100]! }, percentile: Math.round(4 / (dates.length - 1) * 100) },
    source: macroSeriesSpec("eu-gas")!.link });
});

test("the euro rate's range and percentile start on 2007-01-01, and the first stored day is named beside them", () => {
  const root = scratch();
  const dates = weekdays("2006-11-01", "2026-12-04");
  const rows = dates.map(date => ({ date, value: date < "2007-01-01" ? 2 : date < "2016-01-01" ? 1.3 : 1.1 }));
  rows[0]!.value = 0.5;
  const low = rows.findIndex(r => r.date === "2007-01-02"), high = rows.findIndex(r => r.date === "2008-07-15");
  rows[low]!.value = 0.9; rows[high]!.value = 1.6; rows.at(-1)!.value = 1.2;
  store(root, "eurusd", rows);
  store(root, "eu-gas", weekdays("2026-11-02", "2026-12-04").map(date => ({ date, value: 30 })));
  const euro = europeView(root, "2026-12-06").series[1] as any;
  const window = rows.filter(r => r.date >= "2007-01-01");
  expect(euro.firstStoredDate).toBe("2006-11-01");
  expect(euro.history).toEqual({ since: "2007-01-01", sessions: window.length, low: { value: 0.9, date: "2007-01-02" }, high: { value: 1.6, date: "2008-07-15" },
    percentile: Math.round(window.filter(r => r.value < 1.2).length / (window.length - 1) * 100) });
  expect([euro.date, euro.value, euro.unit]).toEqual(["2026-12-04", 1.2, "USD per EUR"]);
});

test("a short history gives no change it cannot measure", () => {
  const root = scratch();
  store(root, "eu-gas", weekdays("2026-11-23", "2026-12-04").map((date, i) => ({ date, value: 30 + i })));
  store(root, "eurusd", weekdays("2026-11-23", "2026-12-04").map(date => ({ date, value: 1.1 })));
  const gas = europeView(root, "2026-12-06").series[0] as any;
  expect(gas.changePct).toEqual({ sessions5: Math.round((39 / 34 - 1) * 1e4) / 100, sessions20: undefined, sessions60: undefined, year1: undefined });
});

test("a stale, a missing and an unreadable series are not available, with the reason in missing and no value", () => {
  const root = scratch();
  store(root, "eurusd", weekdays("2026-10-01", "2026-11-20").map(date => ({ date, value: 1.1 })));
  let r = europeView(root, "2026-12-06");
  expect(r.missing).toEqual([
    { id: "eu-gas", reason: "not collected yet: no stored series" },
    { id: "eurusd", reason: "stale: the last stored value is from 2026-11-20, 16 days old (stale after 7)" },
  ]);
  for (const s of r.series) {
    expect(s.status).toBe("not available");
    expect(Object.keys(s).sort()).toEqual(["key", "label", "reason", "status", "unit"]);
  }
  mkdirSync(join(root, "macro-series"), { recursive: true });
  writeFileSync(join(root, "macro-series", "eu-gas.json"), "{broken");
  r = europeView(root, "2026-12-06");
  expect(r.missing[0]).toEqual({ id: "eu-gas", reason: "the stored series could not be read" });
  expect(r.series[0]).not.toHaveProperty("value");
});

test("macro() carries the europe field from the store when every FRED and Yahoo read times out", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-macro-europe-run-")); dirs.push(dir);
  // Fresh invented rows ending yesterday, written before macro() runs; every request hangs.
  const script = `import {macro} from './src/tools';import {macroSeriesSpec,mergeMacroSeries} from './src/data/macro-series';import {withPoliteHttp} from './src/data/polite-http';
    import {config} from './src/config'; config().ownTermsSources = ["yahoo"];
    const fs=await import('node:fs');const stateDir=${JSON.stringify(join(dir, "http"))};fs.mkdirSync(stateDir,{recursive:true});
    const day=d=>new Date(Date.now()-d*864e5).toISOString().slice(0,10);
    const rows=v=>Array.from({length:90},(_,i)=>({date:day(90-i),value:v+i/100}));
    mergeMacroSeries(process.env.DESK_DATA_DIR,macroSeriesSpec('eu-gas'),rows(30),new Date().toISOString());
    mergeMacroSeries(process.env.DESK_DATA_DIR,macroSeriesSpec('eurusd'),rows(1),new Date().toISOString());
    const hosts=new Set();globalThis.fetch=(_u,init)=>{hosts.add(new URL(typeof _u==="string"?_u:_u.url??_u).hostname);return new Promise((_,reject)=>init?.signal?.addEventListener('abort',()=>reject(init.signal.reason)));};
    const began=Date.now();const m=await withPoliteHttp({stateDir},()=>macro({},1500));
    console.log(JSON.stringify({inTime:Date.now()-began<2500,requested:hosts.has("api.stlouisfed.org")&&hosts.has("query1.finance.yahoo.com"),europe:m.europe.map(e=>[e.key,e.status,e.date,e.value]),europeMissing:(m.missing??[]).filter(x=>x.id==='eu-gas'||x.id==='eurusd'),
      timedOut:(m.missing??[]).some(x=>x.reason==='timed out')}));process.exit(0);`;
  const r = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
  expect(r.stderr.toString()).not.toContain("error:");
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  expect(out).toEqual({ inTime: true, requested: true, europe: [["eu-gas", "current", yesterday, 30.89], ["eurusd", "current", yesterday, 1.89]], europeMissing: [], timedOut: true });
});

test("opting out with warm gas and euro files retains the independent ECB rate", () => {
  const root = scratch(), now = "2026-12-04T22:00:00Z";
  for (const key of ["eu-gas", "eurusd"]) mergeMacroSeries(root, macroSeriesSpec(key)!, [{ date: "2026-12-04", value: 1.1 }], now);
  config().ownTermsSources = [];
  const off = europeView(root, "2026-12-06");
  expect(off.missing.map(m => m.id)).toEqual(["eu-gas"]);
  expect(off.series[1]).toMatchObject({ status: "current", value: 1.1 });
  expect(off.series[0]).not.toHaveProperty("value");
  config().ownTermsSources = ["yahoo"];
  expect(europeView(root, "2026-12-06").missing).toEqual([]);
});

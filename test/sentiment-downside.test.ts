import { config } from "../src/config";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectFredSentiment, fredBenchmarkBars, fredSentimentReadings, SENTIMENT_FRED_START } from "../src/data/sentiment-fred";
import { collectSentimentCalendar, sentimentEventCompanies, sentimentEvents } from "../src/data/sentiment-events";
import { readSentimentHistory } from "../src/data/sentiment";
import { carrierPair, downsideWarningRows } from "../src/calc/sentiment-downside";
import { compactCarrierPair, compactSentimentEvents } from "../src/data/sentiment-view";
import { morningWarning } from "../src/morning-warning";
import { AS_OF, warningFixture, futureFixture } from "./fixtures/morning-warning-probe";
import type { Series } from "../src/data/fred";
import type { EarningsRow } from "../src/data/marketdata";
import type { Bar } from "../src/data/bars";

const now = "2026-10-30T12:00:00.000Z";
const temp = () => mkdtempSync(join(tmpdir(), "desk-sentiment-downside-"));
const series = (id: string, obs: Series["obs"]): Series => ({ id, title: "Synthetic", units: id === "BAMLH0A0HYM2" ? "Percent" : id === "NASDAQCOM" ? "Index Feb 5, 1971=100" : "Index", frequency: "Daily, Close", obs });
const date = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
const bars = (slope: number): Bar[] => Array.from({ length: 61 }, (_, i) => ({ date: date(i), close: 100 + slope * i, provenance: { source: "synthetic", adjustment: "synthetic price", session: "regular" } }));

// A saved issuer CSV is synthetic; the allowlist excludes the derivative despite its larger weight.
function issuerFiles(root: string) {
  mkdirSync(join(root, "sources"), { recursive: true });
  const rawFile = join(root, "sources", "synthetic.csv");
  writeFileSync(rawFile, "Net Assets (%),Ticker,Name\n90%,SWAP,Synthetic derivative\n8%,TSTA,Synthetic A\n4.5%,TSTB,Synthetic B\n0%,TSTC,Synthetic zero\n");
  writeFileSync(join(root, "sources", "issuer-universes.json"), JSON.stringify({ sources: ["SPY", "QYLD"].map(etf => ({ etf, issuer: "globalx", symbols: ["TSTA", "TSTB"], asOf: "2026-10-15", sourceUrl: "https://example.test/holdings", rawFile })) }));
}

test("stock gauges preserve same-day components without filling missing or zero denominators", () => {
  const got = new Map([
    ["VIXCLS", series("VIXCLS", [{ date: date(0), value: 30 }, { date: date(1), value: 20 }, { date: date(2), value: 25 }, { date: "2027-01-01", value: 50 }])],
    ["VXVCLS", series("VXVCLS", [{ date: date(0), value: 20 }, { date: date(2), value: 0 }])],
    ["BAMLH0A0HYM2", series("BAMLH0A0HYM2", [{ date: date(0), value: 3.25 }])],
  ]);
  const rows = fredSentimentReadings(got, now), ratio = rows.filter(r => r.gauge === "vix-term-ratio");
  expect(ratio).toHaveLength(1); expect(ratio[0]).toMatchObject({ value: 1.5, date: date(0), availableDate: date(0) });
  expect(ratio[0]!.components?.map(p => [p.id, p.date, p.value])).toEqual([["VIXCLS", date(0), 30], ["VXVCLS", date(0), 20]]);
  expect(rows.filter(r => r.gauge === "vix")).toHaveLength(3);
  expect(rows.find(r => r.gauge === "high-yield-spread")?.value).toBe(3.25);
});

test("FRED collection requests full history once per series and never persists readings, even through partial failure", async () => {
  const root = temp(), calls: [string, string][] = [];
  try {
    const read = async (id: string, start: string) => { calls.push([id, start]); return series(id, [{ date: date(0), value: id === "VXVCLS" ? 20 : 30 }]); };
    expect((await collectFredSentiment(root, read, now)).readings.length).toBe(3);
    expect(calls).toEqual(["VIXCLS", "VXVCLS", "BAMLH0A0HYM2", "NASDAQCOM", "SP500"].map(id => [id, SENTIMENT_FRED_START]));
    const partial = await collectFredSentiment(root, async id => { if (id === "VXVCLS") throw new Error("private transport content"); return series(id, [{ date: date(0), value: 99 }]); }, now);
    expect(partial.status).toBe("partial"); expect(partial.readings.length).toBe(2);
    expect(JSON.stringify(partial)).not.toContain("private transport content");
    expect(readSentimentHistory(root, "vix-term-ratio")).toEqual([]);
    expect(readSentimentHistory(root, "vix")).toEqual([]);
    const incompatible = await collectFredSentiment(root, async id => ({ ...series(id, []), units: "wrong units" }), now);
    expect(incompatible.series.every(s => s.status !== "ok")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("FRED benchmark reads reject corrupt identities, dates, scales and ordering, and retain provenance", async () => {
  const root = temp(), dir = join(root, "cache", "fred"); mkdirSync(dir, { recursive: true });
  try {
    const s = series("NASDAQCOM", [{ date: date(0), value: 100 }, { date: date(1), value: 101 }]);
    const put = (data: unknown) => writeFileSync(join(dir, "NASDAQCOM.json"), JSON.stringify({ data }));
    put(s); expect(fredBenchmarkBars(s)).toMatchObject([{ close: 100, provenance: { source: "https://fred.stlouisfed.org/series/NASDAQCOM" } }, { close: 101 }]);
    for (const bad of [{ ...s, id: "SP500" }, { ...s, frequency: "Monthly" }, { ...s, units: "Percent" }, { ...s, obs: [...s.obs].reverse() }, { ...s, obs: [s.obs[0], s.obs[0]] }, { ...s, obs: [{ date: "2026-02-30", value: 100 }] }]) {
      const result = await collectFredSentiment(root, async () => bad as Series, now);
      expect(result.series.find(r => r.id === "NASDAQCOM")?.status).toBe("unavailable");
    }
    expect(fredBenchmarkBars(undefined)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("downside rows share exact switch thresholds, event count, sustained oil rule and actual four-week dates", () => {
  const got = warningFixture();
  got.get("DGS10")!.obs.unshift({ date: "2026-09-18", value: 5.1 });
  got.get("SAHMREALTIME")!.obs.unshift({ date: "2026-08-01", value: 0.35 });
  const warning = morningWarning(got, AS_OF), rows = downsideWarningRows(warning.rows, got);
  expect(rows).toHaveLength(6);
  expect(rows[0]).toMatchObject({ redLine: { threshold: 1, units: "qualifying rises" }, qualifyingRiseCount: 2, distanceToRed: { value: -1 }, trend: { change: 0, units: "percentage points" } });
  expect(rows[1]).toMatchObject({ redLine: { threshold: 100, operator: ">" }, lastFiveAboveLine: 5, distanceToRed: { value: -5 } });
  expect(rows[2]).toMatchObject({ redLine: { threshold: 5.5, operator: ">" }, distanceToRed: { value: -0.1 }, trend: { from: "2026-09-18", through: "2026-10-16", change: 0.5, calendarDays: 28 } });
  expect(rows[3]).toMatchObject({ distanceToRed: { value: 0 }, redLine: { operator: ">" } });
  expect(rows[4]).toMatchObject({ distanceToRed: { value: 0, units: "claims" } });
  expect(rows[5]).toMatchObject({ redLine: { operator: ">=" }, trend: { from: "2026-08-01", through: "2026-09-01", change: 0.14, calendarDays: 31 } });
  expect(downsideWarningRows(morningWarning(new Map(), AS_OF).rows, new Map()).every(r => r.distanceToRed.value === null && "unavailable" in r.trend)).toBe(true);
});

test("oil trend and last-five count stay on official spot when futures disagree", () => {
  const got = warningFixture(), future = futureFixture();
  got.get("DCOILWTICO")!.obs.unshift({ date: "2026-09-18", value: 10 });
  const rows = downsideWarningRows(morningWarning(got, AS_OF, future).rows, got);
  expect(rows[1]).toMatchObject({ lastFiveAboveLine: 5, trend: { fromValue: 10, value: 105, change: 95 } });
  got.get("DCOILWTICO")!.obs.pop();
  got.get("DCOILWTICO")!.obs.at(-1)!.value = 99;
  const underLine = downsideWarningRows(morningWarning(got, AS_OF, future).rows, got);
  expect(underLine[1]).toMatchObject({ lastFiveAboveLine: 3, state: "calm" });
  // No four-week comparison is invented from a distant prior observation.
  got.get("DFF")!.obs = [{ date: "2026-04-19", value: 4.4 }, { date: AS_OF, value: 4.8 }];
  expect(downsideWarningRows(morningWarning(got, AS_OF).rows, got)[0]?.trend).toHaveProperty("unavailable");
});

test("carriers use identical stored 20/60-session windows and show relative returns without causal attribution", () => {
  const cap = bars(1), equal = bars(2), result = carrierPair("RSP", "SPY", equal, cap);
  expect(result.windows[0]).toMatchObject({ sessions: 20, from: date(40), through: date(60), equalReturnPct: 22.222, capReturnPct: 14.286, equalMinusCapPp: 7.937, ratioChangePct: 6.944 });
  expect(result.windows[1]).toMatchObject({ sessions: 60, equalReturnPct: 120, capReturnPct: 60, equalMinusCapPp: 60, ratioChangePct: 37.5 });
  const gap = carrierPair("RSP", "SPY", equal.filter(b => b.date !== date(50)), cap);
  expect(gap.windows.every(w => "unavailable" in w)).toBe(true);
  expect(gap.windows[0]).toMatchObject({ missingDates: [date(50)], through: date(60) });
  const brief = compactCarrierPair(gap);
  expect(brief.windows[0]).toMatchObject({ sessions: 20, missingSessions: 1, through: date(60) });
  expect(JSON.stringify(brief)).not.toContain("missingDates");
  expect(compactCarrierPair(result).windows[0]).toMatchObject({ equalMinusCapPp: 7.937, ratioChangePct: 6.944 });
  expect(carrierPair("QQQE", "QQQ", [], cap).windows.every(w => "unavailable" in w)).toBe(true);
  expect(carrierPair("RSP", "SPY", equal, cap.slice(-20)).windows.every(w => "unavailable" in w)).toBe(true);
  expect(carrierPair("RSP", "SPY", equal.map(b => ({ ...b, complete: false })), cap).windows.every(w => "unavailable" in w)).toBe(true);
});

test("earnings selection uses saved issuer equity weights and visibly labels Nasdaq proxy and fallback", () => {
  const root = temp();
  const cfg = config(), old = cfg.ownTermsSources;
  try {
    cfg.ownTermsSources = ["global-x"];
    issuerFiles(root); const selected = sentimentEventCompanies(root);
    expect(selected.candidates.map(c => c.symbol)).toEqual(["TSTA", "TSTB", "TSTA", "TSTB"]);
    expect(selected.candidates[0]).toMatchObject({ weightPct: 8, asOf: "2026-10-15", source: "https://example.test/holdings" });
    expect(selected.missing).toContainEqual(expect.objectContaining({ type: "Exact Nasdaq 100 weights" }));
    rmSync(join(root, "sources", "synthetic.csv"));
    const missing = sentimentEventCompanies(root);
    expect(missing.candidates.every(c => c.weightPct === null)).toBe(true);
    expect(missing.missing).toContainEqual(expect.objectContaining({ type: "S&P 500 largest weights" }));
  } finally { cfg.ownTermsSources = old; rmSync(root, { recursive: true, force: true }); }
});

test("calendar reuses existing release IDs and preserved earnings evidence, with failed releases explicit", async () => {
  const root = temp(), calls: number[] = [];
  const cfg = config(), old = cfg.ownTermsSources;
  try {
    cfg.ownTermsSources = ["global-x"];
    issuerFiles(root);
    const collected = await collectSentimentCalendar(root, async (id, from, through) => {
      calls.push(id); expect(from).toBe("2026-10-30"); expect(through).toBe("2026-11-29");
      if (id === 10) throw new Error("private source content");
      return [{ release_id: id, release_name: "Synthetic", date: "2026-11-06" }];
    }, now);
    expect(calls).toEqual([50, 10, 54]); expect(JSON.stringify(collected)).not.toContain("private source content");
    const read = (symbol: string): EarningsRow[] => symbol === "TSTA" ? [
      { reportDate: "2026-11-06", fiscal: "2026Q3", dateStatus: "confirmed", dateSource: "issuer", dateConfirmation: { symbol, reportDate: "2026-11-06", fiscal: "2026Q3", reportTime: "after market close", sourceUrl: "https://example.test/earnings", recordedAt: now }, providerDate: { reportDate: "2026-11-05", dateStatus: "estimated" } },
      { reportDate: "2026-11-30", fiscal: "2026Q4", dateStatus: "estimated", dateSource: "provider_projection" },
    ] : [{ reportDate: "2026-11-10", fiscal: "2026Q3", dateStatus: "estimated", dateSource: "provider_projection", fetchedAt: now }];
    const before = readFileSync(join(root, "sources", "issuer-universes.json"), "utf8"), panel = sentimentEvents(root, root, now, read);
    expect(panel.macro).toHaveLength(0);
    expect(panel.earnings).toHaveLength(2);
    expect(panel.earnings[0]).toMatchObject({ symbol: "TSTA", dateStatus: "confirmed", source: "https://example.test/earnings", providerDate: { reportDate: "2026-11-05", dateStatus: "estimated" } });
    expect(panel.earnings[1]).toMatchObject({ symbol: "TSTB", dateStatus: "estimated", dateSource: "provider_projection" });
    expect(panel.missing.map(m => m.type)).toEqual(["Jobs report", "CPI", "PCE", "Exact Nasdaq 100 weights"]);
    const brief = compactSentimentEvents(panel);
    expect(brief.rows.map(r => [r.date, r.status])).toEqual([["2026-11-06", "confirmed"], ["2026-11-10", "estimated"]]);
    expect(brief.rows.every(r => Object.keys(r).sort().join(",") === "date,source,status,what")).toBe(true);
    expect(brief.rows.find(r => r.what === "TSTA earnings")?.source).toBe("https://example.test/earnings");
    expect(brief.missing).toEqual(["Jobs report", "CPI", "PCE", "Exact Nasdaq 100 weights"]);
    expect(readFileSync(join(root, "sources", "issuer-universes.json"), "utf8")).toBe(before);
    expect(sentimentEvents(root, root, "2026-11-01T12:00:00.000Z", () => []).missing.map(m => m.type)).toContain("Jobs report");
  } finally { cfg.ownTermsSources = old; rmSync(root, { recursive: true, force: true }); }
});

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSentiment, collectSentiment, CRYPTO_SENTIMENT_URL, parseCryptoSentiment, readSentimentHistory, SENTIMENT_SOURCES, sentimentPercentile, type SentimentReading } from "../src/data/sentiment";
import { sentimentPanel } from "../src/data/sentiment-read";
import { sentimentRecord } from "../src/calc/sentiment-record";
import { compactRecord } from "../src/data/sentiment-view";
import type { Bar } from "../src/data/bars";

const gauge = "crypto-fear-greed";
const now = "2025-01-01T12:00:00.000Z";
const date = (i: number) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
const reading = (i: number, value = i % 100): SentimentReading => ({ gauge, date: date(i), availableDate: date(i), value, source: CRYPTO_SENTIMENT_URL, collectedAt: now });
const fixture = () => mkdtempSync(join(tmpdir(), "desk-sentiment-"));
const bars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => ({ date: date(i), close: 100 + i, provenance: { source: "synthetic", adjustment: "synthetic", session: "regular" } }));

test("crypto parsing sorts published dates, preserves attribution and rejects invalid observations", () => {
  const row = { value: "30", timestamp: String(Date.parse(date(0)) / 1000) };
  expect(parseCryptoSentiment({ data: [row] }, now)[0]).toEqual(reading(0, 30));
  for (const data of [[{ ...row, value: "101" }], [{ ...row, value: "" }], [row, row], [{ ...row, timestamp: "99999999999" }], []])
    expect(() => parseCryptoSentiment({ data }, now)).toThrow();
  expect(() => parseCryptoSentiment({ data: [row], metadata: { error: "no" } }, now)).toThrow();
});

test("append is immutable, idempotent and records provider revisions without overwriting", () => {
  const root = fixture();
  try {
    expect(appendSentiment(root, [reading(0), reading(1)])).toEqual({ added: 2, revised: 0 });
    const file = join(root, "readings", gauge, `${date(0)}.json`), old = readFileSync(file, "utf8");
    expect(appendSentiment(root, [reading(0, 99), reading(1)])).toEqual({ added: 0, revised: 1 });
    expect(readFileSync(file, "utf8")).toBe(old);
    expect(readSentimentHistory(root, gauge).map(r => r.value)).toEqual([0, 1]);
    expect(readdirSync(join(root, "readings", gauge)).some(f => f.endsWith(".tmp"))).toBe(false);
    expect(() => appendSentiment(root, [{ ...reading(0), gauge: "../escape" }])).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("collector requests only the approved free API once; disabled sources remain untouched", async () => {
  const root = fixture(), calls: string[] = [];
  try {
    const http = (async (url: string) => { calls.push(url); return Response.json({ data: [{ value: "30", timestamp: String(Date.parse(date(0)) / 1000) }] }); }) as unknown as typeof import("../src/data/polite-http").politeFetch;
    const out = await collectSentiment(root, http, now);
    expect(out.status).toBe("ok"); expect(out.added).toBe(1); expect(calls).toEqual([CRYPTO_SENTIMENT_URL]);
    expect(SENTIMENT_SOURCES.filter(s => s.enabled).map(s => s.id)).toEqual([gauge]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("refusal, redirect and malformed data never retry or erase saved readings", async () => {
  const root = fixture();
  try {
    appendSentiment(root, [reading(0)]);
    for (const response of [new Response("denied", { status: 403 }), new Response("redirect", { status: 302 }), new Response("invalid"), Response.json({ data: [] })]) {
      let count = 0;
      const http = (async () => { count++; return response; }) as unknown as typeof import("../src/data/polite-http").politeFetch;
      expect((await collectSentiment(root, http, now)).status).toBe("unavailable"); expect(count).toBe(1);
    }
    const http = (async () => { throw new Error("private transport content"); }) as unknown as typeof import("../src/data/polite-http").politeFetch;
    const result = await collectSentiment(root, http, now);
    expect(JSON.stringify(result)).not.toContain("private transport content");
    expect(readSentimentHistory(root, gauge)).toHaveLength(1);
    expect(readdirSync(join(root, "runs"))).toHaveLength(5);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("own-history percentiles use midranks for ties and have no empty default", () => {
  expect(sentimentPercentile([], 10)).toBeNull(); expect(sentimentPercentile([1, 2, 2, 3], 2)).toBe(50);
  expect(sentimentPercentile([1, 2], 3)).toBe(100); expect(sentimentPercentile([1, 2], 0)).toBe(0);
});

test("panel retains source gaps, stale dated readings and untested status without writes or network", () => {
  const root = fixture(), fetch = globalThis.fetch;
  try {
    appendSentiment(root, [reading(0, 10), reading(1, 20)]);
    globalThis.fetch = (() => { throw new Error("Network forbidden"); }) as unknown as typeof fetch;
    const before = readdirSync(root), panel = sentimentPanel(root, date(6) + "T12:00:00Z"), row = panel.gauges[0]!;
    expect(row.value).toBe(20); expect("stale" in row && row.stale).toBe(true);
    expect("ageDays" in row && row.ageDays).toBe(5); expect("percentile" in row && row.percentile).toBe(75);
    expect(row.record).toBe("untested"); expect(panel.gauges.find(s => s.id === "finra-margin")?.available).toBe(false);
    expect(readdirSync(root)).toEqual(before);
  } finally { globalThis.fetch = fetch; rmSync(root, { recursive: true, force: true }); }
});

test("corrupted history or records are explicit unavailable evidence", () => {
  const root = fixture();
  try {
    appendSentiment(root, [reading(0)]);
    const dir = join(root, "records", gauge); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "record.json"), "{}");
    expect(JSON.stringify(sentimentPanel(root, now))).toContain("Saved measured record is unreadable");
    writeFileSync(join(root, "readings", gauge, `${date(0)}.json`), "{}");
    expect(JSON.stringify(sentimentPanel(root, now))).toContain("Saved history is unreadable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("forward windows require full calendar-month endpoints and start strictly after publication", () => {
  const r = sentimentRecord(Array.from({ length: 90 }, (_, i) => reading(i, i)), { SPY: bars(140), QQQ: [] }, date(139));
  const h = r.instruments[0]!.horizons[0]!;
  expect(h.months).toBe(1); expect(h.topTenth.from).toBe(date(31));
  // Jan 31 publication enters Feb 1, exits Mar 1: 29 / 131.
  expect(h.topTenth.n).toBe(60); expect(h.topTenth.meanPct).toBeGreaterThan(0);
  expect(h.bottomTenth.n).toBe(0); expect(h.bottomTenth.meanPct).toBeNull();
  expect(r.instruments[0]!.horizons[3]!.topTenth.n).toBe(0);
  expect(r.instruments[1]!.horizons.every(h => h.allDays.n === 0)).toBe(true);
  expect(h.topTenth.thin).toBe(true); expect(h.topTenth.overlapping).toBeGreaterThan(0);
});

test("a current reading beyond the latest bars does not wipe the historical all-days baseline", () => {
  const r = sentimentRecord(Array.from({ length: 200 }, (_, i) => reading(i)), { SPY: bars(180) }, date(200));
  expect(r.instruments[0]!.horizons[0]!.allDays.n).toBeGreaterThan(0);
});

test("future readings cannot change earlier thresholds or completed outcomes", () => {
  const a = Array.from({ length: 120 }, (_, i) => reading(i, i < 30 ? i : 31));
  const old = sentimentRecord(a, { SPY: bars(220) }, date(119));
  const future = sentimentRecord([...a, reading(200, 100)], { SPY: bars(220) }, date(119));
  expect(future.instruments).toEqual(old.instruments); expect(future.observationWindow).toEqual(old.observationWindow);
  expect(old.instruments[0]!.horizons[0]!.topTenth.from).toBe(date(31));
});

test("flat sentiment has no top/bottom tail; a small history stays untested in the tails", () => {
  const r = sentimentRecord(Array.from({ length: 90 }, (_, i) => reading(i, 50)), { SPY: bars(200) }, date(199));
  expect(r.instruments[0]!.horizons[0]!.topTenth.n).toBe(0); expect(r.instruments[0]!.horizons[0]!.bottomTenth.n).toBe(0);
  const thin = sentimentRecord([reading(0)], { SPY: bars(400) }, date(399));
  expect(thin.instruments[0]!.horizons.every(h => h.allDays.n === 0 && h.topTenth.thin)).toBe(true);
});

test("weekend readings collapse to the latest publication for the same entry close", () => {
  const rs = Array.from({ length: 90 }, (_, i) => reading(i, i < 30 ? 50 : i === 30 ? 0 : 100));
  const marketBars = bars(200).filter(b => ![0, 6].includes(new Date(b.date).getUTCDay()));
  const r = sentimentRecord(rs, { SPY: marketBars }, date(199)), h = r.instruments[0]!.horizons[0]!;
  expect(h.topTenth.n + h.bottomTenth.n).toBeLessThan(60);
  expect(h.allDays.n).toBeGreaterThan(0);
});

test("partial and distant missing endpoints cannot masquerade as full outcomes", () => {
  const rs = Array.from({ length: 70 }, (_, i) => reading(i, i));
  const r = sentimentRecord(rs, { SPY: bars(200).map(b => ({ ...b, complete: false })) }, date(199));
  expect(r.instruments[0]!.horizons.every(h => h.allDays.n === 0)).toBe(true);
  const gap = sentimentRecord(rs, { SPY: [...bars(80), ...bars(200).slice(190)] }, date(199));
  expect(gap.instruments[0]!.horizons[1]!.allDays.n).toBe(0);
});

test("measured returns are numerically correct, with disjoint counts and month-end clamping", () => {
  const rs = Array.from({ length: 50 }, (_, i) => ({ ...reading(i, i === 30 ? 0 : 50),
    date: new Date(Date.UTC(2019, 11, 31 + i)).toISOString().slice(0, 10),
    availableDate: new Date(Date.UTC(2019, 11, 31 + i)).toISOString().slice(0, 10) }));
  const result = sentimentRecord(rs, { SPY: bars(450) }, date(449));
  const bottom = result.instruments[0]!.horizons[0]!.bottomTenth;
  expect(bottom.n).toBe(1); expect(bottom.from).toBe("2020-01-31");
  expect(bottom.meanPct).toBe(22.308); expect(bottom.medianPct).toBe(22.308);
  expect(bottom.positivePct).toBe(100); expect(bottom.nonOverlapping).toBe(1); expect(bottom.overlapping).toBe(0);
  expect(bottom.outcomesThrough).toBe("2020-02-29");
});

test("saved records load beside the gauge and explicitly lag newly appended readings", () => {
  const root = fixture();
  try {
    const rs = Array.from({ length: 50 }, (_, i) => reading(i)); appendSentiment(root, rs);
    const record = sentimentRecord(rs, { SPY: bars(400) }, date(399));
    const dir = join(root, "records", gauge); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), JSON.stringify(record));
    const old = sentimentPanel(root, now).gauges[0]!;
    expect("recordStale" in old && old.recordStale).toBe(false); expect(old.record).toEqual(record);
    expect("recordCoverage" in old && old.recordCoverage?.missing).toEqual(["QQQ"]);
    appendSentiment(root, [reading(50)]);
    const newRow = sentimentPanel(root, now).gauges[0]!;
    expect("recordStale" in newRow && newRow.recordStale).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("registered tool implementation reuses cached cycle inputs with zero provider calls or writes", async () => {
  const root = fixture();
  try {
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ omlDir: root, benchmark: "SPY", universesFile: join(root, "universes.json") }));
    writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: { example: ["SPY"] } }));
    mkdirSync(join(root, "market-history"));
    writeFileSync(join(root, "market-history", "spy.json"), JSON.stringify({ series: { TRADES: bars(300) } }));
    // The evening of the last synthetic close, so it is the latest completed session.
    const child = Bun.spawn(["bun", "test/fixtures/sentiment-cycle-probe.ts"], { env: { ...process.env, DESK_DATA_DIR: root, DESK_SENTIMENT_SYNTHETIC_PROBE: "1", DESK_SENTIMENT_SYNTHETIC_NOW: `${date(299)}T22:00:00Z` }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(err);
    expect(code).toBe(0); expect(err).toBe(""); const panel = JSON.parse(out);
    expect(panel.cycleInputs.breadth.latest.pctAbove50d).toBe(100);
    expect(panel.cycleInputs.morningWarning.unavailableCount).toBe(6);
    expect(panel.cycleInputs.morningWarning.complete).toBe(false);
    expect(panel.cycleInputs.washout.status).toBeNull();
    expect(panel.downside.inputs).toHaveLength(6);
    expect(panel.downside.carriers.equalAgainstCap.map((p: { equalWeight: string }) => p.equalWeight)).toEqual(["RSP", "QQQE"]);
    expect(panel.downside.events.fomc.through).toBe("2027-12-08");
    expect(panel.downside.events.missing).not.toContain("Fed decisions");
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(server).toContain('server.registerTool("sentiment"');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("records retain distinct long index and fund windows with price-index provenance", () => {
  const rs = Array.from({ length: 150 }, (_, i) => reading(i, i));
  const result = sentimentRecord(rs, { SPY: bars(450).slice(100), QQQ: [], NASDAQCOM: bars(450), SP500: bars(450).slice(60) }, date(449));
  expect(result.instruments.map(i => [i.symbol, i.bars.from])).toEqual([["SPY", date(100)], ["QQQ", null], ["NASDAQCOM", date(0)], ["SP500", date(60)]]);
  expect(result.instruments[2]!.horizons.map(h => h.months)).toEqual([1, 3, 6, 12]);
  expect(result.instruments[0]!.horizons[0]!.allDays.from).toBe(date(100));
  expect(result.instruments[2]!.horizons[0]!.allDays.from).toBe(date(31));
});

test("default panel stays below 15 KB with a full gauge record and 20 sectors; detail views preserve depth", async () => {
  const root = fixture();
  try {
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ omlDir: root, benchmark: "SPY", universesFile: join(root, "universes.json") }));
    const members = Array.from({ length: 20 }, (_, i) => `SYN${String.fromCharCode(65 + i)}`);
    writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: Object.fromEntries(members.map((s, i) => [`sector-${String(i).padStart(2, "0")}`, [s]])) }));
    mkdirSync(join(root, "market-history"));
    const market = bars(500);
    for (const [i, symbol] of ["SPY", "QQQ", "RSP", "QQQE", ...members].entries()) {
      writeFileSync(join(root, "market-history", `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: market.map((b, j) => ({ ...b, close: 100 + j * (i + 1) / 100 })) } }));
    }
    const inputs = { SPY: market.slice(10), QQQ: market.slice(10), NASDAQCOM: market, SP500: market.slice(5) };
    const sentimentRoot = join(root, "sentiment");
    for (const id of [gauge]) {
      const rs = Array.from({ length: 90 }, (_, i) => ({ ...reading(i), gauge: id }));
      appendSentiment(sentimentRoot, rs);
      const dir = join(sentimentRoot, "records", id); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "record.json"), JSON.stringify(sentimentRecord(rs, inputs, date(499))));
    }
    // Legacy FRED inputs must not populate the panel.
    const { warningFixture } = await import("./fixtures/morning-warning-probe");
    mkdirSync(join(root, "cache", "fred"), { recursive: true });
    for (const [id, data] of warningFixture()) writeFileSync(join(root, "cache", "fred", `${id}.json`), JSON.stringify({ data }));
    const today = "2026-11-15";
    const future = (days: number) => new Date(Date.parse(today) + days * 864e5).toISOString().slice(0, 10);
    mkdirSync(join(sentimentRoot, "calendar"));
    writeFileSync(join(sentimentRoot, "calendar", "fixture.json"), JSON.stringify({ collectedAt: new Date().toISOString(), from: today, through: future(30),
      events: ["Jobs report", "CPI", "PCE"].map((release, i) => ({ release, date: future(i + 1), source: `https://example.test/releases/calendar?rid=${i}&vs=${today}&ve=${future(30)}` })),
      coverage: ["Jobs report", "CPI", "PCE"].map(release => ({ release, status: "source-published dates", count: 1 })) }));
    mkdirSync(join(root, "cache", "earnings"));
    for (const symbol of ["AAPL", "MSFT", "NVDA"]) writeFileSync(join(root, "cache", "earnings", `${symbol}.json`), JSON.stringify({ rows: [{ reportDate: future(4), fiscal: "synthetic quarter" }] }));
    const child = Bun.spawn(["bun", "test/fixtures/sentiment-cycle-probe.ts", "views"], { env: { ...process.env, DESK_DATA_DIR: root, DESK_SENTIMENT_SYNTHETIC_PROBE: "1", DESK_SENTIMENT_SYNTHETIC_NOW: `${today}T12:00:00Z` }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(err);
    expect(err).toBe("");
    const { summary, records, sectors } = JSON.parse(out);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(15_000);
    expect(summary.gauges).toHaveLength(1);
    expect(summary.downside.events.rows).toHaveLength(4);
    expect(summary.downside.events.rows.find((r: { what: string }) => r.what.startsWith("FOMC"))).toMatchObject({ date: "2026-12-09", status: "confirmed", source: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm" });
    expect(summary.downside.events.rows.filter((r: { status: string }) => r.status === "estimated")).toHaveLength(3);
    expect(summary.view).toBe("summary"); expect(records.view).toBe("records"); expect(sectors.view).toBe("sectors");
    for (const g of summary.gauges) {
      expect(g.record).toHaveLength(2);
      expect(g.record[0][0]).toBe("QQQ"); // The longer permitted benchmark history comes first.
      const full = records.gauges.find((r: { id: string }) => r.id === g.id).record;
      for (const row of g.record) {
        const h = full.instruments.find((i: { symbol: string }) => i.symbol === row[0]).horizons.find((h: { months: number }) => h.months === 12);
        const groups = [h.topTenth, h.bottomTenth, h.allDays];
        expect(row).toEqual([row[0], ...groups.map(r => r.meanPct), ...groups.map(r => r.n), ...groups.map(r => r.nonOverlapping), groups.some(r => r.thin)]);
      }
      expect(full.instruments.every((i: { horizons: unknown[] }) => i.horizons.length === 4)).toBe(true);
      expect(full.instruments[0].horizons[0].allDays.from).toBeTruthy();
    }
    const brief = summary.downside.carriers.sectors;
    expect(brief.strongest).toHaveLength(5); expect(brief.weakest).toHaveLength(5);
    expect(brief.strongest[0].median20d).toBeGreaterThan(brief.weakest[0].median20d);
    expect(JSON.stringify(summary.downside.carriers)).not.toContain('"constituents"');
    expect(sectors.sectors.themes).toHaveLength(20);
    expect(sectors.sectors.themes.every((r: { constituents: string[] }) => r.constituents.length === 1)).toBe(true);
    expect(sectors.sectors.presentation.detail).toBe(true);
    expect(summary.cycleInputs.morningWarning.rows).toHaveLength(6);
    expect(summary.downside.inputs).toHaveLength(6);
    expect(records.gauges.find((g: { id: string }) => g.id === "finra-margin").reason).toContain("prohibit");
    expect(compactRecord("untested")).toBe("untested");
    expect(compactRecord(sentimentRecord([reading(0)], { SPY: bars(90) }, date(89)))).toBe("untested");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

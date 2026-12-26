import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(join(tmpdir(), "desk-event-study-")), dataDir = join(dir, "desk"), source = join(dir, "source");
const dates: string[] = [];
for (let t = Date.parse("2026-01-02T12:00:00Z"); dates.length < 320; t += 864e5)
  if (![0, 6].includes(new Date(t).getUTCDay())) dates.push(new Date(t).toISOString().slice(0, 10));
const put = (file: string, data: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(data)); };
const bars = (symbol: string, closes: number[], hole = -1) => put(join(source, "data/market-history", symbol.toLowerCase() + ".json"), { series: { TRADES: closes.flatMap((close, i) => i === hole ? [] : [{ date: dates[i], open: close, high: close + 1, low: close - 1, close, volume: 1000 }]) } });
const sec = (name: string, text: string) => put(join(dataDir, "cache/sec", name), { at: 0, text });
const f4 = (owners: number[], txDate: string, code = "P", issuer = 1) => `<ownershipDocument><issuer><issuerCik>${issuer}</issuerCik></issuer>${owners.map((cik) => `<reportingOwner><reportingOwnerId><rptOwnerCik>${cik}</rptOwnerCik><rptOwnerName>Synthetic owner ${cik}</rptOwnerName></reportingOwnerId></reportingOwner>`).join("")}<nonDerivativeTable><nonDerivativeTransaction><transactionDate><value>${txDate}</value></transactionDate><transactionCoding><transactionCode>${code}</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>100</value></transactionShares><transactionPricePerShare><value>10</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts></nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;
const client = new Client({ name: "event-study-fixture", version: "1.0" });
beforeAll(async () => {
  put(join(dataDir, "desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 5, reserveFloor: 0 } });
  put(join(dataDir, "universes.json"), { universes: { test_theme: ["AAA", "BBB", "HOLE"], _theme_etfs: ["BENCH"], inverse: ["INVERSE"] } });
  bars("BENCH", Array.from({ length: 65 }, (_, i) => 100 + i));
  bars("AAA", Array.from({ length: 65 }, (_, i) => 100 + i * 2)); bars("BBB", Array.from({ length: 65 }, (_, i) => 100 - i / 2));
  bars("HOLE", Array.from({ length: 65 }, (_, i) => 100 + i), 2);
  const earnings = [
    { reportDate: dates[0], reportTime: "before open", reportedEPS: 1.5, estimatedEPS: 1 },
    { reportDate: dates[5], reportTime: "after close", reportedEPS: 2, estimatedEPS: 1 },
    { reportDate: dates[10], reportTime: "during market hours", reportedEPS: 1.2, estimatedEPS: 1 },
    { reportDate: dates[15], reportTime: "before open", reportedEPS: null, estimatedEPS: 1 },
    { reportDate: dates[20], reportTime: "before open", reportedEPS: 0, estimatedEPS: -1 },
    { reportDate: dates[25], reportTime: "after close", reportedEPS: -1, estimatedEPS: -.5 },
    { reportDate: dates[30], reportTime: "before open", reportedEPS: 1, estimatedEPS: 1 },
    { reportDate: dates[35], reportTime: "before open", reportedEPS: 2, estimatedEPS: null },
  ];
  put(join(dataDir, "cache/earnings/AAA.json"), { fetched: "2010-01-01", rows: earnings });
  sec("company_tickers.json", JSON.stringify({ "0": { cik_str: 1, ticker: "AAA" }, "1": { cik_str: 2, ticker: "BBB" } }));
  const refs = [
    { form: "4", day: 1, owners: [1111], tx: 0 }, { form: "4", day: 5, owners: [2222], tx: 1 },
    { form: "4", day: 6, owners: [1111, 3333], tx: 5 }, { form: "4/A", day: 10, owners: [2222], tx: 5 },
    { form: "4", day: 11, owners: [4444], tx: 10 },
  ];
  const recent = { form: refs.map((r) => r.form), filingDate: refs.map((r) => dates[r.day]), accessionNumber: refs.map((_, i) => `0000000001-26-${String(i + 1).padStart(6, "0")}`), primaryDocument: refs.map(() => "form4.xml") };
  sec("submissions-0000000001.json", JSON.stringify({ filings: { recent, files: [{ name: "uncached-archive.json", filingFrom: "2020-01-01", filingTo: "2025-12-31" }] } }));
  refs.forEach((r, i) => sec(`f4-${recent.accessionNumber[i]}.json`, f4(r.owners, dates[r.tx]!)));
  sec("submissions-0000000002.json", JSON.stringify({ filings: { recent: { form: ["4"], filingDate: [dates[5]], accessionNumber: ["0000000002-26-000001"], primaryDocument: ["form4.xml"] } } }));
  sec("f4-0000000002-26-000001.json", f4([5555, 6666], dates[1]!, "P", 2));
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "--preload", "./test/fixtures/event-study-network.ts", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dataDir, OML_DIR: source, MARKETDATA_API_TOKEN: "synthetic-fixture-token" }, stderr: "pipe" });
  transport.stderr?.on("data", (chunk) => process.stderr.write(chunk));
  await client.connect(transport);
});
afterAll(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
async function study(args: Record<string, unknown>) {
  const result = await client.callTool({ name: "event_study", arguments: args });
  expect(result.isError).toBeFalsy(); expect(existsSync(join(dataDir, "network-attempts.txt"))).toBe(false);
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const custom = [{ symbol: "aaa", date: "2026-01-02" }, { symbol: "BBB", date: "2026-01-02" }, { symbol: "AAA", date: "2026-03-27" }, { symbol: "AAA", date: "2026-01-02" }];
test("MCP custom study returns literal paired statistics, mature counts and dated sample, without counting duplicates", async () => {
  const r = await study({ events: custom });
  expect(r.sample).toEqual({ eventsFound: 4, events: 3, duplicateEventsRemoved: 1, from: "2026-01-02", to: "2026-03-27", baseFrom: "2026-01-02", baseTo: "2026-03-27" });
  expect(r.horizons.map((h: any) => [h.sessions, h.fullForwardWindows, h.incompleteForwardWindows])).toEqual([[1, 3, 0], [5, 2, 1], [20, 2, 1], [60, 2, 1]]);
  expect(r.horizons[2].raw).toEqual({ count: 2, medianPct: 15, meanPct: 15, hitRatePct: 50, p10Pct: -5, p90Pct: 35 });
  expect(r.horizons[2].relative).toEqual({ count: 2, medianPct: -5, meanPct: -5, hitRatePct: 50, p10Pct: -25, p90Pct: 15 });
  expect(r.horizons[3].relative).toEqual({ count: 2, medianPct: -15, meanPct: -15, hitRatePct: 50, p10Pct: -75, p90Pct: 45 });
});
test("detail pagination changes only dated case rows, not the full statistics or denominators", async () => {
  const r = await study({ events: custom, detail: true, limit: 2 });
  expect(r.pagination).toEqual({ offset: 0, limit: 2, total: 3, nextOffset: 2 }); expect(r.cases.map((c: any) => c.symbol)).toEqual(["AAA", "BBB"]);
  expect(r.cases[0].returns[20]).toEqual({ through: "2026-01-30", rawPct: 40, benchmarkPct: 20, relativePct: 20 });
  const p = await study({ events: custom, detail: true, offset: 2, limit: 2 });
  expect(p.cases[0].returns[20]).toEqual({ unavailable: "insufficient_forward_sessions" }); expect(p.horizons).toEqual(r.horizons);
});
test("overlapping same-symbol observations remain counted, with explicit pair counts per horizon", async () => {
  const r = await study({ events: [{ symbol: "AAA", date: "2026-01-02" }, { symbol: "AAA", date: "2026-01-05" }] });
  expect(r.horizons.map((h: any) => [h.sessions, h.overlappingEvents, h.overlappingPairs])).toEqual([[1, 0, 0], [5, 2, 1], [20, 2, 1], [60, 2, 1]]);
  expect(r.horizons[2].relative.medianPct).toBe(19.7069); expect(r.limits.sameSymbolOverlapRetained).toBe(true);
});
test("a missing interior symbol session does not compress a five-session forward window", async () => {
  const r = await study({ events: [{ symbol: "HOLE", date: "2026-01-02" }], detail: true });
  expect(r.horizons.map((h: any) => h.fullForwardWindows)).toEqual([1, 0, 0, 0]);
  expect(r.cases[0].returns[5]).toEqual({ unavailable: "missing_symbol_session" }); expect(r.horizons[1].relative.medianPct).toBeNull();
  expect(r.limits.historyBySymbol).toEqual([{ symbol: "HOLE", sessions: 64, from: "2026-01-02", to: "2026-04-02" }]);
});
test("missing/too-old bases stay absent and per-symbol actual history remains visible", async () => {
  const r = await study({ events: [{ symbol: "AAA", date: "2025-12-01" }, { symbol: "NONE", date: "2026-01-02" }], detail: true });
  expect(r.horizons[2].unavailableCounts).toEqual({ base_close_unavailable: 2 });
  expect(r.horizons[2].raw).toEqual({ count: 0, medianPct: null, meanPct: null, hitRatePct: null, p10Pct: null, p90Pct: null });
  expect(r.limits.historyBySymbol).toEqual([{ symbol: "AAA", sessions: 65, from: "2026-01-02", to: "2026-04-02" }, { symbol: "NONE", sessions: 0, from: null, to: null }]);
  expect(r.cases[0].baseDate).toBeNull();
});
test("a non-session custom date starts on the next observed close, not the prior one", async () => {
  const r = await study({ events: [{ symbol: "AAA", date: "2026-01-03" }], detail: true });
  expect(r.cases[0].baseDate).toBe("2026-01-05"); expect(r.cases[0].returns[1]).toEqual({ through: "2026-01-06", rawPct: 1.9608, benchmarkPct: .9901, relativePct: .9707 });
});
test("cached earnings surprise signs, zero actual EPS and release timing produce literal post-reaction outcomes", async () => {
  const r = await study({ preset: "earnings_surprises", detail: true });
  expect(r.coverage).toMatchObject({ symbolsRequested: 3, missingEarningsCaches: 2, unknownEarningsTiming: 1, missingSurpriseValues: 1 });
  expect(r.cases.map((c: any) => [c.date, c.baseDate, c.evidence.surpriseSign])).toEqual([["2026-01-02", "2026-01-02", "positive"], ["2026-01-09", "2026-01-12", "positive"], ["2026-01-30", "2026-01-30", "positive"]]);
  expect(r.cases[1].evidence.reactionPct).toBe(1.8182); expect(r.cases[2].evidence.surpriseEPS).toBe(1);
  expect(r.horizons[2].relative).toEqual({ count: 3, medianPct: 16.8464, meanPct: 16.2504, hitRatePct: 100, p10Pct: 12.8931, p90Pct: 19.3693 });
  expect(r.horizons[3].fullForwardWindows).toBe(1); expect(r.limits.universeBasis).toBe("today's configured theme universe");
});
test("negative and zero earnings surprises can be selected without a coded trading judgment", async () => {
  const negative = await study({ preset: "earnings_surprises", symbols: ["AAA"], surpriseSign: "negative", detail: true });
  expect(negative.sample.events).toBe(1); expect(negative.cases[0].baseDate).toBe("2026-02-09"); expect(negative.horizons[2].relative.medianPct).toBe(10.4428);
  const zero = await study({ preset: "earnings_surprises", symbols: ["AAA"], surpriseSign: "zero", detail: true }); expect(zero.sample.events).toBe(1); expect(zero.cases[0].evidence.surpriseEPS).toBe(0);
});
test("cached insider clusters use public filing dates, independent groups and amendments known at that date", async () => {
  const r = await study({ preset: "insider_clusters", detail: true });
  expect(r.cases.map((c: any) => [c.symbol, c.date, c.baseDate, c.evidence.independentPurchaseGroups])).toEqual([["AAA", "2026-01-09", "2026-01-12", 2], ["AAA", "2026-01-19", "2026-01-20", 2]]);
  expect(r.horizons[2].relative.medianPct).toBe(15.6236); expect(r.horizons[2].fullForwardWindows).toBe(2); expect(r.horizons[2].overlappingPairs).toBe(1);
  expect(r.coverage.insiderHistory).toMatchObject({ recentFilingsAdded: 6, missingSubmissions: 1, missingArchives: 1, amendedPurchasesExcluded: 1 });
});
test("date filters preserve earlier insider evidence needed to establish the later cluster", async () => {
  const r = await study({ preset: "insider_clusters", from: "2026-01-19", to: "2026-01-19", detail: true });
  expect(r.sample.events).toBe(1); expect(r.cases[0].date).toBe("2026-01-19"); expect(r.horizons[2].relative.medianPct).toBe(14.4009);
});
test("opening-gap direction filters literal observed open versus preceding benchmark-session close", async () => {
  const closes = Array.from({ length: 65 }, (_, i) => 100 + i * 2);
  put(join(source, "data/market-history/gap.json"), { series: { TRADES: closes.map((close, i) => ({ date: dates[i], open: i === 3 ? 114.4 : i === 9 ? 104.4 : close, close })) } });
  const r = await study({ preset: "large_gaps", symbols: ["GAP"], gapPct: 5, gapDirection: "up", detail: true });
  expect(r.sample.events).toBe(1); expect(r.cases[0].date).toBe("2026-01-07"); expect(r.cases[0].evidence.gapPct).toBe(10); expect(r.horizons[2].relative.medianPct).toBe(18.3184);
  const both = await study({ preset: "large_gaps", symbols: ["GAP"], gapPct: 5 }); expect(both.sample.events).toBe(2);
});
test("new closing highs require all prior 252 sessions and exclude ties", async () => {
  try {
    bars("BENCH", Array.from({ length: 320 }, (_, i) => 100 + i));
    bars("HIGH", Array.from({ length: 320 }, (_, i) => i === 252 || i === 253 ? 101 : i === 254 ? 102 : 100));
    const r = await study({ preset: "new_highs", symbols: ["HIGH"], detail: true });
    expect(r.sample.events).toBe(2); expect(r.cases.map((c: any) => c.evidence.previousSessions)).toEqual([252, 252]);
    expect(r.horizons[2].fullForwardWindows).toBe(2); expect(r.horizons[2].relative.medianPct).toBe(-7.1412);
  } finally { bars("BENCH", Array.from({ length: 65 }, (_, i) => 100 + i)); }
});
test("empty cached-source samples return absence and literal source-coverage counts without network", async () => {
  const r = await study({ preset: "earnings_surprises", symbols: ["NONE"] });
  expect(r.sample).toEqual({ eventsFound: 0, events: 0, duplicateEventsRemoved: 0, from: null, to: null, baseFrom: null, baseTo: null });
  expect(r.coverage.missingEarningsCaches).toBe(1); expect(r.horizons[2].fullForwardWindows).toBe(0); expect(r.creditsUsed).toBe(0);
});
test("ambiguous input is rejected through the MCP schema/handler rather than silently picking a sample", async () => {
  const result = await client.callTool({ name: "event_study", arguments: { preset: "new_highs", events: [{ symbol: "AAA", date: "2026-01-02" }] } });
  expect(result.isError).toBe(true); expect((result.content as { text: string }[])[0]!.text).toBe("Error: Provide either events or preset.");
});

test("zero excess returns are not counted as hits, and one-point quantiles stay literal", async () => {
  const r = await study({ events: [{ symbol: "BENCH", date: "2026-01-02" }] });
  expect(r.horizons[2].relative).toEqual({ count: 1, medianPct: 0, meanPct: 0, hitRatePct: 0, p10Pct: 0, p90Pct: 0 });
  expect(r.horizons[2].raw.hitRatePct).toBe(100);
});
test("missing benchmark history returns dated absence instead of inventing a session calendar", async () => {
  const file = join(source, "data/market-history/bench.json"), original = readFileSync(file);
  try {
    rmSync(file);
    const r = await study({ events: [{ symbol: "AAA", date: "2026-01-02" }] });
    expect(r.limits.benchmarkHistory).toEqual({ sessions: 0, from: null, to: null });
    expect(r.horizons[2].unavailableCounts).toEqual({ benchmark_history_unavailable: 1 }); expect(r.horizons[2].fullForwardWindows).toBe(0);
  } finally { writeFileSync(file, original); }
});

// Only synthetic public filings and prices. Stored and recent paths deliberately
// disagree on the duplicated accession: richer verified history must win.
const purchase = (symbol: string, cik: string, accession: string, filed: string, owner: string) => ({
  cik, symbols: [symbol], company: "Synthetic Company", ref: { form: "4", filed, accession, doc: "form4.xml" },
  source: `https://www.sec.gov/Archives/edgar/data/${cik}/${accession}.txt`, dataset: "synthetic-as-filed.tsv",
  footnotes: { F1: "Synthetic retained evidence." }, planFlagReported: false,
  data: { owners: [{ cik: owner, name: "Synthetic Owner", role: "Director" }], planned10b5_1: false,
    transactions: [{ date: filed, code: "P", shares: 100, price: 10, acquired: true }] },
});
async function historyFixture(fn: () => Promise<void>, filings: ReturnType<typeof purchase>[]) {
  const file = join(dataDir, "insider-history/2026-Q1.json");
  put(file, { version: 1, quarter: "2026-Q1", complete: false, unresolved: 1, indexFilings: filings.length,
    observedAt: "2026-04-03T00:00:00Z", indexSource: "synthetic-index", datasetSource: "synthetic-as-filed.tsv",
    targets: [...new Set(filings.map((f) => f.symbols[0]))].map((symbol) => ({ symbol, from: dates[0], through: dates[64], sessions: 65 })), filings });
  try { await fn(); } finally { rmSync(file); }
}
const older = purchase("WIRE", "11", "0000000011-26-000001", "2026-01-01", "111");
const newer = purchase("WIRE", "11", "0000000011-26-000002", "2026-01-02", "222");
function wireBars() {
  bars("WIRE", Array.from({ length: 65 }, (_, i) => 100 + 2 * i));
  bars("COHORT", Array.from({ length: 65 }, (_, i) => 100 - .5 * i));
}
test("stored-only clusters retain primary provenance and literal aligned 20/60-session returns", async () => {
  wireBars();
  await historyFixture(async () => {
    const r = await study({ preset: "insider_clusters", symbols: ["WIRE"], detail: true });
    expect(r.sample.events).toBe(1); expect(r.cases[0].baseDate).toBe("2026-01-05");
    expect(r.cases[0].returns[20]).toEqual({ through: "2026-02-02", rawPct: 39.2157, benchmarkPct: 19.802, relativePct: 19.4137 });
    expect(r.cases[0].returns[60]).toEqual({ through: "2026-03-30", rawPct: 117.6471, benchmarkPct: 59.4059, relativePct: 58.2411 });
    expect(r.cases[0].evidence.purchases[0]).toMatchObject({ dataset: "synthetic-as-filed.tsv", footnotes: { F1: "Synthetic retained evidence." } });
    expect(r.coverage.insiderHistory).toMatchObject({ storedFilings: 2, purchaseRows: 2, recentFilingsAdded: 0, missingSubmissions: 1 });
    expect(r.coverage.insiderHistory.quarters[0]).toMatchObject({ quarter: "2026-Q1", complete: false, unresolved: 1 });
  }, [older, newer]);
});
test("history and recent XML form one boundary cluster without duplicate buyers or future amendment look-ahead", async () => {
  wireBars();
  const companies = readFileSync(join(dataDir, "cache/sec/company_tickers.json"));
  try {
    sec("company_tickers.json", JSON.stringify({ "0": { cik_str: 11, ticker: "WIRE" } }));
    const refs = [older.ref, newer.ref, { form: "4/A", filed: "2026-01-09", accession: "0000000011-26-000003", doc: "form4.xml" }];
    sec("submissions-0000000011.json", JSON.stringify({ filings: { recent: { form: refs.map((r) => r.form), filingDate: refs.map((r) => r.filed), accessionNumber: refs.map((r) => r.accession), primaryDocument: refs.map((r) => r.doc) } } }));
    sec(`f4-${older.ref.accession}.json`, f4([222], "2026-01-01", "P", 11));
    sec(`f4-${newer.ref.accession}.json`, f4([222], "2026-01-02", "P", 11));
    sec(`f4-${refs[2]!.accession}.json`, f4([222], "2026-01-02", "S", 11).replace("<ownershipDocument>", "<ownershipDocument><dateOfOriginalSubmission>2026-01-02</dateOfOriginalSubmission>"));
    await historyFixture(async () => {
      const r = await study({ preset: "insider_clusters", symbols: ["WIRE"], detail: true });
      expect(r.sample.events).toBe(1); expect(r.cases[0].date).toBe("2026-01-02");
      expect(r.cases[0].evidence.independentPurchaseGroups).toBe(2);
      expect(r.cases[0].evidence.purchases.map((p: any) => p.owners.map((o: any) => o.cik))).toEqual([["111"], ["222"]]);
      expect(r.coverage.insiderHistory).toMatchObject({ duplicateFilingsIgnored: 1, recentFilingsAdded: 2, amendedPurchasesExcluded: 1 });
      const before = await study({ preset: "insider_clusters", symbols: ["WIRE"], to: "2026-01-02", detail: true });
      expect(before.cases).toEqual(r.cases); expect(before.coverage.insiderHistory.recentFilingsAdded).toBe(1);
    }, [older]);
  } finally { writeFileSync(join(dataDir, "cache/sec/company_tickers.json"), companies); }
});
test("two versus three-plus reporting-group cohorts expose literal paired statistics and denominators", async () => {
  wireBars();
  const cohort = ["333", "444", "555"].map((owner, i) => purchase("COHORT", "12", `0000000012-26-00000${i + 1}`, "2026-01-02", owner));
  await historyFixture(async () => {
    const r = await study({ preset: "insider_clusters", symbols: ["WIRE", "COHORT"] });
    expect(r.byClusterSize.map((c: any) => [c.independentPurchaseGroups, c.events, c.horizons[2].fullForwardWindows, c.horizons[3].fullForwardWindows])).toEqual([["2", 1, 1, 1], ["3+", 1, 1, 1]]);
    expect(r.horizons[2].relative).toEqual({ count: 2, medianPct: -5.2193, meanPct: -5.2193, hitRatePct: 50, p10Pct: -24.9256, p90Pct: 14.4871 });
    expect(r.horizons[3].relative).toEqual({ count: 2, medianPct: -15.6578, meanPct: -15.6578, hitRatePct: 50, p10Pct: -74.7769, p90Pct: 43.4613 });
    expect(r.byClusterSize[0].horizons[2].relative.medianPct).toBe(19.4137);
    expect(r.byClusterSize[1].horizons[2].relative.medianPct).toBe(-29.8522);
    expect(r.byMarketCap).toEqual({ available: false, reason: "point_in_time_market_cap_not_in_event_sources" });
  }, [older, newer, ...cohort]);
});
test("default insider universe retains stored historical symbols outside today's themes", async () => {
  wireBars();
  await historyFixture(async () => {
    const r = await study({ preset: "insider_clusters", to: "2026-01-02", detail: true });
    expect(r.cases.map((c: any) => c.symbol)).toEqual(["WIRE"]);
    expect(r.limits.universeBasis).toBe("current themes plus stored insider-history symbols");
    expect(r.limits.historyBySymbol).toEqual([{ symbol: "WIRE", sessions: 65, from: "2026-01-02", to: "2026-04-02" }]);
  }, [older, newer]);
});
test("same ticker/date clusters from separate historical issuers remain separate and overlap is reported", async () => {
  bars("REUSE", Array.from({ length: 65 }, (_, i) => 100 + i));
  const filings = ["21", "22"].flatMap((cik) => ["111", "222"].map((owner, i) => purchase("REUSE", cik, `00000000${cik}-26-00000${i + 1}`, "2026-01-02", owner)));
  await historyFixture(async () => {
    const r = await study({ preset: "insider_clusters", symbols: ["REUSE"], detail: true });
    expect(r.sample).toMatchObject({ events: 2, duplicateEventsRemoved: 0 });
    expect(r.cases.map((c: any) => c.evidence.cik)).toEqual(["21", "22"]);
    expect(r.horizons[2]).toMatchObject({ fullForwardWindows: 2, overlappingEvents: 2, overlappingPairs: 1 });
    expect(r.horizons[2].relative).toEqual({ count: 2, medianPct: 0, meanPct: 0, hitRatePct: 0, p10Pct: 0, p90Pct: 0 });
  }, filings);
});
test("cached XML with wrong or absent issuer cannot complete a stored boundary cluster", async () => {
  const companies = readFileSync(join(dataDir, "cache/sec/company_tickers.json"));
  try {
    sec("company_tickers.json", JSON.stringify({ "0": { cik_str: 31, ticker: "GUARD" } }));
    const refs = ["0000000031-26-000002", "0000000031-26-000003"];
    sec("submissions-0000000031.json", JSON.stringify({ filings: { recent: { form: ["4", "4"], filingDate: ["2026-01-02", "2026-01-02"], accessionNumber: refs, primaryDocument: ["form4.xml", "form4.xml"] } } }));
    sec(`f4-${refs[0]}.json`, f4([222], "2026-01-02", "P", 999));
    sec(`f4-${refs[1]}.json`, f4([333], "2026-01-02").replace(/<issuer>.*?<\/issuer>/, ""));
    await historyFixture(async () => {
      const r = await study({ preset: "insider_clusters", symbols: ["GUARD"] });
      expect(r.sample.events).toBe(0);
      expect(r.coverage.insiderHistory).toMatchObject({ storedFilings: 1, recentFilingsAdded: 0, issuerMismatch: 1, issuerUnreported: 1 });
    }, [purchase("GUARD", "31", "0000000031-26-000001", "2026-01-01", "111")]);
  } finally { writeFileSync(join(dataDir, "cache/sec/company_tickers.json"), companies); }
});


test("later stored filings cannot erase an earlier cluster supplied by recent caches", async () => {
 wireBars();
 const companies=readFileSync(join(dataDir,"cache/sec/company_tickers.json"));
 try {
  sec("company_tickers.json",JSON.stringify({"0":{cik_str:11,ticker:"WIRE"}}));
  sec("submissions-0000000011.json",JSON.stringify({filings:{recent:{form:["4"],filingDate:["2026-01-02"],accessionNumber:[newer.ref.accession],primaryDocument:["form4.xml"]}}}));
  sec(`f4-${newer.ref.accession}.json`,f4([222],"2026-01-02","P",11));
  await historyFixture(async()=>{
   const past=await study({preset:"insider_clusters",symbols:["WIRE"],to:"2026-01-31",detail:true});
   const all=await study({preset:"insider_clusters",symbols:["WIRE"],detail:true});
   expect(past.cases.map((c:any)=>c.date)).toEqual(["2026-01-02"]);
   expect(all.cases.filter((c:any)=>c.date<="2026-01-31")).toEqual(past.cases);
  },[older,purchase("WIRE","11","0000000011-26-000004","2026-04-01","333")]);
 }finally{writeFileSync(join(dataDir,"cache/sec/company_tickers.json"),companies);}
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { withCachedData } from "../src/data/access";
import { ASIA_ROWS, asiaLine, asiaOvernight, asiaRows, lastTwoCloses } from "../src/data/asia-overnight";

// Every price is invented. The desk zone is pinned so the quote times read the same everywhere.
const cfg = config(), previousZone = cfg.timeZone, previousSources = cfg.ownTermsSources;
beforeAll(() => { cfg.ownTermsSources = ["yahoo"]; cfg.timeZone = "Europe/Berlin"; });
afterAll(() => { cfg.ownTermsSources = previousSources; cfg.timeZone = previousZone; rmSync(root, { recursive: true, force: true }); });
const root = mkdtempSync(join(tmpdir(), "asia-overnight-"));
let reads = 0;
const fresh = () => { const dir = join(root, String(reads++)); mkdirSync(dir); return dir; };

const s = (iso: string) => Date.parse(iso) / 1000;
const now = Date.parse("2026-12-15T06:05:00Z"); // 07:05 in Berlin
const DAYS = [s("2026-12-11T00:00:00Z"), s("2026-12-14T00:00:00Z"), s("2026-12-15T00:00:00Z")];
const daily = (closes: Record<string, number[]>): Record<string, unknown> => Object.fromEntries(ASIA_ROWS.map(r => [r.symbol,
  { symbol: r.symbol, timestamp: DAYS, close: closes[r.symbol] ?? [100, 100, 99], chartPreviousClose: 1 }]));
const intraday = (at = s("2026-12-15T05:02:55Z")): Record<string, unknown> => Object.fromEntries(ASIA_ROWS.map(r => [r.symbol,
  { symbol: r.symbol, timestamp: [at - 600, at - 300, at], close: [1, 1, 1] }]));

test("each change is the last daily close against the one before, never the window's previous close", () => {
  const rows = asiaRows(daily({ "^KS11": [5300, 5100, 4900], "KRW=X": [1320, 1324, 1340] }), intraday());
  expect(rows[0]).toEqual({ symbol: "^KS11", label: "Korean index", changePct: -3.92, close: 4900, previousClose: 5100, quoteTime: "2026-12-15T05:02:55.000Z" });
  const line = asiaLine(rows, now);
  expect(line).toStartWith("Asia overnight, against each previous close (quote times CET): Korean index -3.9% (06:02), SK Hynix -1.0% (06:02)");
  expect(line).toEndWith("won 1,340 per dollar, +1.2%, a weaker won (06:02).");
});

test("a falling won rate reads as a stronger won, and an older session carries its weekday", () => {
  const answer = daily({ "KRW=X": [1340, 1324, 1320] });
  answer["^N225"] = { timestamp: DAYS.slice(0, 2), close: [200, 210] };
  const later = intraday();
  later["^N225"] = { timestamp: [s("2026-12-14T06:30:00Z")], close: [210] };
  const line = asiaLine(asiaRows(answer, later), now);
  expect(line).toContain("Nikkei +5.0% (Mon 07:30)");
  expect(line).toContain("won 1,320 per dollar, -0.3%, a stronger won (06:02)");
});

test("a same-session duplicate bar keeps the later close; a missing symbol says no reading", () => {
  expect(lastTwoCloses({ timestamp: [...DAYS, DAYS[2]! + 3600], close: [100, 110, 120, 121] })).toEqual({ previous: 110, last: 121, lastAt: DAYS[2]! + 3600 });
  expect(lastTwoCloses({ timestamp: DAYS, close: [100, null, null] })).toBeUndefined();
  const answer = daily({}); delete answer["005930.KS"];
  expect(asiaLine(asiaRows(answer, intraday()), now)).toContain("Samsung no reading");
});

test("a quote more than a day past the last daily bar is not dressed as today's change", () => {
  const answer = daily({}); answer["^HSI"] = { timestamp: DAYS.slice(0, 2), close: [100, 90] };
  expect(asiaRows(answer, intraday()).find(r => r.symbol === "^HSI")).toEqual({ symbol: "^HSI", label: "Hang Seng", unavailable: "Yahoo's daily bars miss the latest session." });
});

test("no quote times leaves the changes and says the time is unknown", async () => {
  const result = await asiaOvernight({ now: () => now, read: async q => q.range === "5d" ? daily({}) : undefined });
  expect("line" in result && result.line).toContain("Korean index -1.0% (time unknown)");
  expect(await asiaOvernight({ read: async () => undefined })).toEqual({ unavailable: "Yahoo gave no daily closes for the Asian markets." });
});

test("a read cut off by the total limit says so, the queue wait included, rather than blame Yahoo's closes", async () => {
  const result = await asiaOvernight({ totalMs: 2_000, read: async () => { await Bun.sleep(2_050); return undefined; } });
  expect(result).toEqual({ unavailable: "The Asian markets read did not finish within 2 seconds, the wait in the shared Yahoo queue included." });
});

test("stored-only reads make no request", async () => {
  let asked = 0;
  expect(await withCachedData(() => asiaOvernight({ read: async () => { asked++; return daily({}); } })))
    .toEqual({ unavailable: "Stored-only read: no live Yahoo request is made." });
  expect(asked).toBe(0);
});

test("two spark reads for all rows: daily closes, then the five-minute read for the quote time", async () => {
  // The Yahoo gate spaces the two reads; the injected sleep moves the clock instead of waiting.
  const urls: string[] = []; let clock = now;
  const result = await asiaOvernight({ now: () => now, policy: { stateDir: fresh(), now: () => clock, sleep: async (ms: number) => { clock += ms; },
    fetch: async (url: string) => { urls.push(url); return Response.json(url.includes("interval=1d") ? daily({}) : intraday()); } } });
  expect(urls.map(u => new URL(u).searchParams.toString())).toEqual([
    `symbols=${encodeURIComponent(ASIA_ROWS.map(r => r.symbol).join(","))}&range=5d&interval=1d`,
    `symbols=${encodeURIComponent(ASIA_ROWS.map(r => r.symbol).join(","))}&range=1d&interval=5m`]);
  expect(urls[0]).toStartWith("https://query1.finance.yahoo.com/v8/finance/spark?");
  expect("rows" in result && result.rows.length).toBe(8);
});

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EURO_SYMBOL, NO_LIVE_EURO, euroNow, euroQuoteRow, krakenEuro } from "../src/data/euro-live";
import type { IBKRResult } from "../src/data/ibkr-market";
import type { Quote } from "../src/data/marketdata";

const root = mkdtempSync(join(tmpdir(), "euro-live-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The clock is frozen, so a shared pacing state would hold every later read past its deadline: one state folder per read.
let reads = 0;
const fresh = () => { const dir = join(root, String(reads++)); mkdirSync(dir); return dir; };
const at = Date.parse("2026-12-10T12:00:00Z");
const book = (bid: string, ask: string) => ({ error: [], result: { ZEURZUSD: { a: [ask, "1", "1.000"], b: [bid, "1", "1.000"], c: ["1.1000", "5"] } } });
const kraken = (answer: () => Promise<Response> | Response, timeoutMs?: number) => {
  const urls: string[] = [];
  return { urls, read: () => krakenEuro({ now: () => at, timeoutMs, httpPolicy: { stateDir: fresh(), now: () => at, sleep: async () => {},
    fetch: async (url: string) => { urls.push(url); return answer(); } } }) };
};

test("a good book gives the midpoint with the spread, the read time and Kraken as the source", async () => {
  const k = kraken(() => Response.json(book("1.0864", "1.0866")));
  expect(await k.read()).toEqual({ rate: 1.0865, bid: 1.0864, ask: 1.0866, spread: 0.0002, spreadPct: 0.0184,
    source: "Kraken EUR/USD order book, midpoint of the best bid and ask", updated: "2026-12-10T12:00:00.000Z",
    timeBasis: "When the desk read it; Kraken's ticker carries no time of its own." });
  expect(k.urls).toEqual(["https://api.kraken.com/0/public/Ticker?pair=EURUSD"]);
});

test("a crossed or wide book, a bad or empty answer, an error status and a Kraken error give no number", async () => {
  const cases: [() => Response, RegExp][] = [
    [() => Response.json(book("1.0870", "1.0860")), /crossed/],
    [() => Response.json(book("1.0800", "1.0900")), /too wide/],
    [() => Response.json({ error: [], result: {} }), /no EUR\/USD book/],
    [() => Response.json({ error: ["EQuery:Unknown asset pair"] }), /no EUR\/USD book/],
    [() => Response.json({ error: [], result: { ZEURZUSD: { a: ["x"], b: ["1.08"] } } }), /no bid and ask/],
    [() => Response.json({ error: [], result: { ZEURZUSD: { a: [], b: [] } } }), /no EUR\/USD book/],
    [() => Response.json(book("0", "1.0866")), /no bid and ask/],
    [() => new Response("not json", { status: 200 }), /Kraken/],
    [() => new Response("", { status: 503 }), /HTTP 503/],
  ];
  for (const [answer, reason] of cases) {
    const r = await kraken(answer).read();
    expect(r).not.toHaveProperty("rate");
    expect((r as { unavailable: string }).unavailable).toMatch(reason);
  }
});

test("a Kraken that never answers is unavailable within the timeout", async () => {
  const k = krakenEuro({ now: () => at, timeoutMs: 50, httpPolicy: { stateDir: fresh(), now: () => at, sleep: async () => {},
    fetch: (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason))) } });
  const started = performance.now();
  expect(await k).toEqual({ unavailable: "Kraken: no answer in time." });
  expect(performance.now() - started).toBeLessThan(2000);
});

const ibkrQuote = (bid?: number, ask?: number): IBKRResult<Quote> =>
  ({ value: { symbol: "EUR.USD", bid, ask, updated: "2026-12-10T11:59:58.000Z", source: "ibkr" } as Quote });

test("each euro spelling routes to IBKR first and Kraken second", async () => {
  for (const s of ["EURUSD", "eur.usd", "EURUSD=X", "EUR/USD"]) expect(EURO_SYMBOL.test(s)).toBe(true);
  for (const s of ["EUR", "EURUSDX", "EURGBP", "FXE", "EUR-USD"]) expect(EURO_SYMBOL.test(s)).toBe(false);
  let krakenCalls = 0;
  const live = await euroQuoteRow("EURUSD", { ibkr: async () => ibkrQuote(1.0860, 1.0862), kraken: async () => { krakenCalls++; return { unavailable: "x" }; } });
  expect(live).toMatchObject({ symbol: "EURUSD", last: 1.0861, bid: 1.086, ask: 1.0862, updated: "2026-12-10T11:59:58.000Z" });
  expect(live.source).toContain("IBKR");
  expect(live).not.toHaveProperty("timing");
  expect(krakenCalls).toBe(0);
  // IBKR down, or giving a crossed book, falls to Kraken.
  for (const ibkr of [async () => ({ unavailable: "IBKR gateway is not connected." }), async () => ibkrQuote(1.09, 1.08), async () => ibkrQuote(undefined, 1.08)]) {
    const row = await euroQuoteRow("EUR/USD", { ibkr, kraken: () => kraken(() => Response.json(book("1.0864", "1.0866"))).read() });
    expect(row).toMatchObject({ symbol: "EUR/USD", last: 1.0865, spread: 0.0002, updated: "2026-12-10T12:00:00.000Z" });
    expect(row.source).toContain("Kraken");
  }
});

test("both failing gives the plain error, each source's reason and no last", async () => {
  const row = await euroQuoteRow("EURUSD=X", { ibkr: async () => ({ unavailable: "IBKR gateway is not connected." }),
    kraken: () => kraken(() => new Response("", { status: 503 })).read() });
  expect(row).toEqual({ symbol: "EURUSD=X", error: NO_LIVE_EURO, reasons: ["IBKR gateway is not connected.", "Kraken HTTP 503."] });
  expect(await euroNow({ ibkr: async () => ({}), kraken: async () => ({ unavailable: "Kraken: no answer in time." }) }))
    .toEqual({ unavailable: NO_LIVE_EURO, reasons: ["IBKR gave no euro rate.", "Kraken: no answer in time."] });
});

type Row = { symbol: string; last?: number; source?: string; error?: string; timing?: unknown; spread?: number };
async function probe(mode: string): Promise<{ quotes: Row[]; requests: string[] }> {
  const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/quotes-euro-probe.ts"), mode], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out);
}

test("quotes answers every euro spelling from Kraken when IBKR is off, never from the stock route", async () => {
  const ok = await probe("ok");
  expect(ok.quotes.map(q => [q.symbol, q.last])).toEqual([["EURUSD", 1.2001], ["EUR.USD", 1.2001], ["EURUSD=X", 1.2001], ["EUR/USD", 1.2001]]);
  for (const q of ok.quotes) { expect(q.source).toContain("Kraken"); expect(q).not.toHaveProperty("timing"); }
  expect(ok.requests.filter(r => r.startsWith("api.kraken.com"))).toHaveLength(4);
  expect(ok.requests.some(r => r.includes("marketdata"))).toBe(false);
  for (const mode of ["crossed", "fail"]) {
    const none = await probe(mode);
    for (const q of none.quotes) { expect(q.error).toBe(NO_LIVE_EURO); expect(q).not.toHaveProperty("last"); }
  }
});

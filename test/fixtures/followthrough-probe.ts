import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "desk-followthrough-"));
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "source");
const mode = process.argv[2];
const now = Date.parse(mode === "weekend" ? "2026-09-28T12:00:00Z" : mode === "holiday" ? "2026-03-30T15:00:00Z" : mode === "dst" ? "2026-03-09T00:30:00Z" : "2026-10-01T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH", marketdata: { dailyBudget: 0 } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, positions: [], fills: [] }) }));
globalThis.fetch = (async () => { throw new Error("Follow-through must not fetch paid data"); }) as unknown as typeof fetch;
const history = join(dir, "source", "data", "market-history");
mkdirSync(history, { recursive: true });
const bar = (date: string, close: number, low = close - 1, high = close + 1) => ({ date, open: close, close, low, high });
const save = (symbol: string, rows: object[]) => writeFileSync(join(history, `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: rows } }));
const idea = (id: string, extra = {}) => ({ id, symbol: id.toUpperCase(), createdAt: "2026-09-27T16:00:00Z", source: "background", origin: "desk", action: "buy", direction: "long", sizePctNav: 1, horizonDays: 30, thesis: "Synthetic market-level observation", observationBasis: "next_common_close", ...extra });
let ideas: object[];
if (mode === "weekend") {
  const rows = [bar("2026-09-23", 100), bar("2026-09-25", 100)];
  save("BENCH", rows); save("DDD", rows);
  ideas = [idea("ddd", { createdAt: "2026-09-24T16:00:00Z", entryMax: 50, fillBy: "2026-09-27" })];
} else if (mode === "holiday" || mode === "dst") {
  const createdAt = mode === "holiday" ? "2026-03-27T16:00:00Z" : "2026-03-06T16:00:00Z";
  save("BENCH", [bar(createdAt.slice(0, 10), 100)]);
  save("AAA", [bar(createdAt.slice(0, 10), 100)]);
  ideas = [idea("aaa", { createdAt, catalystDate: mode === "holiday" ? "2026-04-07" : "2026-03-09", horizonDays: 30 })];
} else {
  save("BENCH", [bar("2026-09-25", 100), bar("2026-09-28", 100), bar("2026-09-29", 101), bar("2026-09-30", 102)]);
  const normal = [bar("2026-09-25", 100), bar("2026-09-28", 100), bar("2026-09-29", 100), bar("2026-09-30", 110)];
  for (const symbol of ["AAA", "BBB", "DDD", "FFF", "OPT", "INTENT", "DONE", "QUOTE"]) save(symbol, normal);
  save("CCC", [bar("2026-09-25", 100), bar("2026-09-28", 110), bar("2026-09-29", 100), bar("2026-09-30", 90)]);
  save("EEE", normal.map(({ date, close }) => ({ date, close })));
  save("GAP", normal.filter((b) => b.date !== "2026-09-28"));
  ideas = [idea("aaa", { exitPrice: 95 }), idea("independent", { symbol: "AAA" }), idea("b-old", { symbol: "BBB", entryMax: 99 }),
    idea("bbb", { amends: "b-old", symbol: "BBB", entryMax: 95, fillBy: "2026-10-07", catalystDate: "2026-10-08", horizonDays: 10, invalidation: "Synthetic catalyst fails" }),
    idea("ccc", { entryMax: 100, exitPrice: 95, fillBy: "2026-10-07" }),
    idea("ddd", { entryMax: 50, fillBy: "2026-09-30" }), idea("eee", { entryMax: 95, exitPrice: 90 }),
    idea("fff", { direction: "short", entryMin: 101, exitPrice: 108 }), idea("gap", { entryMin: 105 }),
    idea("opt", { action: "covered_call", entryDate: "2026-09-25", entryPrice: 100, expiry: "2026-10-20", legs: [{ action: "sell", right: "call", strike: 110, price: 2 }] }),
    idea("intent", { action: "hold", origin: "owner" }), idea("done", { horizonDays: 1 }),
    idea("quote", { entryMax: 95, exitPrice: 90, fillBy: "2026-10-07" })];
  const at = mode === "stale" ? now - 6 * 60_000 : mode === "future" ? now + 60_000 : now - 60_000;
  const ibkrMarket = await import("../../src/data/ibkr-market");
  mock.module("../../src/data/ibkr-market", () => ({ ...ibkrMarket, waitForIBKRMarket: async <T>(run: () => Promise<T>) => run(), cachedOptionResolution: () => undefined, ibkrBetCardChain: async () => ({ unavailable: "Synthetic unavailable" }), ibkrBetCardContractDetails: async () => ({ unavailable: "Synthetic unavailable" }), ibkrOptionExpirations: async () => ({ unavailable: "Synthetic unavailable" }), ibkrQuote: async () => ({ unavailable: "Synthetic unavailable" }), ibkrOptionQuote: async () => ({ unavailable: "Synthetic unavailable" }), ibkrOptionChain: async () => ({ unavailable: "Synthetic unavailable" }), ibkrBars: async () => ({ unavailable: "Synthetic unavailable" }), cachedIBKRQuote: (symbol: string) => mode !== "snapshot-only" && symbol === (["exit-quote", "close-quote"].includes(mode!) ? "AAA" : "QUOTE") ? { symbol, source: "ibkr", last: 94, bid: mode === "crossed" ? 96 : 93, ask: 95, updated: new Date(at).toISOString(), lastTradeAt: new Date(at).toISOString() } : undefined }));
  const url = `https://api.marketdata.app/v1/stocks/quotes/${["exit-quote", "close-quote"].includes(mode!) ? "AAA" : "QUOTE"}/?mode=cached`;
  const file = join(dir, "desk", "cache", "md", `${createHash("sha1").update(url).digest("hex")}.json`);
  mkdirSync(join(dir, "desk", "cache", "md"), { recursive: true });
  writeFileSync(file, JSON.stringify({ at: now, body: { s: "ok", last: [94], bid: [mode === "crossed" ? 96 : 93], ask: [95], updated: [at / 1000] } }));
}
if (mode === "close-quote") ideas = ideas.map((i: any) => i.id === "aaa" ? { ...i, exitBasis: "close" } : i);
if (mode === "exit-expired") ideas = ideas.map((i: any) => i.id === "ccc" ? { ...i, exitUntil: "2026-09-29" } : i);
if (mode === "operative-families") {
  ideas.push(idea("ccc-amended", { amends: "ccc", symbol: "CCC", createdAt: "2026-09-28T16:00:00Z", entryMax: 100, fillBy: "2026-10-07", exitPrice: 80, exitBasis: "close", exitUntil: "2026-10-15" }));
  const pending = { symbol: "OPT", action: "long_call", expiry: "2026-10-20", entryMax: 50, pendingEntry: true,
    legs: [{ action: "buy", right: "call", strike: 100, price: 3 }] };
  ideas.push(idea("cancelled-option", pending), idea("cancel-option", { amends: "cancelled-option", symbol: "OPT", action: "cancelled", createdAt: "2026-09-30T16:00:00Z" }),
    idea("superseded-option", pending), idea("live-option", { ...pending, amends: "superseded-option", entryMax: 55, createdAt: "2026-09-30T16:00:00Z" }));
}
if (mode === "book-exit" || mode === "book-exit-double" || mode === "operative-families") {
  const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
  const closing = { id: "lvl-ccc-close", tag: "owner" as const, kind: "sell-line" as const, symbol: "CCC", op: "below" as const, level: 80, basis: "close" as const, note: "Temporary sell line", until: "2026-10-15" };
  const levels = mode === "book-exit-double" ? [closing, { id: "lvl-ccc-touch", tag: "owner" as const, kind: "sell-line" as const, symbol: "CCC", op: "below" as const, level: 95, basis: "touch" as const, note: "Standing sell line" }] : [closing];
  initAgreements(join(dir, "desk"), { ...emptyAgreementsStore("2026-10-01T12:00:00Z"), levels }, { actor: "test", source: "test", ownerWords: "Seed test levels", now: "2026-10-01T12:00:00Z" });
}
writeFileSync(join(dir, "desk", "ideas.jsonl"), ideas.map((i) => JSON.stringify(i)).join("\n") + "\n");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await import("../../src/server");

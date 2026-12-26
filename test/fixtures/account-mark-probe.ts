import { mock } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Runs log_idea's core in its own process: the saved account is a stand-in read from book.json,
// so the module mock never reaches another test file. Each case gets its own invented symbol,
// and every price, date and time is invented.
const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
globalThis.fetch = (async () => { throw new Error("Synthetic network forbidden"); }) as unknown as typeof fetch;
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNB", timeZone: "Europe/Paris", marketdata: { dailyBudget: 0 } }));
mkdirSync(join(dir, "market-history"), { recursive: true });
const history = (symbol: string, rows: { date: string; close: number; currency: string }[]) =>
  writeFileSync(join(dir, "market-history", `${symbol.toLowerCase()}.json`), JSON.stringify({ meta: { source: "synthetic" },
    series: { TRADES: rows.map(r => ({ date: r.date, open: r.close, high: r.close, low: r.close, close: r.close, volume: 1000,
      provenance: { source: "synthetic", currency: r.currency, fetchedAt: "2026-03-13T03:10:00Z" } })) } }));

const real = await import("../../src/data/account-book");
mock.module("../../src/data/account-book", () => ({ ...real,
  savedAccountBook: () => JSON.parse(readFileSync(join(dir, "book.json"), "utf8")) ?? undefined }));
const { logIdea } = await import("../../src/tools/ideas");

type Case = { name: string; symbol: string; currency?: string; close?: number; idea?: object; book: unknown; price?: number };
const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as Case[];
history("SYNB", [{ date: "2026-03-11", close: 205, currency: "USD" }, { date: "2026-03-12", close: 207.5, currency: "USD" }]);
const out: Record<string, { accountMark?: string; entry: string; storedEntry?: number }> = {};
for (const c of cases) {
  const currency = c.currency ?? "USD";
  history(c.symbol, [{ date: "2026-03-11", close: 42.1, currency }, { date: "2026-03-12", close: c.close ?? 42.65, currency }]);
  writeFileSync(join(dir, "book.json"), JSON.stringify(c.book ?? null));
  const r = logIdea({ symbol: c.symbol, action: "hold", origin: "owner", thesis: "Synthetic owner hold.", horizonDays: 30, model: "synthetic",
    ...(c.price !== undefined ? { price: c.price } : {}), ...(c.idea ?? {}) } as Parameters<typeof logIdea>[0]);
  const stored = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).find(i => i.id === r.logged);
  if ("duplicate" in r) throw new Error(`${c.name} was logged as a duplicate`);
  out[c.name] = { ...(r.accountMark ? { accountMark: r.accountMark } : {}), entry: r.entry, storedEntry: stored?.entryPrice };
}
console.log(JSON.stringify(out));

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withPoliteHttp } from "../../src/data/polite-http";
import { withLivePrices, requireProviderAccess } from "../../src/data/access";
const root = process.env.DESK_DATA_DIR!;
mkdirSync(root, { recursive: true });
const settings = join(root, "desk.config.json");
writeFileSync(settings, JSON.stringify({ marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
let calls = 0, expected = 11, observed = "2026-10-22T20:39:00Z";
globalThis.fetch = (async input => {
  calls++;
  const url = new URL(String(input));
  assert.equal(url.hostname, "api.marketdata.app");
  assert.equal(url.pathname, "/v1/stocks/prices/");
  assert.equal(url.searchParams.get("mode"), "live");
  assert.equal(url.searchParams.get("extended"), "false");
  const symbols = url.searchParams.get("symbols")!.split(",");
  assert.equal(symbols.length, expected);
  return Response.json({ s: "ok", symbol: symbols, mid: symbols.map(() => 100), change: symbols.map(() => -2),
    updated: symbols.map(s => Date.parse(s === "EWJ" ? "2026-10-21T20:00:00Z" : observed) / 1000) },
    { headers: { "x-api-ratelimit-consumed": "11", "x-api-ratelimit-remaining": "900", "x-api-ratelimit-reset": String(Date.parse("2026-10-23T13:30:00Z") / 1000) } });
}) as typeof fetch;
const { collectSessionCloses, savedSessionCloses } = await import("../../src/web/closing-prices");
const { budgetStatus } = await import("../../src/data/marketdata");
let clock = Date.now();
const poll = (at: string, holdings: string[] = []) => withPoliteHttp({ stateDir: join(root, "http"), now: () => clock, sleep: async ms => { clock += ms; } }, () => collectSessionCloses(at, new AbortController().signal, undefined, holdings));
assert.deepEqual(await poll("2026-10-22T19:59:59Z"), []);
assert.equal(calls, 0);
const rows = await poll("2026-10-22T20:40:00Z");
assert.equal(calls, 1);
assert.equal(rows.length, 10); // A stale foreign fund quote cannot become today's close.
assert.equal(rows[0]!.sessionClose, "2026-10-22");
assert.equal(rows[0]!.at, "2026-10-22T20:00:00.000Z");
assert.equal(rows[0]!.observedAt, "2026-10-22T20:39:00.000Z");
assert.equal(rows[0]!.previousClose, 102);
assert.ok(Math.abs(rows[0]!.changePct! - (100 / 102 - 1) * 100) < 1e-9);
await Promise.all([poll("2026-10-22T21:00:00Z"), poll("2026-10-22T21:01:00Z")]);
assert.equal(calls, 1);
assert.deepEqual(savedSessionCloses("2026-10-22T23:59:00Z"), rows);
assert.deepEqual(savedSessionCloses("2026-10-23T08:00:00Z"), []);
assert.equal(budgetStatus().usedLast24h, 11);
// The ordinary free-price stream still cannot make paid reads.
assert.throws(() => withLivePrices(() => requireProviderAccess("MarketData", "prices")));
// Budget refusal is terminal for that evening, never retried by a ten-second stream.
writeFileSync(settings, JSON.stringify({ marketdata: { dailyBudget: 0, reserveFloor: 0 } }));
assert.deepEqual(await poll("2026-10-23T20:40:00Z"), []);
await poll("2026-10-23T21:00:00Z");
assert.equal(calls, 1);
assert.deepEqual(await poll("2026-10-24T20:40:00Z"), []);
assert.equal(calls, 1);
// The account's US holdings join the same one batch; a symbol that is not a plain ticker never names a file.
writeFileSync(settings, JSON.stringify({ marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
expected = 13; observed = "2026-10-26T20:39:00Z";
const held = await poll("2026-10-26T20:40:00Z", ["FICX", "FICY", "QQQ", "../FICZ"]);
assert.equal(calls, 2);
assert.deepEqual(held.map(r => r.symbol).filter(s => s.startsWith("FIC")), ["FICX", "FICY"]);
assert.ok(held.every(r => r.sessionClose === "2026-10-26" && r.at === "2026-10-26T20:00:00.000Z"));
await poll("2026-10-26T21:00:00Z", ["FICX", "FICY"]);
assert.equal(calls, 2);
assert.deepEqual(savedSessionCloses("2026-10-26T23:00:00Z", undefined, ["FICX"]).map(r => r.symbol).filter(s => s.startsWith("FIC")), ["FICX"]);
assert.equal(savedSessionCloses("2026-10-26T23:00:00Z").some(r => r.symbol.startsWith("FIC")), false);
console.log("session close checks passed");

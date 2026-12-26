import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { budgetStatus, marketDataLevelPrices } from "../../src/data/marketdata";
import { withPoliteHttp } from "../../src/data/polite-http";

const root = process.env.DESK_DATA_DIR!, settings = join(root, "desk.config.json");
mkdirSync(root, { recursive: true });
const cap = (dailyBudget: number) => writeFileSync(settings, JSON.stringify({ marketdata: { dailyBudget, reserveFloor: 20, mode: "cached" } }));
cap(100);
let now = Date.now(), calls = 0, fail = false, missingHeaders = false;
const resetsAt = new Date(Math.floor((now + 86400000) / 1000) * 1000).toISOString();
Date.now = () => now;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
  calls++;
  const url = new URL(String(input));
  assert.equal(url.pathname, "/v1/stocks/prices/"); assert.equal(url.searchParams.get("symbols"), "FICX,QQQ,FICY");
  assert.equal(url.searchParams.get("mode"), "live"); assert.equal(url.searchParams.get("extended"), "false");
  assert.equal(budgetStatus(now).inFlight, 3);
  if (fail) throw new Error("Synthetic wire failure");
  return new Response(JSON.stringify({ s: "ok", symbol: ["QQQ", "FICX", "FICY", "UNREQUESTED"], mid: [120, 110, 130, 999], change: [2, -1, null, 0], updated: [(now - 60000) / 1000, (now - 15000) / 1000, (now - 1000) / 1000, now / 1000] }),
    { headers: { "content-type": "application/json", ...(missingHeaders ? {} : { "x-api-ratelimit-consumed": "3", "x-api-ratelimit-remaining": "90", "x-api-ratelimit-reset": String(Date.parse(resetsAt) / 1000) }) } });
}) as typeof fetch;
const ledger = join(root, "logs/marketdata.jsonl");
const rows = () => readFileSync(ledger, "utf8").trim().split("\n").map(l => JSON.parse(l));
const poll = () => withPoliteHttp({ stateDir: join(root, "http"), now: () => now, sleep: async ms => { now += ms; } },
  () => marketDataLevelPrices(["FICX", "QQQ", "FICY", "FICX"], new AbortController().signal));
const prices = await poll();
assert.equal(calls, 1); assert.deepEqual(Object.keys(prices), ["QQQ", "FICX", "FICY"]);
assert.deepEqual(prices.FICX, { price: 110, at: now - 15000, previous: 111 });
assert.deepEqual(prices.FICY, { price: 130, at: now - 1000 });
assert.equal(budgetStatus(now).usedLast24h, 3); assert.equal(budgetStatus(now).inFlight, 0);
assert.equal(rows()[0].reserved, 3); assert.equal(rows()[1].consumed, 3);
assert.equal(rows()[0].attribution.job, "level-watch"); assert.deepEqual(rows()[0].attribution, rows()[1].attribution);
// A bulk request must fit in the cap as a whole, including concurrent reservations.
cap(5); await assert.rejects(poll, "bulk cap must refuse"); assert.equal(calls, 1);
cap(100);
const open = { at: new Date(now).toISOString(), id: "other-request", reserved: 95, path: "/synthetic/" };
appendFileSync(ledger, JSON.stringify(open) + "\n");
assert.equal(budgetStatus(now).inFlight, 95); await assert.rejects(poll, "in-flight credits must refuse"); assert.equal(calls, 1);
appendFileSync(ledger, JSON.stringify({ ...open, reserved: undefined, consumed: 0 }) + "\n");
// The same reserve floor must protect against the entire batch crossing it.
now += 60000;
appendFileSync(ledger, JSON.stringify({ at: new Date(now + 1).toISOString(), id: "balance", consumed: 0, remaining: 22, reset: resetsAt }) + "\n");
now += 2; await assert.rejects(poll, "reserve floor must refuse"); assert.equal(calls, 1);
appendFileSync(ledger, JSON.stringify({ at: new Date(now).toISOString(), id: "balance-restored", consumed: 0, remaining: 90, reset: resetsAt }) + "\n");
// Missing charge headers and failed requests keep the full conservative debit.
missingHeaders = true; await poll(); assert.equal(budgetStatus(now).usedLast24h, 6);
fail = true; await assert.rejects(poll); assert.equal(budgetStatus(now).usedLast24h, 9);
assert.equal(rows().at(-1).consumed, null); assert.equal(rows().at(-1).expectedCredits, 3);
// A process dying with a batch on the wire cannot shed all but one credit later.
appendFileSync(ledger, JSON.stringify({ at: new Date(now).toISOString(), id: "stale-request", reserved: 3 }) + "\n");
now += 121000; assert.equal(budgetStatus(now).usedLast24h, 12); assert.equal(budgetStatus(now).inFlight, 0);
assert.equal(readFileSync(ledger, "utf8").includes(process.env.MARKETDATA_API_TOKEN!), false);
console.log("bulk client checks passed");

// One desk process for the budget tests, run in a subprocess against temp DESK_DATA_DIR and OML_DIR
// that the test seeds. It fetches QUOTES uncached quotes in parallel, starting at START_AT (epoch ms)
// so that several processes can race, against a provider stub that records each call in CALLS_FILE.
import { appendFileSync } from "node:fs";
import { get, quote } from "../../src/data/marketdata";

globalThis.fetch = (async () => {
  appendFileSync(process.env.CALLS_FILE!, "call\n");
  await Bun.sleep(30);
  const reset = process.env.OUTAGE_RESET ? String(Date.parse(process.env.OUTAGE_RESET) / 1000) : String(Math.floor(Date.now() / 1000) + 3600);
  return new Response(JSON.stringify({ s: "ok", last: [10], changepct: [0.01] }), { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": process.env.OUTAGE_RESET ? "4999" : "90", "x-api-ratelimit-reset": reset } });
}) as unknown as typeof fetch;

const n = Number(process.env.QUOTES ?? 1);
const startAt = Number(process.env.START_AT ?? 0);
while (Date.now() < startAt) await Bun.sleep(1);
const results = await Promise.allSettled(Array.from({ length: n }, (_, i) => process.env.OUTAGE_RESET ? get(`/synthetic/outage/P${process.pid}N${i}`, {}, { mode: false, ttlOpenMin: 0, ttlClosedMin: 0, outageBars: true }) : quote(`P${process.pid}N${i}`)));
console.log(JSON.stringify({ ok: results.filter((r) => r.status === "fulfilled").length, errors: results.flatMap((r) => (r.status === "rejected" ? [String((r.reason as Error).message)] : [])) }));

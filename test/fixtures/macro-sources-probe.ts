// Run only in a spawned child with an isolated environment: the FRED path reads its key
// through the desk's secret lookup, which must never reach the installed user's files.
import { macroSeriesSpec } from "../../src/data/macro-series";
import { readBundesbank, readEcb, readFred, readYahoo } from "../../src/data/macro-sources";

import { config } from "../../src/config";
config().ownTermsSources = ["yahoo"];
const now = Date.parse("2026-03-06T15:00:00Z");
const urls: string[] = [];
let failNext: number | undefined;
const ECB = "KEY,TIME_PERIOD,OBS_VALUE,TITLE_COMPL\nEXR.D.USD.EUR.SP00.A,2026-03-02,1.0794,\"ECB reference exchange rate, US dollar/Euro\"\n";
const BBK = "﻿\"\",BBSIS.D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A,flags\n\"\",title,\nunit,Prozent,\n2026-03-01,.,No value available\n2026-03-02,2.11,\n2026-03-03,2.09,\n2026-03-04,2.10,\n";
const YAHOO = { chart: { result: [{ meta: { symbol: "BZ=F", currency: "USD", exchangeTimezoneName: "America/New_York" }, timestamp: [Date.parse("2026-03-05T14:00:00Z") / 1000, Date.parse("2026-03-06T14:00:00Z") / 1000], indicators: { quote: [{ close: [71.2, 71.9] }] } }] } };
const FRED = { observations: [{ date: "2026-03-02", value: "3.51" }, { date: "2026-03-03", value: "." }, { date: "2026-03-04", value: "3.49" }] };

const mock = async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input), parsed = new URL(url);
  if (parsed.hostname === "api.stlouisfed.org") {
    if (parsed.searchParams.get("api_key") !== "synthetic-macro-key" || parsed.pathname !== "/fred/series/observations") throw new Error("unexpected FRED request");
    urls.push(`fred observations ${parsed.searchParams.get("series_id")} ${parsed.searchParams.get("observation_start")}`);
  } else urls.push(url);
  if (failNext) { const status = failNext; failNext = undefined; return new Response("", { status, headers: status === 302 ? { location: "https://elsewhere.invalid/" } : {} }); }
  if (parsed.hostname === "data-api.ecb.europa.eu") return new Response(ECB);
  if (parsed.hostname === "api.statistiken.bundesbank.de") return new Response(BBK);
  if (parsed.hostname === "query1.finance.yahoo.com") return new Response(JSON.stringify(YAHOO));
  return new Response(JSON.stringify(FRED));
};
globalThis.fetch = Object.assign(mock, { preconnect: () => {} }) as typeof fetch;
const policy = { policy: { fetch: mock }, now };
const signal = new AbortController().signal;
const eurusd = macroSeriesSpec("eurusd")!, de2y = macroSeriesSpec("de2y")!, brent = macroSeriesSpec("brent")!, us2y = macroSeriesSpec("us2y")!;

const results: ({ rows: number } | { error: string })[] = [];
async function run(read: () => Promise<unknown[]>, status?: number) {
  failNext = status;
  try { results.push({ rows: (await read()).length }); } catch (error) { results.push({ error: (error as Error).message }); }
}
await run(() => readEcb(eurusd, "2026-02-24", signal, policy));
await run(() => readEcb(eurusd, undefined, signal, policy));
await run(() => readBundesbank(de2y, "2026-02-24", signal, policy));
await run(() => readYahoo(brent, "2026-02-24", signal, policy));
await run(() => readYahoo(brent, undefined, signal, policy));
await run(() => readFred(us2y, "2026-02-24", signal, policy));
await run(() => readFred(us2y, undefined, signal, policy));
await run(() => readFred(us2y, undefined, signal, policy), 500);
await run(() => readEcb(eurusd, undefined, signal, policy), 302);
await run(() => readYahoo(brent, undefined, signal, policy), 500);
console.log(JSON.stringify({ urls, results }));

import { appendFileSync, readFileSync } from "node:fs";
import { companyFacts, companyFor } from "../../src/data/sec";
import { withPoliteHttp } from "../../src/data/polite-http";
const role = process.argv[2];
const data = JSON.parse(readFileSync(new URL("sec-fundamentals/microsoft.json", import.meta.url), "utf8"));
const calls: { at: number; source: string }[] = [];
globalThis.fetch = (async (url: string | URL | Request) => {
  const source = String(url), at = Date.now();
  calls.push({ source, at });
  if (process.env.CALLS_FILE) appendFileSync(process.env.CALLS_FILE, JSON.stringify({ source, at, pid: process.pid }) + "\n");
  if (source.endsWith("company_tickers.json")) return Response.json({ 0: { ticker: "SYNTECH", cik_str: 789019, title: "Synthetic alias" } });
  if (!source.includes("/api/xbrl/companyfacts/")) throw new Error("Unexpected fixture URL");
  return role === "blocked" ? new Response("Synthetic SEC denial", { status: 403 }) : Response.json(data);
}) as typeof fetch;
await withPoliteHttp({ stateDir: process.env.DESK_HTTP_STATE_DIR! }, async () => {
if (process.env.START_AT) while (Date.now() < Number(process.env.START_AT)) await Bun.sleep(1);
try {
  const co = await companyFor("SYNTECH");
  const first = await companyFacts(co!.cik), second = await companyFacts(co!.cik);
  console.log(JSON.stringify({ cik: first.cik, repeatedCik: second.cik, calls }));
} catch (e) { console.log(JSON.stringify({ error: (e as Error).message, calls })); }
});

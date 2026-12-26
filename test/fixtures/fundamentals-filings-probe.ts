import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fundamentals } from "../../src/data/fundamentals";
import { fundamentalFilings } from "../../src/data/sec";
import { withPoliteHttp } from "../../src/data/polite-http";

const role = process.argv[2];
const lite = role === "lite" || role === "stale";
const data = JSON.parse(readFileSync(new URL(`sec-fundamentals/${lite ? "lite" : "aaoi"}.json`, import.meta.url), "utf8"));
if (role === "stale") delete data.facts["us-gaap"].RevenueFromContractWithCustomerIncludingAssessedTax;
const cik = String(data.cik).padStart(10, "0");
const filings = lite ? [
  { form: "10-K", filed: "2026-08-17", reportDate: "2026-06-27", accession: "0001628280-26-057358", doc: "lite-20260627.htm" },
] : [
  { form: "8-K", filed: "2026-09-15", reportDate: "2026-09-10", accession: "0001683168-26-007160", doc: "aaoi_8k.htm" },
  { form: "424B5", filed: "2026-08-21", reportDate: "", accession: "0001104659-26-099685", doc: "tm2623389-1_424b5.htm" },
  { form: "10-Q", filed: "2026-08-06", reportDate: "2026-06-30", accession: "0001437749-26-026278", doc: "aaoi20260630_10q.htm" },
];
const calls: string[] = [];
let privateHeaderSent = false;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const source = String(url);
  calls.push(source);
  privateHeaderSent ||= new Headers(init?.headers).get("User-Agent")?.includes("private-test.invalid") ?? false;
  if (source.endsWith("company_tickers.json")) return Response.json({ 0: { ticker: "SYNTECH", cik_str: data.cik, title: data.entityName } });
  if (source.includes("/api/xbrl/companyfacts/")) return Response.json(data);
  if (source === `https://data.sec.gov/submissions/CIK${cik}.json`) {
    if (role === "refused") return new Response("Synthetic denial", { status: 403 });
    if (role === "failed") throw new Error("Synthetic transport failure");
    if (role === "malformed") return Response.json({ filings: { recent: {} } });
    return Response.json({ cik: data.cik, filings: {
      recent: { form: filings.map(f => f.form), filingDate: filings.map(f => f.filed), reportDate: filings.map(f => f.reportDate),
        accessionNumber: filings.map(f => f.accession), primaryDocument: filings.map(f => f.doc) },
      // The optional read must never follow the historical-file pointer.
      files: [{ name: "synthetic-history.json", filingFrom: "2020-01-01", filingTo: "2026-11-02" }],
    } });
  }
  throw new Error("Unexpected fixture request");
}) as typeof fetch;

await withPoliteHttp({ stateDir: process.env.DESK_HTTP_STATE_DIR! }, async () => {
  const first = await fundamentals("SYNTECH");
  if (!["refused", "failed", "malformed"].includes(role!)) {
    const path = join(process.env.DESK_DATA_DIR!, "cache", "sec", `submissions-${cik}.json`);
    const cache = JSON.parse(readFileSync(path, "utf8"));
    cache.at = Date.now() - 18 * 3600e3;
    writeFileSync(path, JSON.stringify(cache));
  }
  const second = await fundamentals("SYNTECH");
  const selected = ["refused", "failed", "malformed"].includes(role!) ? undefined : await fundamentalFilings(cik);
  console.log(JSON.stringify({ first, second, selected, calls, privateHeaderSent }));
});

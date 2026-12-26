// Actual public adapters in concurrent desk processes; only fetch is replaced to record request starts.
import { withPoliteHttp } from "../../src/data/polite-http";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { companyEvents, form4, backfillInsiders } from "../../src/data/sec";
import { newsFeed } from "../../src/data/news";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { fixtureZip } from "./insider-history-probe";

const role = process.argv[2];
const symbols = Array.from({ length: 11 }, (_, i) => `SYN${i}`);
const date = new Date().toISOString().slice(0, 10);
const list = (accession: string) => ({ form: ["8-K"], filingDate: [date], accessionNumber: [accession], primaryDocument: ["event.htm"], items: ["2.02"] });
globalThis.fetch = (async (url: string | URL | Request, init?:RequestInit) => {
  const source = String(url);
  if (!new URL(source).hostname.endsWith("sec.gov")) return new Response("<rss><channel></channel></rss>");
  appendFileSync(process.env.CALLS_FILE!, JSON.stringify({ pid: process.pid, at: Date.now(), source, ua:new Headers(init?.headers).get("User-Agent")===process.env.SEC_USER_AGENT }) + "\n");
  if (source.includes("browse-edgar")) return new Response(`<feed>${["8-K","4","4"].map((form,i)=>`<entry><title>${form} - Synthetic filing</title><filing-type>${form}</filing-type><accession-number>0900000100-26-00000${i+1}</accession-number><link href="https://www.sec.gov/Archives/synthetic-${i}.htm"/><updated>${date}T00:00:00Z</updated></entry>`).join("")}</feed>`);
  if (source.endsWith("company_tickers.json")) return Response.json(Object.fromEntries([...symbols.map((ticker, i) => [i, { ticker, cik_str: 900000100 + i, title: "Synthetic Company" }]),[99,{ticker:"TSTA",cik_str:101,title:"Synthetic Company"}]]));
  if(source.endsWith("master.gz"))return new Response(new Uint8Array(gzipSync(readFileSync(join(import.meta.dir,"insider-history/master.idx")))));
  if(source.endsWith("insider-transactions-data-sets"))return new Response('<a href="https://www.sec.gov/files/insider-transactions/2025q1_form345.zip">Q1</a>');
  if(source.endsWith(".zip"))return new Response(fixtureZip());
  if(source.endsWith("0000000101-25-000007.txt"))return new Response(readFileSync(join(import.meta.dir,"insider-history/7.txt")));
  if(source.endsWith("0000000101-25-000008.txt"))return new Response(readFileSync(join(import.meta.dir,"insider-history/8.txt")));
  if (source.endsWith("synthetic-archive.json")) return Response.json(list("synthetic-archive"));
  if (source.includes("/submissions/")) return Response.json({ filings: { recent: list("synthetic-recent"), files: source.includes("0900000100") ? [{ name: "synthetic-archive.json", filingFrom: date, filingTo: date }] : [] } });
  return new Response("<ownershipDocument></ownershipDocument>");
}) as typeof fetch;
await withPoliteHttp({ stateDir: process.env.DESK_HTTP_STATE_DIR! }, async () => {
while (Date.now() < Number(process.env.START_AT)) await Bun.sleep(1);
if (role === "events") {
  const r = await companyEvents(symbols, 7);
  console.log(JSON.stringify({ completed: r.filings.length, errors: r.errors.length }));
} else if (role === "history") {
  const dir=process.env.DESK_DATA_DIR!;mkdirSync(join(dir,"market-history"),{recursive:true});
  writeFileSync(join(dir,"market-history/tsta.json"),JSON.stringify({series:{TRADES:[{date:"2025-01-02",close:10},{date:"2025-03-31",close:12}]}}));
  const r=await backfillInsiders(["TSTA"],{maxFilings:10});
  console.log(JSON.stringify({completed:r.quarters.length,errors:r.quarters.reduce((n,q)=>n+Number(typeof q==="object"&&Array.isArray(q.errors)?q.errors.length:0),0)}));
} else if (role === "news") {
  const r = await newsFeed(["SYN0"],`${date}T00:00:00Z`);
  console.log(JSON.stringify({completed:r.totalItems,errors:r.coverage.filter(c=>c.status==="error").length}));
} else {
  const r = await Promise.all(Array.from({ length: 12 }, (_, i) => form4("0900000200", { form: "4", filed: date, accession: `synthetic-${i}`, doc: "filing.xml" })));
  console.log(JSON.stringify({ completed: r.length, errors: 0 }));
}

});

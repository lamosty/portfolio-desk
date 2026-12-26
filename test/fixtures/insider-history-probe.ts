import { readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import { backfillInsiders, readInsiderHistory, insiderHistoryClusters, insiderHistoryView, insiderQuarterIndex, parseInsiderIndex } from "../../src/data/sec";
import { insiders } from "../../src/tools";

const fixture = join(import.meta.dir, "insider-history");
export function fixtureZip(transform:(name:string,text:string)=>string=(_name,text)=>text): Uint8Array<ArrayBuffer> {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const name of ["SUBMISSION", "NONDERIV_TRANS", "REPORTINGOWNER", "FOOTNOTES"]) {
    const filename = Buffer.from(`${name}.tsv`), raw = Buffer.from(transform(name,readFileSync(join(fixture, `${name}.tsv`),"utf8"))), compressed = deflateRawSync(raw);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50); l.writeUInt16LE(8, 8); l.writeUInt32LE(compressed.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(filename.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(8, 10); c.writeUInt32LE(compressed.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(filename.length, 28); c.writeUInt32LE(offset, 42);
    local.push(l, filename, compressed); central.push(c, filename); offset += l.length + filename.length + compressed.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(4, 8); end.writeUInt16LE(4, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, dir, end]));
}
if (import.meta.main) {
  const phase = process.argv[2], boundary = phase?.startsWith("boundary");
  const boundaryIndex=readFileSync(join(fixture,"master.idx"),"utf8").split("\n").filter(l=>!l.includes("|4") || /0000000101-25-00000[18]\.txt/.test(l)).join("\n").replaceAll("2025-01-16","2025-04-01").replaceAll("2025-01-17","2025-04-02");
  const boundaryTable=(name:string,text:string)=> name==="SUBMISSION"?text.replace("16-JAN-2025","01-APR-2025"):name==="NONDERIV_TRANS"?text.replaceAll("15-JAN-2025","31-MAR-2025"):text;
  if(boundary)writeFileSync(join(process.env.DESK_DATA_DIR!,"sources/data/market-history/tsta.json"),JSON.stringify({series:{TRADES:[{date:"2025-03-31",close:10},{date:phase==="boundary-advance"?"2025-07-01":"2025-06-30",close:12}]}}));
  const calls: string[] = []; let agentPresent = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); calls.push(url); agentPresent ||= !!new Headers(init?.headers).get("User-Agent");
    if (url.endsWith("company_tickers.json")) return new Response(JSON.stringify({ "0": { cik_str: 101, ticker: "TSTA", title: "Synthetic Company" } }));
    if (url.includes("insider-transactions-data-sets") && !url.endsWith(".zip")) return new Response('<a href="https://www.sec.gov/files/insider-transactions/2025q1_form345.zip">2025 Q1</a><a href="https://www.sec.gov/files/insider-transactions/2025q2_form345.zip">2025 Q2</a>');
    if (url.endsWith("master.gz")) return new Response(new Uint8Array(gzipSync(boundary ? (url.includes("QTR2")?boundaryIndex:"CIK|Company Name|Form Type|Date Filed|Filename\n") : readFileSync(join(fixture, "master.idx")))));
    if (url.endsWith(".zip")) return new Response(fixtureZip(boundary?boundaryTable:undefined));
    if (url.endsWith("0000000101-25-000007.txt")) return new Response(readFileSync(join(fixture, "7.txt"), "utf8"));
    if (url.endsWith("0000000101-25-000008.txt")) return new Response(readFileSync(join(fixture, "8.txt"), "utf8").replace("2025-01-16",boundary?"2025-03-31":"2025-01-16"));
    throw new Error(`Unplanned fixture fetch: ${url}`);
  }) as typeof fetch;
  if(phase==="rollover"){
    const folder=join(process.env.DESK_DATA_DIR!,"cache/sec");mkdirSync(folder,{recursive:true});
    const file=join(folder,"insider-index-2025-Q1.gz");writeFileSync(file,gzipSync("CIK|Company Name|Form Type|Date Filed|Filename\n"));
    utimesSync(file,new Date("2025-03-30T12:00:00Z"),new Date("2025-03-30T12:00:00Z"));
    const r=await insiderQuarterIndex("2025-Q1"), n=calls.length;await insiderQuarterIndex("2025-Q1");
    console.log(JSON.stringify({indexRequests:n,finalRows:parseInsiderIndex(r.text!).length,repeatRequests:calls.length-n}));process.exit();
  }
  if (phase === "dry") console.log(JSON.stringify({ result: await backfillInsiders(["TSTA", "TSTNOBARS"], { dryRun: true }), calls }));
  else if (phase === "invalid") {
    const mock = globalThis.fetch;
    globalThis.fetch = (async (url, init) => String(url).endsWith("master.gz") ? new Response("denied", { status: 403 }) : mock(url, init)) as typeof fetch;
    try { await backfillInsiders(["TSTA"]); throw new Error("Unexpected success"); }
    catch (e) { console.log(JSON.stringify({ failed: true, error: String(e), history: readInsiderHistory() })); }
  } else {
    if (phase === "cached") {
      const dir = join(process.env.DESK_DATA_DIR!, "cache/sec");
      const { mkdirSync } = await import("node:fs"); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "f4-0000000101-25-000008.json"), JSON.stringify({ at: Date.now(), text: readFileSync(join(fixture, "8.txt"), "utf8") }));
    }
    const result = await backfillInsiders(["TSTA", "TSTNOBARS"], { maxFilings: boundary ? 10 : phase === "cached" || phase === "expand" ? 0 : 1 });
    if (phase === "reuse") {
      const file = join(process.env.DESK_DATA_DIR!, "insider-history/2025-Q1.json"), q = JSON.parse(readFileSync(file, "utf8"));
      const f = q.filings[0];
      q.filings.push({ ...f, cik: "999", company: "Another Synthetic Issuer", source: "https://www.sec.gov/Archives/edgar/data/999/0000000999-25-000001.txt", ref: { ...f.ref, accession: "0000000999-25-000001" }, data: { ...f.data, owner: "Different Synthetic Owner", role: "Director", owners: [{ cik: "909", name: "Different Synthetic Owner", role: "Director" }] } });
      writeFileSync(file, JSON.stringify(q));
    }
    const history = readInsiderHistory(["TSTA"]), clusters = insiderHistoryClusters(["TSTA"]), tool = await insiders({ mode: "history", symbols: ["TSTA"], limit: 1 });
    const detail = await insiders({ mode: "history", symbols: ["TSTA"], detail: true, limit: 10 });
    console.log(JSON.stringify({ result, calls, agentPresent, history, clusters, tool, detail }));
  }
}

import { withPoliteHttp } from "../../src/data/polite-http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { insiders } from "../../src/tools";

const role = process.argv[2] ?? "market";
const date = role === "quarter-404" ? "2026-10-03" : role?.startsWith("quarter-late") ? "2026-10-04" : role?.startsWith("quarter-") ? "2026-10-01" : "2026-09-30";
const RealDate = Date, epoch = Date.parse(`${date}T12:00:00Z`), began = performance.now();
// A reproducible window with a moving clock for the real cross-process SEC pacer.
globalThis.Date = class extends RealDate {
  constructor(value?: string | number) { super(value ?? epoch + performance.now() - began); }
  static now() { return epoch + performance.now() - began; }
} as DateConstructor;
const dir = join(import.meta.dir, "sec-stakes");
const records = [
  { name: "mistgrove-13d", cik: 9999214, filer: "0009999211", filerName: "VALE FINN", accession: "0009999202-26-000003", form: "SCHEDULE 13D", ticker: "SYNMIST" },
  { name: "rainshore-13da", cik: 9999216, filer: "0009999215", filerName: "Windpearl Property Fund LP", accession: "0009999201-26-000002", form: "SCHEDULE 13D/A", ticker: "SYNESTATE" },
  { name: "reedloom-13ga", cik: 9999212, filer: "0009999213", filerName: "Lunefield Capital SE", accession: "0009999202-26-000004", form: "SCHEDULE 13G/A", ticker: "SYNLOOM" },
];
const calls: { source: string; at: number }[] = [];
globalThis.fetch = (async (url: string | URL | Request) => {
  const source = String(url);
  calls.push({ source, at: Date.now() });
  if (role.startsWith("quarter-master-") && source.endsWith("master.gz")) return new Response("Synthetic quarterly index response", { status: role.endsWith("404") ? 404 : 403 });
  if (source.endsWith("company_tickers.json")) return Response.json(Object.fromEntries(records.map((r, i) => [i, { cik_str: r.cik, ticker: r.ticker, title: "Synthetic ticker mapping" }])));
  if (source.endsWith("QTR4/index.json")) {
    if (role === "quarter-file-403") return Response.json({ directory: { item: [{ name: "master.20261001.idx" }] } });
    return new Response("Synthetic quarter directory response", { status: role === "quarter-429" ? 429 : role.includes("404") || ["quarter-other-tools", "quarter-submission-403"].includes(role) ? 404 : 403 });
  }
  if (source.endsWith("master.20261001.idx")) return new Response("Synthetic published file failure", { status: 403 });
  if (source.endsWith("QTR3/index.json") && role === "quarter-old-403") return new Response("Synthetic older directory failure", { status: 403 });
  if (source.endsWith("QTR3/index.json")) return Response.json({ directory: { item: [{ name: "master.20260929.idx" }, { name: "master.20260922.idx" }] } });
  if (source.endsWith("master.20260929.idx")) {
    if (role === "rate-error") return new Response("Synthetic throttling", { status: 429 });
    return new Response(readFileSync(join(dir, "master.20260929.idx"), "utf8"));
  }
  const company = records.find((r) => source.endsWith(`CIK${String(r.cik).padStart(10, "0")}.json`));
  if (company && role === "quarter-other-tools") return Response.json({ filings: { recent: { form: ["4", "4", "8-K"], filingDate: ["2026-09-30", "2026-09-30", "2026-09-30"], accessionNumber: ["synthetic-one", "synthetic-two", "synthetic-event"], primaryDocument: ["one.xml", "two.xml", "event.htm"], items: ["", "", "2.02,9.01"] } } });
  if (/\/(?:one|two)\.xml$/.test(source)) {
    const id = source.endsWith("one.xml") ? "101" : "202";
    return new Response(`<ownershipDocument><reportingOwner><rptOwnerCik>${id}</rptOwnerCik><rptOwnerName>Buyer ${id}</rptOwnerName><isDirector>1</isDirector></reportingOwner><nonDerivativeTransaction><transactionDate><value>2026-09-30</value></transactionDate><transactionCode>P</transactionCode><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>20</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></nonDerivativeTransaction></ownershipDocument>`);
  }
  if (company) return Response.json({ filings: { recent: { form: [company.form], filingDate: ["2026-09-29"], accessionNumber: [company.accession], primaryDocument: ["xslSCHEDULE_13/primary_doc.xml"] } } });
  const record = records.find((r) => source.endsWith(`${r.accession}.txt`));
  if (!record) throw new Error("Unexpected fixture request: " + source);
  if (role === "quarter-submission-403") return new Response("Synthetic document failure", { status: 403 });
  let xml = readFileSync(join(dir, `${record.name}.xml`), "utf8");
  if (role === "malformed" && record.ticker === "SYNLOOM") xml = "<html>Unsupported legacy document</html>";
  // An unrelated filed-by header and exhibit must not contaminate filer identity or stake.
  return new Response(`<SEC-HEADER>FILED BY:\nCOMPANY CONFORMED NAME: Unrelated Synthetic Filer\nCENTRAL INDEX KEY: 900000001\nFILED BY:\nCOMPANY CONFORMED NAME: ${record.filerName}\nCENTRAL INDEX KEY: ${record.filer}\n</SEC-HEADER><DOCUMENT><TYPE>EX-99.1\n<FILENAME>exhibit.xml\n<TEXT><percentOfClass>99</percentOfClass></TEXT></DOCUMENT><DOCUMENT><TYPE>${record.form}\n<FILENAME>primary_doc.xml\n<TEXT>${xml}</TEXT></DOCUMENT>`);
}) as typeof fetch;
await withPoliteHttp({ stateDir: join(process.env.DESK_DATA_DIR!, "http-pacing") }, async () => {
if (role.startsWith("quarter-master-")) {
  try {
    const { insiderQuarterIndex } = await import("../../src/data/sec");
    console.log(JSON.stringify({ result: await insiderQuarterIndex("2026-Q4"), calls }));
  } catch (e) { console.log(JSON.stringify({ error: (e as Error).message, calls })); }
  return;
}
try {
  const result = await insiders({ mode: "stakes", ...(role === "symbol" ? { symbols: ["SYNLOom", "SYNLOOM", "UNKNOWN"] } : {}), days: 7 });
  if (role === "quarter-other-tools") {
    const { discoverPurchases, companyEvents } = await import("../../src/data/sec");
    const discovery = await discoverPurchases(["SYNLOOM"], 7);
    const events = await companyEvents(["SYNLOOM"], 7);
    console.log(JSON.stringify({ result, discovery, events, calls }));
    process.exit(0);
  }
  const firstCalls = calls.length;
  const repeated = await insiders({ mode: "stakes", ...(role === "symbol" ? { symbols: ["SYNLOom", "SYNLOOM", "UNKNOWN"] } : {}), days: 7 });
  console.log(JSON.stringify({ result, repeatedCount: repeated.filingsRead, firstCalls, calls }));
} catch (e) { console.log(JSON.stringify({ error: (e as Error).message, calls })); }

});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { insiders } from "../../src/tools";

const cache = join(process.env.DESK_DATA_DIR!, "cache", "sec");
mkdirSync(cache, { recursive: true });
const scenario = process.argv[2] ?? "timeout";
const today = new Date().toISOString().slice(0, 10);
const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
const issuer = { AAA: "0900000001", MID: "0900000002", ZZZ: "0900000003" };
const submissions = (accessions: string[], forms: string[]) => ({ filings: { recent: {
  form: forms, filingDate: accessions.map(() => today), accessionNumber: accessions, primaryDocument: accessions.map((id) => `${id}.xml`),
} } });
const xml = (id: string, code = "P") => `<ownershipDocument><reportingOwner><rptOwnerCik>${id}</rptOwnerCik><rptOwnerName>Person ${id}</rptOwnerName></reportingOwner>
  <nonDerivativeTransaction><transactionDate><value>${today}</value></transactionDate><transactionCode>${code}</transactionCode>
  <transactionShares><value>10</value></transactionShares><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></nonDerivativeTransaction></ownershipDocument>`;

if (scenario !== "cold-cooldown") {
  put("company_tickers.json", JSON.stringify(Object.entries(issuer).map(([ticker, cik]) => ({ ticker, cik_str: Number(cik), title: ticker }))));
}
if (scenario === "cooldown" || scenario === "cold-cooldown") {
  const pacing = process.env.DESK_HTTP_STATE_DIR!;
  mkdirSync(pacing, { recursive: true });
  writeFileSync(join(pacing, "sec.gov.json"), JSON.stringify({ next: 0, until: Date.now() + 60_000, status: 429 }));
}
put(`submissions-${issuer.AAA}.json`, JSON.stringify(submissions(["aaa-first", "aaa-second", "aaa-correction"], ["4", "4", "4/A"])));
put(`submissions-${issuer.ZZZ}.json`, JSON.stringify(submissions(["zzz-first", "zzz-second"], ["4", "4"])));
put("f4-aaa-first.json", xml("101"));
put("f4-zzz-first.json", xml("101"));
put("f4-zzz-second.json", xml("202"));

const calls: string[] = [];
let recovered = false, cancelled = false;
globalThis.fetch = (async (input, init) => {
  const file = new URL(String(input)).pathname.split("/").at(-1)!;
  calls.push(file);
  if (file === "aaa-second.xml") return new Response(xml("202"));
  if (file === `CIK${issuer.MID}.json`) return Response.json(submissions([], []));
  if (file !== "aaa-correction.xml") throw new Error(`Unexpected fixture request for ${file}`);
  if (recovered) return new Response(xml("202", "S"));
  if (scenario === "block-page") return new Response("<html><title>SEC.gov | Request Rate Threshold Exceeded</title></html>", { headers: { "content-type": "text/html" } });
  return new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("The discovery deadline did not cancel the request")), 15_000);
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      cancelled = true;
      reject(init.signal!.reason);
    }, { once: true });
  });
}) as typeof fetch;

const args = { symbols: ["AAA", "MID", "ZZZ", "UNKNOWN"] };
const partial = await insiders(args);
if (scenario === "timeout") {
  const firstCalls = calls.slice();
  recovered = true;
  const complete = await insiders(args);
  const cached = await insiders(args);
  console.log(JSON.stringify({ partial, complete, cached, cancelled, firstCalls, calls }));
} else {
  const repeated = await insiders(args);
  console.log(JSON.stringify({ partial, repeated, calls }));
}

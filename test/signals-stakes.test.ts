import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { parseStakeFiling, parseStakeIndex } = await import("../src/data/sec");
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "sec-stakes", name), "utf8");

test("synthetic 13D separates issuer and filer, preserving reported individual stakes and purpose", () => {
  const r = parseStakeFiling(fixture("mistgrove-13d.xml"));
  expect(r.form).toBe("SCHEDULE 13D");
  expect(r.issuerCik).toBe("0009999214");
  expect(r.filer).toEqual({ cik: "0009999211", name: "VALE FINN" });
  expect(r.eventDateReported).toBe("09/23/2026");
  expect(r.securityClass).toBe("Class A Ordinary Shares, $0.0001 par value per share");
  expect(r.reportingPersons.map((p) => [p.name, p.stakePct, p.shares])).toEqual([
    ["Tala Vale as trustee of the Starling Orchard Family Trust dated May 8, 2018", 2.1, 630000],
    ["Tala Vale", 2.1, 630000], ["VALE FINN", 9, 2700000],
  ]);
  expect(r.purpose).toContain("Vale asked the directors to invite bids for a sale of the entire company.");
});

test("synthetic 13D amendment retains overlapping stakes, prior accession and the board-change purpose", () => {
  const r = parseStakeFiling(fixture("rainshore-13da.xml"));
  expect(r.form).toBe("SCHEDULE 13D/A");
  expect(r.amendmentNumber).toBe("1");
  expect(r.previousAccession).toBe("0009999201-26-000001");
  expect(r.reportingPersons.map((p) => [p.name, p.stakePct, p.shares])).toEqual([
    ["Windpearl Property Fund LP", 4, 3200000], ["Windpearl Advisers LLC", 5, 4000000], ["Orrin Thale", 5, 4000000],
  ]);
  expect(r.purpose).toContain("Windpearl plans to nominate two new directors and ask shareholders to elect them at the next annual meeting.");
});

test("synthetic 13G amendment reads the distinct 13G schema without treating ownership Item 4 as purpose", () => {
  const r = parseStakeFiling(fixture("reedloom-13ga.xml"));
  expect(r.form).toBe("SCHEDULE 13G/A");
  expect(r.issuerCik).toBe("0009999212");
  expect(r.eventDateReported).toBe("09/25/2026");
  expect(r.amendmentNumber).toBe("1");
  expect(r.reportingPersons.map((p) => [p.name, p.stakePct, p.shares, p.excludesShares])).toEqual([
    ["Lunefield Loom Fund a.s.", 10.9, 21800000, "N"], ["Lunefield Fund Services a.s.", 10.9, 21800000, "N"],
    ["LUNEFIELD CAPITAL SE", 10.9, 21800000, "N"], ["Nira Penn", 10.9, 21800000, "N"], ["Toma Kelm", 10.9, 21800000, "N"],
  ]);
  expect(r.purpose).toBeNull();
  expect(r.reportingPersons.map((p) => p.types)).toEqual([["CO"], ["CO"], ["HC", "OO"], ["HC", "IN"], ["HC", "IN"]]);
});

test("unidentified issuers and absent reporting cover pages cannot masquerade as complete stakes", () => {
  expect(() => parseStakeFiling(fixture("reedloom-13ga.xml").replace("<issuerCik>0009999212</issuerCik>", ""))).toThrow("Schedule 13D/G issuer CIK unavailable");
  expect(() => parseStakeFiling(fixture("reedloom-13ga.xml").replace(/<coverPageHeaderReportingPersonDetails>[\s\S]*?<\/coverPageHeaderReportingPersonDetails>/g, ""))).toThrow("Schedule 13D/G reporting-person cover pages unavailable");
});

test("missing, qualitative and malformed stake percentages remain absent while literal zero survives", () => {
  const xml = fixture("rainshore-13da.xml").replace("<percentOfClass>4.0</percentOfClass>", "<percentOfClass>0</percentOfClass>")
    .replace("<percentOfClass>5.0</percentOfClass>", "<percentOfClass>less than 1%</percentOfClass>")
    .replace("<percentOfClass>5.0</percentOfClass>", "<percentOfClass>105</percentOfClass>");
  const r = parseStakeFiling(xml);
  expect(r.reportingPersons.map((p) => [p.stakePct, p.stakeReported])).toEqual([[0, "0"], [null, "less than 1%"], [null, "105"]]);
  expect(parseStakeFiling(fixture("rainshore-13da.xml").replace(/<item4>[\s\S]*?<\/item4>/, "")).purpose).toBeNull();
});

test("namespace-prefixed cover fields and encoded purpose keep the reported text", () => {
  const xml = fixture("rainshore-13da.xml").replace(/<(\/?)(percentOfClass|issuerCIK)>/g, "<$1s:$2>")
    .replace(/<transactionPurpose>[\s\S]*?<\/transactionPurpose>/, "<transactionPurpose>&lt;p&gt;Board &amp; shareholders&lt;/p&gt;&lt;p&gt;No sale.&lt;/p&gt;</transactionPurpose>");
  const r = parseStakeFiling(xml);
  expect(r.issuerCik).toBe("0009999216");
  expect(r.reportingPersons.map((p) => p.stakePct)).toEqual([4, 5, 5]);
  expect(r.purpose).toBe("Board & shareholders\nNo sale.");
});

test("synthetic daily index retains both issuer/filer rows and accepts legacy SC form names", () => {
  const index = fixture("master.20260929.idx");
  const rows = parseStakeIndex(index);
  expect(rows.length).toBe(6);
  expect([...new Set(rows.map((r) => r.accession))].sort()).toEqual(["0009999201-26-000002", "0009999202-26-000003", "0009999202-26-000004"]);
  expect(rows[0]!.filed).toBe("2026-09-29");
  expect(parseStakeIndex(index.replace(/SCHEDULE 13/g, "SC 13")).map((r) => r.form)).toEqual(["SC 13D", "SC 13G/A", "SC 13G/A", "SC 13D", "SC 13D/A", "SC 13D/A"]);
  expect(() => parseStakeIndex("<html>Unavailable</html>")).toThrow("Invalid SEC daily master index");
});

const probe = (role: string) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-stakes-fixture-"));
  try {
    const child = Bun.spawnSync({ cmd: ["bun", "test/fixtures/signals-stakes-probe.ts", role], cwd: join(import.meta.dir, ".."),
      env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: dir, SEC_USER_AGENT: "fixture-test research@example.test" } });
    expect(child.exitCode).toBe(0);
    return JSON.parse(child.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("insiders stakes mode discovers the market outside themes, deduplicates accessions and caches paced SEC reads", () => {
  const { result: r, repeatedCount, firstCalls, calls } = probe("market");
  expect(r.scope).toBe("market-wide");
  expect([r.filingsFound, r.filingsRead, repeatedCount]).toEqual([3, 3, 3]);
  expect(r.indexedThrough).toBe("2026-09-29");
  expect(r.errors).toEqual([]);
  expect(firstCalls).toBe(6);
  expect(calls.length).toBe(6);
  expect(calls.slice(1).every((c: any, i: number) => c.at - calls[i].at >= 150)).toBe(true);
  const reedloom = r.filings.find((f: any) => f.issuerCik === "0009999212");
  expect(reedloom.filer).toEqual({ cik: "0009999213", name: "Lunefield Capital SE" });
  expect(reedloom.issuerSymbols).toEqual(["SYNLOOM"]);
  expect(reedloom.source).toBe("https://www.sec.gov/Archives/edgar/data/9999213/000999920226000004/primary_doc.xml");
  expect(reedloom.amended).toBe(true);
  expect(reedloom.purpose).toBeNull();
});

test("per-symbol stakes use issuer submissions, not the fund CIK; missing symbols stay explicit", () => {
  const { result: r, calls } = probe("symbol");
  expect(r.scope).toBe("symbols");
  expect(r.requestedSymbols).toEqual(["SYNLOOM", "UNKNOWN"]);
  expect(r.notRegistered).toEqual(["UNKNOWN"]);
  expect(r.filingsRead).toBe(1);
  expect(r.filings[0].company).toBe("Reedloom Fabrics, Inc.");
  expect(r.filings[0].source).toBe("https://www.sec.gov/Archives/edgar/data/9999212/000999920226000004/primary_doc.xml");
  expect(r.filings[0].reportingPersons.map((p: any) => p.stakePct)).toEqual([10.9, 10.9, 10.9, 10.9, 10.9]);
  expect(calls.map((c: any) => c.source)).toEqual(["https://www.sec.gov/files/company_tickers.json", "https://data.sec.gov/submissions/CIK0009999212.json", "https://www.sec.gov/Archives/edgar/data/9999212/0009999202-26-000004.txt"]);
});

test("unparsed stakes stay visible as a filing error, rather than a successful empty scan", () => {
  const { result: r } = probe("malformed");
  expect([r.filingsFound, r.filingsRead, r.errors.length]).toEqual([3, 2, 1]);
  expect(r.errors[0]).toEqual({ source: "https://www.sec.gov/Archives/edgar/data/9999213/0009999202-26-000004.txt", error: "Structured Schedule 13D/G XML unavailable; inspect filing link" });
});

test("SEC throttling aborts stakes discovery rather than claiming the recent market is empty", () => {
  const r = probe("rate-error");
  expect(r.error).toBe("SEC EDGAR 429 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR3/master.20260929.idx");
  expect(r.result).toBeUndefined();
});

test("registered insiders MCP schema exposes stakes using synthetic primary data on an isolated cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-stakes-mcp-")), cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
  put("company_tickers.json", JSON.stringify({ 0: { ticker: "SYNLOOM", cik_str: 9999212, title: "Synthetic alias" } }));
  put("submissions-0009999212.json", JSON.stringify({ filings: { recent: { form: ["SCHEDULE 13G/A"], filingDate: [new Date().toISOString().slice(0, 10)], accessionNumber: ["0009999202-26-000004"], primaryDocument: ["primary_doc.xml"] } } }));
  put("stake-0009999202-26-000004.json", `<SEC-HEADER>FILED BY:\nCOMPANY CONFORMED NAME: Lunefield Capital SE\nCENTRAL INDEX KEY: 0009999213\n</SEC-HEADER><DOCUMENT><TYPE>SCHEDULE 13G/A\n<FILENAME>primary_doc.xml\n<TEXT>${fixture("reedloom-13ga.xml")}</TEXT></DOCUMENT>`);
  const client = new Client({ name: "stakes-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: dir }, stderr: "pipe" }));
    const result = await client.callTool({ name: "insiders", arguments: { mode: "stakes", symbol: "SYNLOOM", days: 7 } });
    expect(result.isError).toBeFalsy();
    const r = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(r.filingsRead).toBe(1);
    expect(r.errors).toEqual([]);
    expect(r.filings[0].filer).toEqual({ cik: "0009999213", name: "Lunefield Capital SE" });
    expect(r.filings[0].reportingPersons.map((p: any) => p.stakePct)).toEqual([10.9, 10.9, 10.9, 10.9, 10.9]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

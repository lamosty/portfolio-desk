import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse8kItems } from "../src/data/sec";

test("8-K item metadata preserves every reported code once without inferring items from a headline", () => {
  expect(parse8kItems("2.02, 9.01,2.02, 1.01, 2.01, 5.02, 7.01, 8.01")).toEqual(["2.02", "9.01", "1.01", "2.01", "5.02", "7.01", "8.01"]);
  expect(parse8kItems("Results of Operations, 2.2, 12.02, 8.010")).toEqual([]);
  expect(parse8kItems("")).toEqual([]);
});

test("8-K MCP mode includes archives, deduplicates aliases/accessions, labels amendments and exposes missing items", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-events-mcp-"));
  const cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const put = (name: string, data: unknown) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text: JSON.stringify(data) }));
  put("company_tickers.json", { "0": { cik_str: 900000001, ticker: "SYNTH", title: "Synthetic Company" }, "1": { cik_str: 900000001, ticker: "SYNTHB", title: "Synthetic Company" } });
  writeFileSync(join(cache, "f4-form4.json"), JSON.stringify({ at: Date.now(), text: "<ownershipDocument></ownershipDocument>" }));
  const recent = { form: ["8-K", "8-K/A", "4", "6-K", "8-K", "8-K"], filingDate: [date, date, date, date, "2000-01-01", date], accessionNumber: ["original", "amendment", "form4", "foreign", "old", "missing"], primaryDocument: ["event.htm", "amendment.htm", "form4.xml", "foreign.htm", "old.htm", ""], items: ["2.02,9.01", "2.02,9.01", "", "", "1.01", ""] };
  put("submissions-0900000001.json", { filings: { recent, files: [{ name: "synthetic-archive.json", filingFrom: date, filingTo: date }, { name: "not-requested.json", filingFrom: "1999-01-01", filingTo: "2000-01-01" }] } });
  put("synthetic-archive.json", { form: ["8-K", "8-K"], filingDate: [date, date], accessionNumber: ["original", "archive"], primaryDocument: ["event.htm", "archive.htm"], items: ["2.02,9.01", "1.01,2.01,5.02,7.01,8.01"] });
  const transport = new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stderr: "pipe" });
  const client = new Client({ name: "events-test", version: "1" });
  try {
    await client.connect(transport);
    const response = await client.callTool({ name: "insiders", arguments: { mode: "events", symbols: ["SYNTH", "SYNTHB", "NOFILER"], days: 7 } });
    expect(response.isError).toBeFalsy();
    const r = JSON.parse((response.content as { text: string }[])[0]!.text);
    expect(r.scannedCompanies).toBe(1);
    expect(r.notRegistered).toEqual(["NOFILER"]);
    expect(r.errors).toEqual([]);
    expect(r.filings.map((f: any) => [f.accession, f.form, f.amended, f.items.map((x: any) => x.item)])).toEqual([
      ["amendment", "8-K/A", true, ["2.02", "9.01"]], ["archive", "8-K", false, ["1.01", "2.01", "5.02", "7.01", "8.01"]], ["foreign", "6-K", false, []], ["missing", "8-K", false, []], ["original", "8-K", false, ["2.02", "9.01"]],
    ]);
    expect(r.filings[0].symbols).toEqual(["SYNTH", "SYNTHB"]);
    expect(r.filings[0].source).toBe("https://www.sec.gov/Archives/edgar/data/900000001/amendment/amendment.htm");
    expect(r.byItem["2.02"]).toEqual({ description: "Results of Operations and Financial Condition", filings: 2, amendments: 1 });
    expect(r.byItem["2.01"].description).toBe("Completion of Acquisition or Disposition of Assets");
    expect(r.missingItems).toBe(2);
    expect(r.missingDocumentLinks).toBe(1);
    const single = await client.callTool({ name: "insiders", arguments: { mode: "events", symbol: "SYNTHB" } });
    expect(JSON.parse((single.content as { text: string }[])[0]!.text).filings[0].symbols).toEqual(["SYNTHB"]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("events mode lists a late-filing notification beside an 8-K and still drops a quarterly report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-events-late-"));
  const cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const put = (name: string, data: unknown) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text: JSON.stringify(data) }));
  put("company_tickers.json", { "0": { cik_str: 900000003, ticker: "SYNTHL", title: "Synthetic Late Company" } });
  put("submissions-0900000003.json", { filings: { recent: { form: ["8-K", "NT 10-Q", "10-Q"], filingDate: [date, date, date], accessionNumber: ["0900000003-26-000001", "0900000003-26-000002", "0900000003-26-000003"], primaryDocument: ["event.htm", "late.htm", "report.htm"], items: ["2.02", "", ""] }, files: [] } });
  const transport = new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stderr: "pipe" });
  const client = new Client({ name: "events-late-test", version: "1" });
  try {
    await client.connect(transport);
    const response = await client.callTool({ name: "insiders", arguments: { mode: "events", symbols: ["SYNTHL"], days: 7 } });
    expect(response.isError).toBeFalsy();
    const r = JSON.parse((response.content as { text: string }[])[0]!.text);
    expect(r.errors).toEqual([]);
    expect(r.filings.map((f: any) => [f.accession, f.form])).toEqual([["0900000003-26-000001", "8-K"], ["0900000003-26-000002", "NT 10-Q"]]);
    const late = r.filings[1];
    expect(late.items).toEqual([]);
    expect(late.amended).toBe(false);
    expect(late.description).toBe("Notification of late filing: the company says its quarterly report (10-Q) will be late.");
    expect(r.filings[0]).not.toHaveProperty("description");
    expect(r.missingItems).toBe(0);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

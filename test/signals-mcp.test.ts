import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("insiders no-symbol MCP schema discovers from supplied symbols and reuses dated SEC results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-mcp-"));
  const cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
  put("company_tickers.json", JSON.stringify({ "0": { cik_str: 900000001, ticker: "SYNTH", title: "Synthetic Company" } }));
  put("submissions-0900000001.json", JSON.stringify({ filings: { recent: { form: ["4", "4"], filingDate: [today, today], accessionNumber: ["synthetic-one", "synthetic-two"], primaryDocument: ["one.xml", "two.xml"] } } }));
  for (const [id, accession] of [["101", "synthetic-one"], ["202", "synthetic-two"]]) {
    put(`f4-${accession}.json`, `<ownershipDocument><reportingOwner><rptOwnerCik>${id}</rptOwnerCik><rptOwnerName>Person ${id}</rptOwnerName><isDirector>1</isDirector></reportingOwner><nonDerivativeTransaction><transactionDate><value>${today}</value></transactionDate><transactionCode>P</transactionCode><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>20</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></nonDerivativeTransaction></ownershipDocument>`);
  }
  const transport = new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stderr: "pipe" });
  const client = new Client({ name: "signals-test", version: "1" });
  try {
    await client.connect(transport);
    const first = await client.callTool({ name: "insiders", arguments: { symbols: ["SYNTH"] } });
    expect(first.isError).toBeFalsy();
    const r = JSON.parse((first.content as { text: string }[])[0]!.text);
    expect(r.scannedCompanies).toBe(1);
    expect(r.filingsRead).toBe(2);
    expect(r.clusters.map((c: any) => [c.symbol, c.independentPurchaseGroups, c.purchases.map((p: any) => p.valueUsd)])).toEqual([["SYNTH", 2, [200, 200]]]);
    const second = await client.callTool({ name: "insiders", arguments: { symbols: ["SYNTH"] } });
    expect(JSON.parse((second.content as { text: string }[])[0]!.text).cached).toBe(true);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

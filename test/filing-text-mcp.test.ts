import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const fixtureDir = join(import.meta.dir, "fixtures", "sec-filing-text", "recorded");
type FixtureFiling = { symbol: string; company: string; cik: string; form: string; filed: string; accession: string; primaryDocument: string; documents: { source: string; file: string; fetchedAt: number }[] };
const filings = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8")) as FixtureFiling[];

test("five synthetic filings read through the MCP tool, including the 6-K and FICD release, without network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-filing-text-mcp-")), cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const put = (file: string, text: string, at = Date.now()) => writeFileSync(join(cache, file), JSON.stringify({ at, text }));
  put("company_tickers.json", JSON.stringify(Object.fromEntries(filings.map((f, i) => [i, { ticker: f.symbol, title: f.company, cik_str: Number(f.cik) }]))));
  for (const f of filings) {
    put(`submissions-${f.cik}.json`, JSON.stringify({ filings: { recent: { form: [f.form], filingDate: [f.filed], accessionNumber: [f.accession], primaryDocument: [f.primaryDocument] } } }));
    for (const d of f.documents) put(`document-${createHash("sha256").update(d.source).digest("hex")}.json`, readFileSync(join(fixtureDir, d.file), "utf8"), d.fetchedAt);
  }
  const transport = new StdioClientTransport({ command: "bun", args: ["--preload", "./test/fixtures/sec-filing-no-network.ts", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env"), OML_DIR: join(dir, "absent"), DESK_IBKR_CLIENT_ID: "42" }, stderr: "pipe" });
  const client = new Client({ name: "synthetic-filing-test", version: "1" });
  try {
    await client.connect(transport);
    const results = [];
    for (const f of filings) {
      const response = await client.callTool({ name: "insiders", arguments: { mode: "filing", symbol: f.symbol, accession: f.accession, maxChars: 50000 } });
      expect(response.isError).toBeFalsy();
      results.push(JSON.parse((response.content as { text: string }[])[0]!.text));
    }
    expect(results.map(r => [r.symbol, r.filed, r.form, r.documents.map((d: any) => [d.type, d.characters, d.truncated])])).toEqual([
      ["FICA", "2026-09-14", "6-K", [["6-K", 467, false]]],
      ["FICB", "2026-09-15", "8-K", [["8-K", 573, false]]],
      ["FICC", "2026-09-16", "8-K", [["8-K", 539, false]]],
      ["FICD", "2026-09-17", "8-K", [["8-K", 586, false], ["EX-99.1", 581, false]]],
      ["FICE", "2026-09-18", "8-K", [["8-K", 526, false]]],
    ]);
    expect(results[0].documents[0].text).toContain("APPOINTMENT OF DIRECTOR");
    expect(results[0].documents[0].text).toContain("effective September 21, 2026.");
    expect(results[0].documents[0].text).not.toContain("</DOCUMENT>");
    expect(results[1].documents[0].text).toContain("Sola Brim, the Chief Accounting Officer");
    expect(results[1].documents[0].text).toContain("Class B common stock, $0.02 par value | FICB | Lantern Exchange");
    expect(results[2].documents[0].text).toContain("Scotland | | 001-99103 | | 00-9999103");
    expect(results[2].documents[0].text).toContain("Retirement of Finance Director");
    expect(results[3].documents[1].text).toContain("Fjordlight Drydocks Adds a Second Repair Shed at Pebble Inlet");
    expect(results[3].documents[1].source).toBe("https://www.sec.gov/Archives/edgar/data/9999104/000999910426000001/ficd-news.htm");
    expect(results[4].documents[0].text).toContain("effective February 1, 2027.");
    for (const result of results) {
      for (const doc of result.documents) expect(doc.text).not.toContain(result.cik);
    }
    expect(results.every(r => r.creditsUsed === 0)).toBe(true);
    expect(results.every(r => r.coverage.complete)).toBe(true);
    expect(results[3].coverage).toEqual({ eligibleDocuments: 2, returnedDocuments: 2, omittedDocuments: 0, truncatedDocuments: 0, returnedTextCharacters: 1167, metadataTruncated: false, complete: true });
    const short = await client.callTool({ name: "insiders", arguments: { mode: "filing", symbol: "FICD", accession: "0009999104-26-000001", maxChars: 500 } });
    const cut = JSON.parse((short.content as { text: string }[])[0]!.text);
    expect(cut.documents.map((d: any) => [d.characters, d.returnedCharacters, d.truncated, d.note])).toEqual([
      [586, 500, true, "Cut to 500 of 586 characters; read the source for the remaining text."],
      [581, 500, true, "Cut to 500 of 581 characters; read the source for the remaining text."],
    ]);
    expect(cut.coverage).toEqual({ eligibleDocuments: 2, returnedDocuments: 2, omittedDocuments: 0, truncatedDocuments: 2, returnedTextCharacters: 1000, metadataTruncated: false, complete: false });
    const ambiguous = await client.callTool({ name: "insiders", arguments: { mode: "filing", symbols: ["FICD"], accession: "0009999104-26-000001" } });
    expect(ambiguous.isError).toBe(true);
    expect((ambiguous.content as { text: string }[])[0]!.text).toBe("Error: mode=filing requires one symbol and accession; symbols/universe are not supported.");
    const wrongMode = await client.callTool({ name: "insiders", arguments: { mode: "events", symbol: "FICD", accession: "0009999104-26-000001" } });
    expect(wrongMode.isError).toBe(true);
    expect((wrongMode.content as { text: string }[])[0]!.text).toBe("Error: accession/maxChars require mode=filing.");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

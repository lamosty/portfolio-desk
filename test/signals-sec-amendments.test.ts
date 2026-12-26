import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseForm4, purchaseCluster, type ParsedFiling } from "../src/data/sec";

const xml = (ids: string[], date: string, code = "P") => `<ownershipDocument>${ids.map((id) => `<reportingOwner><rptOwnerCik>${id}</rptOwnerCik><rptOwnerName>Person ${id}</rptOwnerName><isDirector>1</isDirector></reportingOwner>`).join("")}<nonDerivativeTransaction><transactionDate><value>${date}</value></transactionDate><transactionCode>${code}</transactionCode><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>20</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></nonDerivativeTransaction></ownershipDocument>`;
const filing = (accession: string, ids: string[], form = "4", code = "P"): ParsedFiling => ({ ref: { accession, form, filed: "2026-01-20", doc: `${accession}.xml` }, data: parseForm4(xml(ids, "2026-01-19", code)) });
const view = (fs: ParsedFiling[]) => purchaseCluster(fs, "2026-01-01", "2026-01-31");

test("an amendment preserves the original purchase and correction as uncertain evidence, without a confirmed second group", () => {
  const c = view([filing("one", ["101"]), filing("two", ["202"]), filing("correction", ["202"], "4/A", "S")]);
  expect(c.independentPurchaseGroups).toBe(1);
  expect(c.distinctReportingOwners).toBe(1);
  expect(c.purchases.map((p) => p.accession)).toEqual(["one"]);
  expect(c.uncertainPurchases.map((p) => [p.accession, p.owners, p.transaction.shares, p.transaction.price, p.possibleAmendments.map((a) => [a.accession, a.form, a.transactions[0]!.code])])).toEqual([
    ["two", [{ cik: "202", name: "Person 202", role: "Director" }], 10, 20, [["correction", "4/A", "S"]]],
  ]);
});

test("unidentified amendments retain both originals for review instead of hiding the whole candidate", () => {
  const c = view([filing("one", ["101"]), filing("two", ["202"]), filing("unknown", [], "4/A", "S")]);
  expect(c.independentPurchaseGroups).toBe(0);
  expect(c.purchases).toEqual([]);
  expect(c.amendmentMissingIdentity).toBe(true);
  expect(c.uncertainPurchases.map((p) => [p.accession, p.possibleAmendments.map((a) => [a.accession, a.owners])])).toEqual([["one", [["unknown", []]]], ["two", [["unknown", []]]]]);
});

test("repeated owner purchases keep all original links but amendments and repeated filings never become confirmed buyers", () => {
  const c = view([filing("one", ["101"]), filing("repeat", ["101"]), filing("correction", ["101"], "4/A")]);
  expect(c.independentPurchaseGroups).toBe(0);
  expect(c.distinctReportingOwners).toBe(0);
  expect(c.uncertainPurchases.map((p) => [p.accession, p.possibleAmendments.map((a) => a.accession)])).toEqual([["one", ["correction"]], ["repeat", ["correction"]]]);
});

test("two unaffected buyers remain confirmed while a third amended owner stays outside their counts", () => {
  const c = view([filing("one", ["101"]), filing("two", ["202"]), filing("three", ["303"]), filing("correction", ["303"], "4/A")]);
  expect(c.independentPurchaseGroups).toBe(2);
  expect(c.distinctReportingOwners).toBe(2);
  expect(c.purchases.reduce((n, p) => n + p.transaction.shares, 0)).toBe(20);
  expect(c.uncertainPurchases.map((p) => p.accession)).toEqual(["three"]);
});

test("insiders MCP returns amendment-affected candidates with both primary links, excludes grants, and rebuilds legacy cached omissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-amendment-mcp-")), cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
  const companies = ["SYNTH", "MULTI", "UNKNOWN", "CONFIRMED", "NOGO"];
  put("company_tickers.json", JSON.stringify(Object.fromEntries(companies.map((ticker, i) => [i, { ticker, cik_str: 900000001 + i, title: `Synthetic ${ticker}` }]))));
  const rows: Record<string, [string, string[], string, string][]> = {
    SYNTH: [["original-one", ["101"], "4", "P"], ["original-two", ["202"], "4", "P"], ["amendment", ["202"], "4/A", "S"]],
    MULTI: [["original-one", ["101"], "4", "P"], ["original-repeat", ["101"], "4", "P"], ["amendment", ["101"], "4/A", "P"]],
    UNKNOWN: [["original-one", ["101"], "4", "P"], ["original-two", ["202"], "4", "P"], ["amendment", [], "4/A", "S"]],
    CONFIRMED: [["original-one", ["101"], "4", "P"], ["original-two", ["202"], "4", "P"], ["original-three", ["303"], "4", "P"], ["amendment", ["303"], "4/A", "S"]],
    NOGO: [["grant", ["101"], "4", "A"], ["exercise", ["202"], "4", "M"], ["amendment", ["101"], "4/A", "P"]],
  };
  for (const [i, symbol] of companies.entries()) {
    const fs = rows[symbol]!;
    const accessions = fs.map(([a]) => `${symbol}-${a}`);
    put(`submissions-${String(900000001 + i).padStart(10, "0")}.json`, JSON.stringify({ filings: { recent: { form: fs.map((f) => f[2]), filingDate: fs.map(() => today), accessionNumber: accessions, primaryDocument: accessions.map((a) => `${a}.xml`) } } }));
    for (const [j, [, ids, , code]] of fs.entries()) put(`f4-${accessions[j]}.json`, xml(ids, today, code));
  }
  const client = new Client({ name: "amendments-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stderr: "pipe" }));
    const call = async () => {
      const r = await client.callTool({ name: "insiders", arguments: { detail: true, symbols: companies, days: 30 } });
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    const r = await call();
    expect(r.clusters.map((c: any) => [c.symbol, c.independentPurchaseGroups])).toEqual([["CONFIRMED", 2]]);
    expect(r.uncertainCandidates.map((c: any) => [c.symbol, c.independentPurchaseGroups])).toEqual([["MULTI", 0], ["SYNTH", 1], ["UNKNOWN", 0]]);
    const affected = r.uncertainCandidates.find((c: any) => c.symbol === "SYNTH");
    expect(affected.uncertainPurchases[0]).toMatchObject({ accession: "SYNTH-original-two", source: "https://www.sec.gov/Archives/edgar/data/900000001/SYNTHoriginaltwo/SYNTH-original-two.xml", possibleAmendments: [{ accession: "SYNTH-amendment", form: "4/A", source: "https://www.sec.gov/Archives/edgar/data/900000001/SYNTHamendment/SYNTH-amendment.xml", transactions: [{ code: "S" }] }] });
    expect(r.errors).toEqual([]);
    expect(r.filingsRead).toBe(16);
    expect(r.coverage).toMatchObject({ complete: true, coveredSymbols: [...companies].sort(), pendingSymbols: [] });
    const file = join(cache, readdirSync(cache).find((name) => name.startsWith("clusters-"))!);
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    delete legacy.uncertainCandidates;
    writeFileSync(file, JSON.stringify(legacy));
    const rebuilt = await call();
    expect(rebuilt.cached).toBe(false);
    expect(rebuilt.uncertainCandidates.map((c: any) => c.symbol)).toEqual(["MULTI", "SYNTH", "UNKNOWN"]);
    const cached = await call();
    expect(cached.cached).toBe(true);
    expect(cached.uncertainCandidates).toEqual(rebuilt.uncertainCandidates);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

async function discoveryProbe(scenario: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-discovery-"));
  const child = Bun.spawn([process.execPath, "test/fixtures/signals-sec-discovery-probe.ts", scenario], {
    cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: join(dir, "http"), PATH: process.env.PATH!,
      HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), SEC_USER_AGENT: "synthetic-test research@example.test" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(stderr);
  return JSON.parse(stdout);
}

test("bounded discovery returns later cached issuers, then resumes without refetching saved filings", async () => {
  const r = await discoveryProbe("timeout");
  expect(r.cancelled).toBe(true);
  expect(r.firstCalls).toEqual(["aaa-second.xml", "aaa-correction.xml"]);
  expect(r.partial.coverage).toMatchObject({ complete: false, coveredSymbols: ["ZZZ"], pendingSymbols: ["AAA", "MID"] });
  expect(r.partial.coverage.continuation).toContain("cache");
  expect(r.partial.notRegistered).toEqual(["UNKNOWN"]);
  expect(r.partial.errors).toEqual([]);
  expect(r.partial.clusters.map((c: { symbol: string }) => c.symbol)).toEqual(["ZZZ"]);
  expect(r.calls).toEqual(["aaa-second.xml", "aaa-correction.xml", "aaa-correction.xml", "CIK0900000002.json"]);
  expect(r.complete).toMatchObject({ cached: false, filingsRead: 5, coverage: { complete: true, coveredSymbols: ["AAA", "MID", "ZZZ"], pendingSymbols: [], continuation: null } });
  expect(r.complete.uncertainCandidates.map((c: { symbol: string }) => c.symbol)).toEqual(["AAA"]);
  expect(r.cached).toMatchObject({ cached: true, coverage: r.complete.coverage });
}, 20_000);

test.each([
  ["block-page", ["aaa-second.xml", "aaa-correction.xml"]],
  ["cooldown", []],
] as const)("discovery keeps cached coverage and pending issuers on %s", async (scenario, calls) => {
  const r = await discoveryProbe(scenario);
  expect(r.calls).toEqual(calls);
  for (const scan of [r.partial, r.repeated]) {
    expect(scan.coverage).toMatchObject({ complete: false, coveredSymbols: ["ZZZ"], pendingSymbols: ["AAA", "MID"] });
    expect(scan.errors).toEqual([]);
    expect(scan.clusters.map((cluster: { symbol: string }) => cluster.symbol)).toEqual(["ZZZ"]);
  }
});

test("discovery keeps all issuers pending when a cooldown prevents the first ticker list read", async () => {
  const r = await discoveryProbe("cold-cooldown");
  expect(r.calls).toEqual([]);
  for (const scan of [r.partial, r.repeated]) {
    expect(scan.coverage).toMatchObject({ complete: false, coveredSymbols: [], pendingSymbols: ["AAA", "MID", "UNKNOWN", "ZZZ"] });
    expect(scan.errors).toEqual([]);
  }
});

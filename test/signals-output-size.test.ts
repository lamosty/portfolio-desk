import { expect, test } from "bun:test";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const sec = await import("../src/data/sec");
const themes = await import("../src/calc/themes");
const economics = await import("../src/data/fundamentals");
const fixture = (path: string) => readFileSync(join(import.meta.dir, "fixtures", path), "utf8");
const stake = () => ({ ...sec.parseStakeFiling(fixture("sec-stakes/rainshore-13da.xml")), issuerSymbols: ["SYNSTAKE"],
  filed: "2026-09-29", accession: "synthetic-stake", amended: true, source: "https://example.com/filing", submission: "https://example.com/submission" });
const stakeResult = () => ({ observedAt: "2026-09-30T12:00:00Z", since: "2026-09-23", through: "2026-09-30", scope: "market-wide", requestedSymbols: undefined,
  notRegistered: [], indexes: [], unpublishedQuarters: [], indexedThrough: "2026-09-29", errors: [], filingsFound: 11, filingsRead: 11,
  filings: Array.from({ length: 11 }, (_, i) => ({ ...stake(), accession: `synthetic-${i}` })), note: "Individual overlapping stakes must not be summed." });

test("stakes default keeps literal stakes and purpose paragraphs, declares legal omissions and pages every filing", () => {
  const full = stakeResult(), r = sec.stakeDiscoveryView(full);
  expect([r.filings.length, r.presentation.totalFilings, r.presentation.nextOffset]).toEqual([10, 11, 10]);
  expect(r.filings[0]!.reportingPersons.map((p) => [p.name, p.stakePct, p.shares])).toEqual([
    ["Windpearl Property Fund LP", 4, 3200000], ["Windpearl Advisers LLC", 5, 4000000], ["Orrin Thale", 5, 4000000],
  ]);
  expect(r.filings[0]!.purpose).toBe(full.filings[0]!.purpose!.replace(/\n+/g, "\n"));
  expect(r.filings[0]!.purpose).toContain("plans to nominate two new directors");
  expect(r.filings[0]!.source).toBe("https://example.com/filing");
  expect("comment" in r.filings[0]!.reportingPersons[0]!).toBe(false);
  expect(r.presentation.summarized).toContain("legal comments");
  expect(r.presentation.request).toContain("detail:true");
  const last = sec.stakeDiscoveryView(full, { offset: 10, detail: true });
  expect([last.filings.length, last.presentation.nextOffset]).toEqual([1, null]);
  expect(last.filings[0]).toEqual(full.filings[10]);
  expect(JSON.stringify(r).length < 20000).toBe(true);
  const sale = stakeResult();sale.filings[0]!.purpose = sec.parseStakeFiling(fixture("sec-stakes/mistgrove-13d.xml")).purpose;
  const excerpts = sec.stakeDiscoveryView(sale, { limit: 1 });
  expect(excerpts.filings[0]!.purpose).toContain("Vale asked the directors to invite bids for a sale of the entire company.");
  expect(excerpts.filings[0]!.purpose).toContain("[…]");
});

test("qualitative stake and missing purpose survive the compact presentation without becoming a number", () => {
  const full = stakeResult();
  full.filings[0]!.reportingPersons[0]!.stakePct = null;
  full.filings[0]!.reportingPersons[0]!.stakeReported = "less than 1%";
  full.filings[0]!.purpose = null;
  const r = sec.stakeDiscoveryView(full, { limit: 1 });
  expect(r.filings[0]!.reportingPersons[0]).toMatchObject({ stakePct: null, stakeReported: "less than 1%" });
  expect(r.filings[0]!.purpose).toBeNull();
  expect(r.filingsRead).toBe(11);
  expect(r.presentation.nextOffset).toBe(1);
});

const owners = [{ cik: "101", name: "Buyer One", role: "Director" }, { cik: "202", name: "Buyer Two", role: "CEO" }];
const purchase = (id: number, owner: number, shares: number, price?: number, security = "Common") => ({ owners: [owners[owner]], filed: "2026-09-29",
  accession: `synthetic-${id}`, source: `https://example.com/original-${id}`, filingMarked10b5_1: false,
  transaction: { date: `2026-09-${20 + id}`, code: "P", acquired: true, shares, security, ...(price === undefined ? {} : { price }) },
  ...(price === undefined ? {} : { valueUsd: shares * price }) });
const clusterResult = () => ({ observedAt: "2026-09-30T12:00:00Z", since: "2026-09-01", through: "2026-09-30", universeMembers: 10,
  scannedCompanies: 10, filingsRead: 30, notRegistered: [], amendments: 1, excludedAmendedPurchases: 1, purchasesMissingIdentity: 0,
  clusters: Array.from({ length: 9 }, (_, i) => ({ symbol: `SYN${i}`, company: `Synthetic ${i}`, independentPurchaseGroups: 2, distinctReportingOwners: 2, owners,
    purchases: [purchase(1, 0, 10, 20), purchase(2, 0, 5, 20), purchase(3, 1, 2), purchase(4, 0, 100, 1, "Preferred")], uncertainPurchases: [] })),
  uncertainCandidates: [{ symbol: "UNCERTAIN", company: "Synthetic uncertain", independentPurchaseGroups: 1, distinctReportingOwners: 1, owners: [owners[1]],
    purchases: [purchase(3, 1, 2)], uncertainPurchases: [{ ...purchase(1, 0, 4, 3), valueUsd: undefined,
      possibleAmendments: [{ accession: "synthetic-amendment", filed: "2026-09-30", form: "4/A", source: "https://example.com/amendment", transactions: [{ code: "S" }] }] }] }], errors: [], note: "Uncertain originals do not count as confirmed groups." });

test("purchase summaries preserve distinct classes, missing-price shares and both amendment links; full detail remains reachable", () => {
  const full = clusterResult(), r = sec.purchaseDiscoveryView(full);
  expect([r.clusters.length, r.uncertainCandidates.length, r.presentation.totalCandidates, r.presentation.nextOffset]).toEqual([8, 0, 10, 8]);
  expect(r.clusters[0]!.purchases.map((p: any) => [p.security, p.transactions, p.shares, p.valueUsd, p.sharesWithoutPrice])).toEqual([
    ["Common", 2, 15, 300, 0], ["Common", 1, 2, null, 2], ["Preferred", 1, 100, 100, 0],
  ]);
  expect(r.clusters[0]!.purchases[0].filings).toEqual([
    { accession: "synthetic-1", filed: "2026-09-29", source: "https://example.com/original-1" },
    { accession: "synthetic-2", filed: "2026-09-29", source: "https://example.com/original-2" },
  ]);
  const last = sec.purchaseDiscoveryView(full, { offset: 8 });
  expect([last.clusters.length, last.uncertainCandidates.length, last.presentation.nextOffset]).toEqual([1, 1, null]);
  expect(last.uncertainCandidates[0]!.independentPurchaseGroups).toBe(1);
  expect(last.uncertainCandidates[0]!.uncertainPurchases[0]).toMatchObject({ valueUsd: 12,
    filings: [{ source: "https://example.com/original-1" }], possibleAmendments: [{ form: "4/A", source: "https://example.com/amendment" }] });
  expect(sec.purchaseDiscoveryView(full, { detail: true, offset: 9 }).uncertainCandidates[0]).toEqual(full.uncertainCandidates[0]);
  expect(r.presentation.request).toContain("symbols:[ticker]");
});

const themeResult = () => {
  const sessions = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));
  const histories = new Map(Array.from({ length: 30 }, (_, j) => [`SYN${j}`, sessions.map((date, i) => ({ date, close: 100 + i, open: 100 + i, high: 100 + i, low: 100 + i, volume: 10 }))]));
  const members = [...histories.keys(), "STALE"];
  const changes1w = themes.themeChanges(members, histories, sessions, 5, [...histories.keys(), "REMOVED", "STALE"]);
  const changes4w = themes.themeChanges(members, histories, sessions, 20);
  return { asOf: sessions.at(-1)!, excludedStale: 1, themes: Array.from({ length: 10 }, (_, i) => ({ theme: `Synthetic ${i}`, members: 30,
    constituents: [...histories.keys()], breadth50dMembers: 30, breadth200dMembers: 30, leaders: ["SYN0"], laggards: ["SYN29"], changes1w, changes4w })) };
};

test("theme summary retains literal comparable breadth, stale coverage and counts while detail returns every member", () => {
  const full = themeResult(), r: any = themes.themePresentation(full);
  expect([r.themes.length, r.presentation.totalThemes, r.presentation.nextOffset]).toEqual([8, 10, 8]);
  expect(r.themes[0]!.changes1w.above50d).toMatchObject({ denominator: 30, aboveBefore: 30, aboveNow: 30, changePp: 0, excludedCount: 1 });
  expect(r.themes[0]!.changes1w.removedMemberCount).toBe(1);
  expect(r.themes[0]!.changes1w.membershipBasis).toBe("intersection with observed prior membership");
  expect("constituents" in r.themes[0]!).toBe(false);
  const detailed = themes.themePresentation(full, { theme: "synthetic 0", detail: true });
  expect([detailed.themes.length, detailed.presentation.nextOffset]).toEqual([1, null]);
  expect(detailed.themes[0]).toEqual(full.themes[0]);
  const next = themes.themePresentation(full, { offset: 8 });
  expect(next.themes.map((r) => r.theme)).toEqual(["Synthetic 8", "Synthetic 9"]);
  expect(next.presentation.nextOffset).toBeNull();
  expect(JSON.stringify(r).length < 20000).toBe(true);
});

const recordedEconomics = () => economics.companyEconomics(JSON.parse(fixture("sec-fundamentals/microsoft.json")),
  { value: 20, currency: "USD", asOf: "2026-09-30T14:00:00Z", source: "synthetic quote" }, "2026-09-30");
const references = (data: unknown): Set<string> => {
  const out = new Set<string>();
  const visit = (x: any): void => { if (!x || typeof x !== "object") return;
    if (Array.isArray(x.facts)) x.facts.forEach((id: string) => out.add(id));
    Object.entries(x).filter(([k]) => !["evidence", "filings"].includes(k)).forEach(([, v]) => visit(v)); };
  visit(data);return out;
};

test("Companyfacts drops exactly the unreferenced intermediate facts and their unused filings", () => {
  const r = recordedEconomics();
  expect(Object.keys(r.evidence).length).toBe(86);
  expect(Object.keys(r.filings).length).toBe(10);
  expect(Object.keys(r.evidence).sort()).toEqual([...references(r)].sort());
  expect(r.ttm.revenue.value).toBe(331839000000);
  expect(r.quarters.length).toBe(8);
});

test("compact economics keeps eight quarters, TTM, valuation and every reachable source with tuple schema; full objects are one request away", () => {
  const full = recordedEconomics(), r = economics.economicsView(full);
  expect(r.evidenceColumns).toEqual(["conceptId", "start (null for instant)", "end", "value", "accession"]);
  expect([r.quarters.length, Object.keys(r.evidence).length, Object.keys(r.filings).length]).toEqual([8, 80, 10]);
  expect(r.ttm.revenue.value).toBe(331839000000);
  expect(r.ttm.revenueGrowthPct.value).toBe(17.79);
  expect(r.valuation.priceSales.value).toBe(0.45);
  expect(Object.keys(r.evidence).sort()).toEqual([...references(r)].sort());
  for (const id of references(r)) {
    const [c, start, end, value, accession] = r.evidence[id]!;
    const original = full.evidence[id]!;
    expect([r.concepts[c as string]!.concept, r.concepts[c as string]!.unit, start, end, value, accession]).toEqual([
      original.concept, original.unit, original.start ?? null, original.end, original.value, original.accession,
    ]);
    expect(r.filings[accession as string]!.source).toBe(full.filings[original.accession]!.source);
  }
  expect(economics.economicsView(full, true)).toEqual(full);
  expect(r.detail.request).toContain("detail:true");
  expect(JSON.stringify(r).length < 20000).toBe(true);
});

test("registered MCP accepts detail and pagination for stakes and symbol economics on an isolated SEC cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-compact-mcp-")), cache = join(dir, "cache", "sec");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNBENCH", ibkr: { port: 1, clientId: 98 } }));
  const put = (name: string, text: string) => writeFileSync(join(cache, name), JSON.stringify({ at: Date.now(), text }));
  put("company_tickers.json", JSON.stringify({ 0: { ticker: "SYNTECH", cik_str: 789019, title: "Synthetic tech" }, 1: { ticker: "SYNSTAKE", cik_str: 9999216, title: "Synthetic stake" } }));
  put("companyfacts-0000789019.json", fixture("sec-fundamentals/microsoft.json"));
  put("submissions-0000789019.json", JSON.stringify({ filings: { recent: { form: [], filingDate: [], accessionNumber: [], primaryDocument: [] } } }));
  put("submissions-0009999216.json", JSON.stringify({ filings: { recent: { form: ["SCHEDULE 13D/A"], filingDate: [new Date().toISOString().slice(0, 10)], accessionNumber: ["0009999201-26-000002"], primaryDocument: ["primary_doc.xml"] } } }));
  put("stake-0009999201-26-000002.json", `<DOCUMENT><TYPE>SCHEDULE 13D/A\n<FILENAME>primary_doc.xml\n<TEXT>${fixture("sec-stakes/rainshore-13da.xml")}</TEXT></DOCUMENT>`);
  mkdirSync(join(dir, "positioning", "options"), { recursive: true });
  const totals = { callVolume: 80, putVolume: 160, callOpenInterest: 400, putOpenInterest: 300 };
  writeFileSync(join(dir, "positioning", "options", "FICX.jsonl"), JSON.stringify({ session: "2026-12-04", pass: "close", fetchedAt: "2026-12-04T21:30:00.000Z",
    source: "live", price: 100, ...totals, expiries: [{ expiry: "2026-12-11", ...totals }], pricedMoves: [{ expiry: "2026-12-11", kind: "weekly", strike: 100, movePct: 4 }],
    busiest: [{ expiry: "2026-12-11", side: "put", strike: 100, volume: 160, openInterest: 300, premium: 32000 }] }) + "\n");
  const client = new Client({ name: "compact-test", version: "1" });
  const call = async (name: string, args: any) => {
    const r = await client.callTool({ name, arguments: args });expect(r.isError).toBeFalsy();
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), DESK_IBKR_CLIENT_ID: "98", IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    const r = await call("insiders", { mode: "stakes", symbol: "SYNSTAKE", limit: 1 });
    expect([r.presentation.returnedFilings, r.presentation.nextOffset]).toEqual([1, null]);
    expect("comment" in r.filings[0].reportingPersons[0]).toBe(false);
    const detail = await call("insiders", { mode: "stakes", symbol: "SYNSTAKE", detail: true });
    expect(detail.filings[0].purpose).toBe(stake().purpose);
    expect(detail.filings[0].reportingPersons).toEqual(stake().reportingPersons);
    const compact = await call("symbol", { symbol: "SYNTECH", withFundamentals: true });
    expect(compact.fundamentals.evidenceColumns.length).toBe(5);
    expect(compact.positioningRecord).toBeUndefined();
    const record = (await call("symbol", { symbol: "FICX" })).positioningRecord;
    expect(record.label).toBe("Positioning record: context, no tested edge.");
    expect(record.lines).toContain("Dec 4: 80 call and 160 put contracts traded; calls the first session stored; puts the first session stored.");
    expect(record.detail).toBeUndefined();
    expect(JSON.stringify(record).length).toBeLessThan(1500);
    expect((await call("symbol", { symbol: "FICX", detail: true })).positioningRecord.detail.busiestContracts)
      .toEqual(["Dec 4: the Dec 11 100 put, 160 contracts against 300 open, about $32k in premium."]);
    const expanded = await call("symbol", { symbol: "SYNTECH", withFundamentals: true, detail: true });
    expect(expanded.fundamentals.evidenceColumns).toBeUndefined();
    expect(expanded.fundamentals.quarters[0].operatingIncome.value).toBe(30552000000);
    expect(expanded.fundamentals.evidence[Object.keys(expanded.fundamentals.evidence)[0]!].concept).toBe("us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax");
    const empty = await call("insiders", { mode: "stakes", symbol: "SYNSTAKE", offset: 1 });
    expect(empty.filings).toEqual([]);expect(empty.filingsRead).toBe(1);
  } finally { await client.close();rmSync(dir, { recursive: true, force: true }); }
});

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { accounting, ACCESSION } from "./quality-screen-data";
import { WHOLE_FIELD_CSV_COLUMNS, writeWholeFieldRanking, wholeFieldRanking, wholeFieldRow } from "../../src/data/whole-field-ranking";
import { cachedWholeFieldIssuer } from "../../src/data/whole-field-sec";
import { recordShareUnitEvidence, shareUnitEvidence } from "../../src/data/whole-field-unit-evidence";
import { usRegularCloseMinute } from "../../src/data/volume";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = process.argv[2]!;
for (const sub of ["market-history", "account-readings", "cache/earnings"]) mkdirSync(join(dir, sub), { recursive: true });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ universesFile: "themes.json", ibkr: { account: "SYNTHETIC" }, marketdata: { dailyBudget: 0 }, sec: { contact: "research@example.test" } }));
writeFileSync(join(dir, "themes.json"), JSON.stringify({ universes: { synthetic: ["AAA", "BBB", "BANK", "IFRS", "NOP"] } }));
const symbols = ["AAA", "BBB", "BANK", "IFRS", "NOP", "QQQ"];
const dates: string[] = []; let day = new Date("2025-07-01T00:00:00Z");
while (day.toISOString().slice(0, 10) <= "2026-10-15") { const date = day.toISOString().slice(0, 10); if (![0, 6].includes(day.getUTCDay()) && (date < "2026-01-01" || usRegularCloseMinute(date) !== undefined)) dates.push(date); day = new Date(day.getTime() + 864e5); }
for (const symbol of symbols) writeFileSync(join(dir, "market-history", `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: dates.map(date => ({ date, open: 100, high: 110, low: 90, close: 100, volume: 10, volumeComplete: true, complete: true, provenance: { source: "synthetic", session: "regular", currency: "USD", adjustment: "split-adjusted", volumeBasis: "observed synthetic volume" } })) } }));
writeFileSync(join(dir, "account-readings", "2026-10-14T20-00-00.000Z.json"), JSON.stringify({ account: "SYNTHETIC", accounts: 1, fetchedAt: "2026-10-14T20:00:00.000Z", baseCurrency: "USD", netLiquidation: 100, totalCash: 0, fx: { USD: 1 }, fills: [], positions: [{ symbol: "HELD", secType: "STK", quantity: 1, currency: "USD", marketPrice: 100, marketValue: 100, avgCost: 100, unrealizedPnl: 0 }] }));
for (const symbol of symbols) writeFileSync(join(dir, "cache/earnings", `${symbol}.json`), JSON.stringify({ fetchedAt: "2026-10-14T22:00:00Z", rows: [{ reportDate: "2026-08-01", reportTime: "after close", fiscal: "2026Q2", reportedEPS: 1 }, { reportDate: "2026-11-01", reportTime: "after market close", fiscal: "2026Q3" }] }));
const entries = ["AAA", "BBB", "BANK", "IFRS"].map((ticker, i) => ({ ticker, cik_str: 900000001 + i, title: "Synthetic issuer" }));
let safeHeaders = true, fetches = 0, brokerCalls = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input); fetches++;
  if (!url.startsWith("https://www.sec.gov/") && !url.startsWith("https://data.sec.gov/")) { brokerCalls++; throw new Error("Unexpected provider"); }
  safeHeaders &&= new Headers(init?.headers).get("User-Agent") === "oml-desk/1.2 (private market research; research@example.test)";
  if (url.endsWith("company_tickers.json")) return Response.json(Object.fromEntries(entries.map((e, i) => [i, e])));
  const cik = Number(url.match(/CIK(\d+)\.json/)?.[1]), entry = entries.find(e => e.cik_str === cik);
  if (!entry) return new Response(null, { status: 404 });
  if (url.includes("submissions")) return Response.json({ cik, sic: entry.ticker === "BANK" ? "6022" : "3571", tickers: [entry.ticker] });
  const data = accounting(); data.cik = cik;
  if(entry.ticker==="BANK") for(const tag of ["Deposits","LoansAndLeasesReceivableNetReportedAmount"]) data.facts["us-gaap"]![tag]={units:{USD:[{end:"2026-06-30",val:1e9,filed:"2026-08-01",form:"10-Q",accn:ACCESSION}]}};
  if (entry.ticker === "IFRS") data.facts = { "ifrs-full": {} };
  else data.facts.dei = { EntityCommonStockSharesOutstanding: { units: { shares: [{ end: "2026-07-31", val: entry.ticker === "BBB" ? 1e6 : 1e9, filed: "2026-08-01", form: "10-Q", accn: ACCESSION }] } } };
  return Response.json(data);
}) as typeof fetch;
const result = await writeWholeFieldRanking({ refresh: true, outputDir: join(dir, "output") });
const snapshot = JSON.parse(readFileSync(result.files.json, "utf8"));
const all = [...snapshot.rows, ...snapshot.financials, ...snapshot.coverageMembers];
const before = fetches; globalThis.fetch = (async () => { fetches++; throw new Error("Cached reads must not fetch"); }) as unknown as typeof fetch;
wholeFieldRanking(); wholeFieldRanking({ view: "financials" }); wholeFieldRanking({ view: "coverage" });
recordShareUnitEvidence({cik:"0900000001",periodEnd:"2026-06-30",publishedOn:"2026-08-01",source:"https://issuer.example/synthetic-report",statement:"1 ADR equals five ordinary shares."});
const datedEvidence=shareUnitEvidence("0900000001","2026-07-31")===undefined&&shareUnitEvidence("0900000001","2026-08-01")?.ordinaryPerListedUnit===5;
const shifted=structuredClone(cachedWholeFieldIssuer("0900000001")!);
shifted.facts.facts["us-gaap"]!.WeightedAverageNumberOfSharesOutstandingBasic={units:{shares:shifted.facts.facts["us-gaap"]!.Revenues!.units.USD!.map((f,i)=>({...f,val:i<4?1e9:2e9}))}};
const member={symbol:"AAA",held:false,favorite:false,themes:[],identityUnresolved:false};
const rawShift=await wholeFieldRow(member,shifted,"2026-10-15",dates);
shifted.primary={count:{date:"2026-06-30",count:2e9,classes:{},source:"https://issuer.example/synthetic-report",filed:"2026-08-01",form:"10-Q",basis:"same-filing reported count"},changePct:100,changeBasis:"same-filing restated comparison",source:"https://issuer.example/synthetic-report",filed:"2026-08-01",form:"10-Q",ordinaryPerListedUnit:1,conversionSource:null};
const normalizedShift=await wholeFieldRow(member,shifted,"2026-10-15",dates);
const extremeChangesFlagged=rawShift.flags.includes("raw_share_count_change_above_50pct_basis_review")&&rawShift.marketValue===null&&normalizedShift.flags.includes("share_count_change_above_50pct");
const client = new Client({ name: "whole-field-test", version: "1" });
let mcpRegistered = false, mcpAllViews = false;
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/whole-field-mcp-probe.ts"], cwd: join(import.meta.dir, "../.."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "legacy") }, stderr: "pipe" }));
  mcpRegistered = (await client.listTools()).tools.some(t => t.name === "whole_field_ranking");
  const pages = [];
  for (const view of ["ranked", "financials", "coverage"]) {
    const result = await client.callTool({ name: "whole_field_ranking", arguments: { view, limit: 1 } });
    if (result.isError) throw new Error("Synthetic whole-field MCP read failed");
    pages.push(JSON.parse((result.content as { text: string }[])[0]!.text));
  }
  mcpAllViews = pages.every(p => p.available && p.rows.length === 1) && pages[0].rows[0].symbol === "AAA" && pages[1].rows[0].symbol === "BANK" && pages[2].rows[0].status !== "gated";
} finally { await client.close(); }
console.log(JSON.stringify({ safeHeaders, noRawArchive: !existsSync(join(dir, "cache/sec")) || readdirSync(join(dir, "cache/sec")).length === 0,
  cachedFetches: fetches - before, allColumns: all.every(r => WHOLE_FIELD_CSV_COLUMNS.every(k => Object.hasOwn(r, k))), heldJoined: all.some(r => r.symbol === "HELD" && r.held),
  foreignVisible: all.some(r => r.symbol === "IFRS" && r.status === "gap" && r.reportedQuarters === null), bankUnscored: snapshot.financials.length === 1 && snapshot.financials[0].totalScore === null,
  brokerCalls, mcpRegistered, mcpAllViews,datedEvidence,extremeChangesFlagged, earningsVwap: snapshot.rows[0]?.earningsAnchoredVwap, earningsVwapStart: snapshot.rows[0]?.earningsVwapStartDate, scoreCount: snapshot.coverage.scored, csv: basename(result.files.csv) }));

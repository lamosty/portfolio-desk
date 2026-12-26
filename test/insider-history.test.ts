import { resetHttpFixture } from "./fixtures/http-state";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { insiderHistoryQuarters, insiderZipTable, parseInsiderIndex, parseInsiderQuarter, purchaseCluster, type InsiderHistoryTarget } from "../src/data/sec";
import { fixtureZip } from "./fixtures/insider-history-probe";
const fixture = join(import.meta.dir, "fixtures/insider-history"), index = readFileSync(join(fixture, "master.idx"), "utf8");
const table = (name: string) => readFileSync(join(fixture, `${name}.tsv`), "utf8");
const targets: InsiderHistoryTarget[] = [{ symbol: "TSTA", cik: "101", company: "Synthetic Company", from: "2025-01-02", through: "2025-03-31", sessions: 60 }];
const parse = () => parseInsiderQuarter(table, index, targets, "https://www.sec.gov/files/insider-transactions/2025q1_form345.zip");
function setup() {
  resetHttpFixture();
  const dir = mkdtempSync(join(tmpdir(), "desk-insider-history-"));
  mkdirSync(join(dir, "sources/data/market-history"), { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNBENCH", omlDir: "sources" }));
  writeFileSync(join(dir, "sources/data/market-history/tsta.json"), JSON.stringify({ series: { TRADES: [{ date: "2025-01-02", close: 10 }, { date: "2025-03-31", close: 12 }] } }));
  return dir;
}
function run(dir: string, phase = "normal") {
  const r = Bun.spawnSync({ cmd: ["bun", join(import.meta.dir, "fixtures/insider-history-probe.ts"), phase], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), SEC_USER_AGENT: "oml-desk synthetic fixture contact@example.test" } });
  if (r.exitCode) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}
test("quarter plan uses each symbol's actual range, including sparse long histories", () => {
  expect(insiderHistoryQuarters([{ symbol: "TSTA", from: "2024-12-03", through: "2025-04-02", sessions: 3 }])).toEqual(["2024-Q4", "2025-Q1", "2025-Q2"]);
});
test("quarterly index retains issuer/filer aliases, excluding other forms", () => {
  expect(parseInsiderIndex(index).length).toBe(9);
  expect(parseInsiderIndex(index)[0]).toEqual({ cik: "101", path: "edgar/data/101/0000000101-25-000001.txt", ref: { form: "4", filed: "2025-01-16", accession: "0000000101-25-000001", doc: "0000000101-25-000001.txt" } });
  expect(() => parseInsiderIndex("not an index")).toThrow();
});
test("SEC ZIP extraction preserves the literal primary table and rejects bad archives", () => {
  expect(insiderZipTable(fixtureZip(), "SUBMISSION.tsv")).toBe(table("SUBMISSION"));
  expect(() => insiderZipTable(Buffer.from("<html>denied</html>"), "SUBMISSION.tsv")).toThrow();
});
test("bulk history includes only eligible acquired nonderivative P rows and all amendments", () => {
  const p = parse();
  expect(p.filings.map((f) => [f.ref.accession, f.ref.form, f.data.transactions.map((t) => [t.date, t.code, t.shares])])).toEqual([
    ["0000000101-25-000001", "4", [["2025-01-15", "P", 12]]],
    ["0000000101-25-000005", "4/A", [["2025-01-15", "S", 12]]],
    ["0000000101-25-000006", "4", [["2025-01-25", "P", 8]]],
  ]);
  expect(p.unresolved.map((i) => i.ref.accession)).toEqual(["0000000101-25-000007", "0000000101-25-000008"]);
});
test("historical roles, original amendment dates, primary links, flag absence and footnotes survive", () => {
  const p = parse();
  expect(p.filings[0]).toMatchObject({ symbols: ["TSTA"], company: "Synthetic Company", source: "https://www.sec.gov/Archives/edgar/data/101/0000000101-25-000001.txt", data: { owners: [{ cik: "301", name: "Synthetic Owner", role: "CEO, Director" }], planned10b5_1: true }, footnotes: { F1: "Synthetic private purchase; inspect the linked filing." } });
  expect(p.filings[1]!.ref.originalFiled).toBe("2025-01-16");
  expect(p.filings[1]!.planFlagReported).toBe(false);
});
test("index/data disagreement requires original verification; missing purchase numbers are not guessed", () => {
  const mismatch = parseInsiderQuarter((n) => n === "SUBMISSION" ? table(n).replace("16-JAN-2025", "17-JAN-2025") : table(n), index, targets, "synthetic");
  expect(mismatch.unresolved.map((i) => i.ref.accession)).toEqual(["0000000101-25-000001", "0000000101-25-000007", "0000000101-25-000008"]);
  expect(() => parseInsiderQuarter((n) => n === "NONDERIV_TRANS" ? table(n).replace("P\t12\t10", "P\t\t10") : table(n), index, targets, "synthetic")).toThrow("numeric share count");
});
test("dry run checks bars before providers and skips a symbol without bars", () => {
  const dir = setup(); try { const r = run(dir, "dry"); expect(r.calls).toEqual([]); expect(r.result.missingBars).toEqual(["TSTNOBARS"]); expect(r.result.quarters).toEqual(["2025-Q1"]); expect(r.result.coverage).toEqual([{ symbol: "TSTA", from: "2025-01-02", through: "2025-03-31", sessions: 2 }]); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("unfinished XML work checkpoints, resumes without repeat fetches, then skips a finished quarter", () => {
  const dir = setup(); try {
    const first = run(dir); expect(first.result.quarters[0]).toMatchObject({ status: "incomplete; rerun to resume", unresolved: 1, purchaseRows: 2 }); expect(first.agentPresent).toBe(true);
    const second = run(dir); expect(second.calls).toEqual(["https://www.sec.gov/Archives/edgar/data/101/0000000101-25-000008.txt"]);
    expect(second.result.quarters[0]).toMatchObject({ status: "complete", unresolved: 0, purchaseRows: 3 });
    expect(second.history.filings.some((f: any) => f.cik === "999")).toBe(false);
    const third = run(dir); expect(third.calls).toEqual([]); expect(third.result.quarters[0].status).toBe("already complete");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("historical clusters start on public filing dates, retain amended past events, and do not invent buyers", () => {
  const dir = setup(); try {
    run(dir); const r = run(dir);
    expect(r.clusters.events.map((e: any) => [e.symbol, e.date, e.independentPurchaseGroups])).toEqual([["TSTA", "2025-01-26", 2], ["TSTA", "2025-01-17", 2]]);
    expect(r.tool).toMatchObject({ clustersFound: 2, purchaseRows: 3, presentation: { returned: 1, omitted: 1, nextOffset: 1 } });
    expect(r.tool.events[0]).toMatchObject({ date: "2025-01-26", shares: 28, valueWherePriceReported: 188, rowsMissingPrice: 0 });
    expect(r.clusters.events[0].purchases.map((p: any) => [p.filingMarked10b5_1, p.planFlagReported])).toEqual([[false, false], [false, true]]);
    expect(r.detail).toMatchObject({ amendmentFilings: 1, purchaseRowsMissingIdentity: 0, filingPresentation: { total: 4, returned: 4, omitted: 0 } });
    expect(r.detail.filings.map((f: any) => f.ref.form)).toEqual(["4", "4/A", "4", "4"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("older amendments cannot suppress later filings, but an original remains uncertain", () => {
  const f = parse().filings;
  const before = purchaseCluster(f, "2025-01-01", "2025-01-31");
  expect(before.purchases.map((p) => p.accession)).toEqual(["0000000101-25-000006"]);
  expect(before.uncertainPurchases.map((p) => p.accession)).toEqual(["0000000101-25-000001"]);
});
test("an old index denial remains a failure and produces no false completed history", () => {
  const dir = setup(); try { const r = run(dir, "invalid"); expect(r.failed).toBe(true); expect(r.history.missing).toBe(true); expect(r.history.quarters).toEqual([]); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recent original XML caches are retained before bounded historical network work", () => {
  const dir = setup(); try {
    const r = run(dir, "cached");
    expect(r.calls.filter((u: string) => u.includes("/edgar/data/"))).toEqual([]);
    expect(r.result.filingRequests).toBe(0);
    expect(r.history.purchaseRows).toBe(3);
    expect(r.history.quarters[0]).toMatchObject({ complete: false, unresolved: 1 });
    expect(r.clusters.events.map((e: any) => e.date)).toEqual(["2025-01-26", "2025-01-17"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reused ticker cannot combine buyers from different SEC issuers into a cluster", () => {
  const dir = setup(); try {
    const r = run(dir, "reuse");
    expect(r.history.filings.filter((f: any) => f.cik === "999").length).toBe(1);
    expect(r.clusters.events).toEqual([]);
    expect(r.tool.clustersFound).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("expanded bar coverage reparses cached sources and includes previously excluded purchases", () => {
  const dir = setup(); try {
    run(dir); run(dir);
    writeFileSync(join(dir, "sources/data/market-history/tsta.json"), JSON.stringify({ series: { TRADES: [{ date: "2025-01-01", close: 10 }, { date: "2025-03-31", close: 12 }] } }));
    const r = run(dir, "expand");
    expect(r.calls).toEqual([]);
    expect(r.result.quarters[0]).toMatchObject({ status: "complete", purchaseRows: 4 });
    expect(r.history.filings.flatMap((f: any) => f.data.transactions).some((t: any) => t.date === "2025-01-01")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("prior-quarter purchases reported in a later quarter survive bulk and XML paths", () => {
 const dir=setup();try {
  const r=run(dir,"boundary");
  expect(r.history.filings.map((f:any)=>f.ref.accession).sort()).toEqual(["0000000101-25-000001","0000000101-25-000008"]);
  expect(r.history.purchaseRows).toBe(2);
  expect(r.clusters.events.map((e:any)=>e.date)).toEqual(["2025-04-02"]);
  const again=run(dir,"boundary");expect(again.calls).toEqual([]);
  // A completed checkpoint from the old quarter-clipped implementation reparses cached
  // sources when the full transaction range is recognized, without redownloading them.
  const file=join(dir,"insider-history/2025-Q2.json"),old=JSON.parse(readFileSync(file,"utf8"));
  old.targets[0].from="2025-04-01";old.filings=[];writeFileSync(file,JSON.stringify(old));
  const migrated=run(dir,"boundary");expect(migrated.calls).toEqual([]);expect(migrated.history.purchaseRows).toBe(2);
  const advanced=run(dir,"boundary-advance");expect(advanced.result.quarters.slice(0,2).map((q:any)=>q.status)).toEqual(["already complete","already complete"]);
  expect(advanced.calls).toEqual(["https://www.sec.gov/Archives/edgar/full-index/2025/QTR3/master.gz"]);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("a quarter index cached before quarter close refreshes once, then resumes offline", () => {
 const dir=setup();try {
  const r=run(dir,"rollover");expect(r.indexRequests).toBe(1);expect(r.finalRows).toBe(9);expect(r.repeatRequests).toBe(0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

import "./fixtures/scoring-config";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as sec from "../src/data/sec";
import { PoliteRefusal, withPoliteHttp } from "../src/data/polite-http";
import { runBtcFlowCollection } from "../scripts/collect-btc-flows";
import { BTC_FILING_FUNDS, btcFundFilingLine, collectBtcFundFilings, extractBitcoinHeld, filingRecord, readBtcFundFilings } from "../src/data/btc-fund-filings";
import { btcFlowLines, collectBtcFlows } from "../src/data/btc-flows";
import { accounting, fact, fidelityFiling, quarterFilings, submissions } from "./fixtures/btc-fund-filings";

const NOW = Date.parse("2026-03-01T10:00:00Z"), IBIT = BTC_FILING_FUNDS[0]!, FBTC = BTC_FILING_FUNDS[1]!;
const root = () => mkdtempSync(join(tmpdir(), "btc-fund-filings-"));
const xml = readFileSync(join(import.meta.dir, "fixtures/btc-fund-bitcoin.xml"), "utf8");
const emptyVenues = async (url: string) => {
  const host = new URL(url).hostname;
  if (["api.exchange.coinbase.com", "publicreporting.cftc.gov"].includes(host)) return Response.json([]);
  if (host === "www.deribit.com") return Response.json({ result: [] });
  return Response.json({ code: "0", data: [] });
};
// Explicit pacing scope exercises isolated pause files, so advance an injected
// clock for the other venues instead of waiting their real host intervals.
function pacing(stateDir: string) {
  let clock = Date.now();
  return { stateDir, now: () => clock, sleep: async (ms: number) => { clock += ms; } };
}
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });
function mockSec(options: { missing?: boolean; instanceFails?: boolean; onlyQ3?: boolean; quarterCount?: number; calls?: string[] } = {}) {
  const calls = options.calls ?? [];
  const mock = spyOn(sec, "secFetch").mockImplementation(async (url: string) => {
    calls.push(url);
    if (url.includes("/submissions/CIK")) {
      const cik = url.includes(IBIT.cik) ? IBIT.cik : FBTC.cik;
      return Response.json(submissions(cik, cik === IBIT.cik ? options.onlyQ3 ? [quarterFilings[2]] : quarterFilings.slice(0, options.quarterCount) : [fidelityFiling]));
    }
    if (url.includes("/companyfacts/")) return Response.json(accounting(url.includes(IBIT.cik) ? IBIT.cik : FBTC.cik));
    if (url.endsWith("/index.json")) return Response.json({ directory: { item: [
      { name: "fidelity_cal.xml", type: "text/xml" }, { name: "fidelity_lab.xml", type: "text/xml" },
      { name: "fidelity_htm.xml", type: "text/xml" }, { name: "../../untrusted.xml" },
    ] } });
    if (url.endsWith("/fidelity_htm.xml")) return options.instanceFails ? new Response("synthetic failure", { status: 503 }) : new Response(options.missing ? xml.replaceAll("Global Bitcoin", "Other") : xml);
    throw new Error("Unexpected SEC fixture request");
  });
  restore = () => mock.mockRestore();
  return calls;
}

test("facts use accession, real period, filed date and unit; the cover's misleading frame is ignored", () => {
  const data = accounting(), f = quarterFilings[2];
  const rows = data.facts["us-gaap"]!.TemporaryEquitySharesOutstanding!.units.shares!;
  rows.push({ ...fact(f, 99999), accn: quarterFilings[1].accession }, { ...fact(f, 88888), filed: "2026-01-01" }, fact(f, 77777, undefined, "2024-09-30"));
  data.facts["us-gaap"]!.TemporaryEquitySharesOutstanding!.units.USD = [fact(f, 55555)];
  const r = filingRecord(IBIT, f, data, [...quarterFilings]);
  expect(r.sharesOutstanding).toBe(1000); expect(r.bitcoinHeld).toBe(500);
  expect(r.coverShares).toEqual({ shares: 1100, date: "2025-10-31" });
  expect(r.periodStart).toBe("2025-07-01"); expect(r.periodEnd).toBe("2025-09-30"); expect(r.filed).toBe("2025-11-06");
  rows.push(fact(f, 1001));
  expect(filingRecord(IBIT, f, data, [...quarterFilings]).sharesOutstanding).toBeUndefined();
});

test("same-year cumulative facts produce Q1 through Q4, including the 10-K quarter", () => {
  const data = accounting();
  const results = quarterFilings.map(f => filingRecord(IBIT, f, data, [...quarterFilings]));
  expect(results.map(r => [r.sharesCreated, r.sharesRedeemed, r.derived])).toEqual([[100, 20, true], [150, 50, true], [150, 50, true], [200, 80, true]]);
  expect(results[3]!.periodStart).toBe("2025-10-01"); expect(results[3]!.form).toBe("10-K");
  const next = { ...quarterFilings[0], accession: "0001980994-26-000005", filed: "2026-05-06", periodEnd: "2026-03-31" } as const;
  data.facts["us-gaap"]!.StockIssuedDuringPeriodSharesNewIssues!.units.shares!.push({ ...fact(quarterFilings[0], 40, "2026-01-01", "2026-03-31"), accn: next.accession, filed: next.filed });
  data.facts["us-gaap"]!.StockIssuedDuringPeriodSharesPeriodIncreaseDecrease!.units.shares!.push({ ...fact(quarterFilings[0], 30, "2026-01-01", "2026-03-31"), accn: next.accession, filed: next.filed });
  const r = filingRecord(IBIT, next, data, [...quarterFilings, next]);
  expect([r.sharesCreated, r.sharesRedeemed]).toEqual([40, 10]);
  const gap = filingRecord(IBIT, quarterFilings[2], data, [quarterFilings[2]]);
  expect(gap.sharesCreated).toBeUndefined(); expect(gap.missing.sharesCreated).toContain("baseline");
});

test("FBTC direct quarterly counts stay direct; an old annual bitcoin figure is never carried forward", () => {
  const r = filingRecord(FBTC, fidelityFiling, accounting(FBTC.cik), [fidelityFiling]);
  expect([r.sharesCreated, r.sharesRedeemed, r.derived]).toEqual([200, 50, false]);
  expect(r.bitcoinHeld).toBeUndefined(); expect(r.missing.bitcoinHeld).toBeDefined();
});

test("inconsistent issuer share tags stay missing instead of creating a false flow estimate", () => {
  const data = accounting(FBTC.cik);
  data.facts["us-gaap"]!.StockIssuedDuringPeriodSharesPeriodIncreaseDecrease = { units: { shares: [fact(fidelityFiling, 140, "2025-07-01")] } };
  const r = filingRecord(FBTC, fidelityFiling, data, [fidelityFiling]);
  expect(r.sharesCreated).toBeUndefined(); expect(r.sharesRedeemed).toBeUndefined();
  expect(r.missing.sharesCreated).toContain("conflict"); expect(r.missing.sharesRedeemed).toContain("conflict");
});

test("complete instance extraction resolves the typed bitcoin member, entity, date and shares unit", () => {
  expect(extractBitcoinHeld(xml, FBTC.cik, "2025-09-30")).toBe(250);
  expect(extractBitcoinHeld(xml, FBTC.cik, "2025-06-30")).toBeUndefined();
  expect(extractBitcoinHeld(xml, IBIT.cik, "2025-09-30")).toBeUndefined();
  expect(extractBitcoinHeld(xml.replace('unitRef="shares" decimals="0">250', 'unitRef="dollars" decimals="0">250'), FBTC.cik, "2025-09-30")).toBeUndefined();
  expect(extractBitcoinHeld(xml.replace('decimals="0">250', 'decimals="0" xsi:nil="true">'), FBTC.cik, "2025-09-30")).toBeUndefined();
  expect(() => extractBitcoinHeld('<!DOCTYPE x [<!ENTITY x SYSTEM "https://synthetic.invalid">]>' + xml, FBTC.cik, "2025-09-30")).toThrow();
  expect(() => extractBitcoinHeld(xml.slice(0, -20), FBTC.cik, "2025-09-30")).toThrow();
});

test("an unprefixed shares measure under a default xbrli namespace still counts as shares", () => {
  const plain = xml.replace("<xbrli:xbrl ", '<xbrli:xbrl xmlns="http://www.xbrl.org/2003/instance" ')
    .replace("<xbrli:measure>xbrli:shares</xbrli:measure>", "<measure>shares</measure>");
  expect(plain).toContain("<measure>shares</measure>");
  expect(extractBitcoinHeld(plain, FBTC.cik, "2025-09-30")).toBe(250);
  // Without a default namespace the same bare word is not xbrli shares.
  const unbound = xml.replace("<xbrli:measure>xbrli:shares</xbrli:measure>", "<xbrli:measure>shares</xbrli:measure>");
  expect(extractBitcoinHeld(unbound, FBTC.cik, "2025-09-30")).toBeUndefined();
});

test("iShares' own BitcoinBalance tag gives the coin count; the same name from another issuer does not", () => {
  const own = (ns: string) => `<?xml version="1.0" encoding="UTF-8"?>
<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:own="${ns}">
  <context id="i"><entity><identifier scheme="http://www.sec.gov/CIK">${IBIT.cik}</identifier></entity><period><instant>2025-09-30</instant></period></context>
  <unit id="Pure"><measure>pure</measure></unit>
  <own:BitcoinBalance contextRef="i" decimals="INF" unitRef="Pure">4321</own:BitcoinBalance>
  <own:BitcoinBalance contextRef="i" decimals="INF" unitRef="Pure">4321</own:BitcoinBalance>
</xbrl>`;
  expect(extractBitcoinHeld(own("http://www.ishares.com/20250930"), IBIT.cik, "2025-09-30")).toBe(4321);
  expect(extractBitcoinHeld(own("http://www.example.invalid/20250930"), IBIT.cik, "2025-09-30")).toBeUndefined();
  expect(extractBitcoinHeld(own("http://www.ishares.com/20250930").replace(">4321<", ">4322<"), IBIT.cik, "2025-09-30")).toBeUndefined();
});

test("collector stores private quarterly records, fills FBTC from the indexed instance, and checks only submissions next time", async () => {
  const dir = root(), calls = mockSec();
  const result = await collectBtcFundFilings({ root: dir, now: NOW });
  expect(result).toMatchObject({ stored: 5, added: 5, changed: 0, lastDate: "2025-12-31" });
  const store = readBtcFundFilings(dir)!;
  expect(store.records.find(r => r.symbol === "FBTC")!).toMatchObject({ bitcoinHeld: 250, bitcoinSource: "instance", sharesCreated: 200, sharesRedeemed: 50 });
  expect(statSync(join(dir, "btc-fund-filings.json")).mode & 0o777).toBe(0o600);
  expect(calls.filter(u => u.endsWith("/fidelity_htm.xml"))).toHaveLength(1);
  const file = readFileSync(join(dir, "btc-fund-filings.json"), "utf8"); calls.length = 0;
  expect(await collectBtcFundFilings({ root: dir, now: NOW + 86_400_000 })).toMatchObject({ added: 0, changed: 0 });
  expect(calls).toEqual([`https://data.sec.gov/submissions/CIK${IBIT.cik}.json`, `https://data.sec.gov/submissions/CIK${FBTC.cik}.json`]);
  expect(readFileSync(join(dir, "btc-fund-filings.json"), "utf8")).toBe(file);
});

test("absent instance quantities remain empty with a reason, without reusing annual BTC", async () => {
  const dir = root(); mockSec({ missing: true });
  await collectBtcFundFilings({ root: dir, now: NOW });
  const r = readBtcFundFilings(dir)!.records.find(r => r.symbol === "FBTC")!;
  expect(r.bitcoinHeld).toBeUndefined(); expect(r.missing.bitcoinHeld).toBeTruthy();
  expect(btcFundFilingLine(dir)).toContain("bitcoin holding unavailable");
});

test("a failed instance request fails this run with its HTTP reason while keeping the other fund", async () => {
  const dir = root(); mockSec({ instanceFails: true });
  await expect(collectBtcFundFilings({ root: dir, now: NOW })).rejects.toThrow("HTTP 503");
  expect(readBtcFundFilings(dir)!.records.every(r => r.symbol === "IBIT")).toBe(true);
});

test("a new IBIT quarter refreshes its facts while unchanged FBTC retains its exact-filing instance", async () => {
  const dir = root(), options = { quarterCount: 1 }, calls = mockSec(options);
  await collectBtcFundFilings({ root: dir, now: NOW }); calls.length = 0;
  options.quarterCount = 4;
  expect(await collectBtcFundFilings({ root: dir, now: NOW })).toMatchObject({ stored: 5, added: 3, changed: 0 });
  expect(calls.filter(u => u.includes("/companyfacts/"))).toEqual([`https://data.sec.gov/api/xbrl/companyfacts/CIK${IBIT.cik}.json`]);
  expect(calls.some(u => u.includes("/Archives/"))).toBe(false);
  expect(readBtcFundFilings(dir)!.records.find(r => r.symbol === "FBTC")!.bitcoinHeld).toBe(250);
});

test("a filing amendment replaces one quarter and refreshes the amended instance, preserving other quarters", async () => {
  const dir = root(); mockSec();
  await collectBtcFundFilings({ root: dir, now: NOW }); restore!(); restore = undefined;
  const amendment = { ...fidelityFiling, form: "10-Q/A", accession: "0001852317-26-000002", filed: "2026-02-25" };
  const data = accounting(FBTC.cik);
  for (const tags of Object.values(data.facts)) for (const f of Object.values(tags)) for (const rows of Object.values(f.units))
    for (const row of rows) { row.form = amendment.form; row.accn = amendment.accession; row.filed = amendment.filed; }
  let factsRead = 0, instancesRead = 0;
  const mock = spyOn(sec, "secFetch").mockImplementation(async (url: string) => {
    if (url.includes("/submissions/")) return Response.json(submissions(url.includes(IBIT.cik) ? IBIT.cik : FBTC.cik, url.includes(IBIT.cik) ? quarterFilings : [amendment, fidelityFiling]));
    if (url.includes("/companyfacts/")) { factsRead++; expect(url).toContain(FBTC.cik); return Response.json(data); }
    if (url.endsWith("/index.json")) { expect(url).toContain(amendment.accession.replaceAll("-", "")); return Response.json({ directory: { item: [{ name: "amended_htm.xml" }] } }); }
    if (url.endsWith("/amended_htm.xml")) { instancesRead++; return new Response(xml.replace('decimals="0">250', 'decimals="0">260')); }
    throw new Error("Unexpected amended fixture request");
  });
  restore = () => mock.mockRestore();
  expect(await collectBtcFundFilings({ root: dir, now: NOW })).toMatchObject({ stored: 5, added: 0, changed: 1 });
  expect(factsRead).toBe(1); expect(instancesRead).toBe(1);
  expect(readBtcFundFilings(dir)!.records.find(r => r.symbol === "FBTC")).toMatchObject({ accession: amendment.accession, filed: amendment.filed, form: "10-Q/A", bitcoinHeld: 260 });
});

test("the market line is store-only, dates each fund separately, and calls the ratio calculation an estimate", async () => {
  const dir = root();
  expect(btcFundFilingLine(dir)).toBe("US spot bitcoin funds, from their SEC filings (quarterly): not collected yet.");
  const calls = mockSec({ onlyQ3: true });
  await collectBtcFundFilings({ root: dir, now: NOW }); calls.length = 0;
  const line = btcFlowLines(dir, NOW).at(-1)!;
  expect(line).toContain("IBIT, Q3 2025 (2025-07-01 to 2025-09-30), filed 2025-11-06");
  expect(line).toContain("holding 500 bitcoin on 2025-09-30");
  expect(line).toContain("FBTC, Q3 2025"); expect(line).toContain("about 19 bitcoin net in, estimated at the quarter-end bitcoin per share");
  expect(calls).toHaveLength(0);
  writeFileSync(join(dir, "btc-fund-filings.json"), "{");
  expect(btcFundFilingLine(dir)).toContain("cannot be read");
});

test("a failed SEC step does not stop successful premium and leverage steps or leak request details", async () => {
  const dir = root(), calls: string[] = [];
  const mock = spyOn(sec, "secFetch").mockImplementation(async () => { throw new Error("synthetic private transport detail"); });
  restore = () => mock.mockRestore();
  const result = await collectBtcFlows({ root: dir, now: NOW, policy: { fetch: async (url: string) => { calls.push(url); return emptyVenues(url); } } });
  expect(result.fundFilings).toHaveProperty("error");
  expect(JSON.stringify(result.fundFilings)).toContain("SEC request failed in transport");
  for (const name of ["premium", "okx", "deribit", "cme"] as const) expect(result[name]).not.toHaveProperty("error");
  expect(calls.length).toBeGreaterThan(0); expect(JSON.stringify(result)).not.toContain("synthetic private transport detail");
});

test("an existing shared SEC pause skips without any SEC request, keeps saved bytes and succeeds with four sources", async () => {
  const dir = root(); mockSec();
  await collectBtcFundFilings({ root: dir, now: NOW }); restore!(); restore = undefined;
  const file = join(dir, "btc-fund-filings.json"), before = readFileSync(file, "utf8"), stamp = statSync(file).mtimeMs;
  const stateDir = root(), until = Date.now() + 3_600_000, stateFile = join(stateDir, "sec.gov.json");
  const state = JSON.stringify({ next: 0, until, status: 403, reason: "synthetic refusal" });
  writeFileSync(stateFile, state, { mode: 0o600 });
  const mock = spyOn(sec, "secFetch").mockImplementation(async () => { throw new Error("A paused source must not be asked"); });
  restore = () => mock.mockRestore();
  const run = await withPoliteHttp(pacing(stateDir), () => runBtcFlowCollection([], { dataDir: dir, now: () => NOW, policy: { fetch: emptyVenues } }));
  const message = `SEC fund filings skipped: SEC asked us to pause until ${new Date(until).toISOString().slice(0, 19).replace("T", " ")} UTC; saved records kept`;
  expect(mock).not.toHaveBeenCalled();
  expect(run.exitCode).toBe(0); expect(run.lines).toContain(message);
  expect(run.lines.at(-1)).toMatch(/^Bitcoin flow series: 4 of 5 sources read, skipped: fundFilings;/);
  expect(run.status.series.fundFilings).toEqual({ skipped: message });
  expect(readFileSync(file, "utf8")).toBe(before); expect(statSync(file).mtimeMs).toBe(stamp);
  expect(readFileSync(stateFile, "utf8")).toBe(state);
});

test("a refusal raised during collection remains a failure with its HTTP reason and UTC pause time", async () => {
  const dir = root(), stateDir = root(), until = Date.now() + 86_400_000;
  const mock = spyOn(sec, "secFetch").mockImplementation(async () => {
    writeFileSync(join(stateDir, "sec.gov.json"), JSON.stringify({ next: 0, until, status: 403 }));
    throw new PoliteRefusal("sec.gov", 403, "synthetic refusal", Date.now(), until);
  });
  restore = () => mock.mockRestore();
  const run = await withPoliteHttp(pacing(stateDir), () => runBtcFlowCollection([], { dataDir: dir, now: () => NOW, policy: { fetch: emptyVenues } }));
  expect(mock).toHaveBeenCalled(); expect(run.exitCode).toBe(1);
  expect(run.status.series.fundFilings).toHaveProperty("error");
  expect(JSON.stringify(run.status.series.fundFilings)).toContain("HTTP 403");
  expect(JSON.stringify(run.status.series.fundFilings)).toContain(`${new Date(until).toISOString().slice(0, 19).replace("T", " ")} UTC`);
  expect(run.lines.at(-1)).toContain("failed: fundFilings");
});

test("one fund failing preserves the other fund's completed records and retries the failed fund next run", async () => {
  const dir = root(), calls: string[] = [];
  const mock = spyOn(sec, "secFetch").mockImplementation(async (url: string) => {
    calls.push(url);
    if (url.includes(FBTC.cik)) throw new Error("Synthetic source unavailable");
    if (url.includes("/submissions/")) return Response.json(submissions(IBIT.cik, quarterFilings));
    if (url.includes("/companyfacts/")) return Response.json(accounting());
    throw new Error("Unexpected partial fixture request");
  });
  restore = () => mock.mockRestore();
  await expect(collectBtcFundFilings({ root: dir, now: NOW })).rejects.toThrow("unable to refresh FBTC");
  expect(readBtcFundFilings(dir)!.records).toHaveLength(4);
  calls.length = 0;
  await expect(collectBtcFundFilings({ root: dir, now: NOW })).rejects.toThrow("unable to refresh FBTC");
  expect(calls).toEqual([`https://data.sec.gov/submissions/CIK${IBIT.cik}.json`, `https://data.sec.gov/submissions/CIK${FBTC.cik}.json`]);
  expect(btcFundFilingLine(dir)).toContain("FBTC: no quarterly filing stored");
});

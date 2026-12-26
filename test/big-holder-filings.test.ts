import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { join } from "node:path";
import { BITCOIN_COMPANIES, parseBitcoinHolding, readHolderFilings, refreshHolderFilings } from "../src/data/big-holder-filings";

const now = Date.parse("2026-12-03T12:00:00Z"), signal = () => new AbortController().signal;
const ref = { form: "10-Q", period: "2026-09-30", filed: "2026-10-22", accession: "0000000001-26-000001", doc: "quarter.htm" }, url = "https://www.sec.gov/fixture";
const context = (id: string, date: string) => `<xbrli:context id="${id}"><xbrli:period><xbrli:instant>${date}</xbrli:instant></xbrli:period></xbrli:context>`;
const fact = (name: string, value: string, c = "current", scale = 0, unit = "bitcoin") => `<ix:nonFraction name="us-gaap:${name}" contextRef="${c}" unitRef="${unit}" scale="${scale}">${value}</ix:nonFraction>`;
const html = context("current", ref.period) + context("prior", "2025-12-31") + fact("CryptoAssetNumberOfUnits", fact("CryptoAssetNumberOfUnits", "123", "prior")) + " units of Bitcoin" + fact("CryptoAssetFairValue", "456", "current", 6, "usd") + fact("CryptoAssetCost", "321", "current", 6, "usd");

test("periods, nested shared numbers, scale and bitcoin units are read independently", async () => {
  expect(await parseBitcoinHolding(html, "Fixture", ref, url)).toMatchObject({ btc: 123, fairValue: 456000000, cost: 321000000, missing: [] });
  const priorOnly = context("prior", "2025-12-31") + fact("CryptoAssetNumberOfUnits", "999", "prior");
  expect((await parseBitcoinHolding(priorOnly, "Fixture", ref, url)).btc).toBeNull();
  const conflicting = html + fact("CryptoAssetNumberOfUnits", "124");
  expect((await parseBitcoinHolding(conflicting, "Fixture", ref, url)).btc).toBeNull();
  const generic = context("current", ref.period) + fact("CryptoAssetNumberOfUnits", "22", "current", 0, "unit");
  expect((await parseBitcoinHolding(generic, "Fixture", ref, url)).btc).toBeNull();
  expect((await parseBitcoinHolding(`${html}<ix:nonFraction name="us-gaap:OtherFact" contextRef="current" xsi:nil="true"/>`, "Fixture", ref, url)).btc).toBe(123);
});

test("SEC bootstrap saves periodic holdings quietly; later 8-K exhibits queue one lead-only mention", async () => {
  const scratch = join(tmpdir(), "desk-big-holders/tests"); mkdirSync(scratch, { recursive: true }); const root = mkdtempSync(join(scratch, "filings-"));
  let next = false; const calls: string[] = [];
  const request = async (input: string) => { calls.push(input);
    const company = BITCOIN_COMPANIES.find(c => input.endsWith(`CIK${c.cik}.json`));
    if (company) return new Response(JSON.stringify({ cik: Number(company.cik), filings: { recent: {
      form: next ? ["8-K", "10-Q"] : ["10-Q"], filingDate: next ? ["2026-12-03", ref.filed] : [ref.filed],
      accessionNumber: next ? [`${company.cik}-26-000002`, `${company.cik}-26-000001`] : [`${company.cik}-26-000001`], primaryDocument: next ? ["current.htm", ref.doc] : [ref.doc], reportDate: next ? ["2026-12-03", ref.period] : [ref.period],
    } } }));
    return new Response(input.endsWith(".txt") ? "<DOCUMENT><TEXT>Exhibit: digital assets</TEXT></DOCUMENT>" : html);
  };
  const first = await refreshHolderFilings({ root, now, signal: signal(), request }); expect(first.errors).toEqual([]); expect(first.holdings).toHaveLength(3); expect(first.pending).toEqual([]);
  expect(statSync(join(root, "big-holder-filings.json")).mode & 0o777).toBe(0o600);
  next = true;
  const second = await refreshHolderFilings({ root, now: now + 360000, signal: signal(), request }); expect(second.pending).toHaveLength(3); expect(calls.filter(c => c.endsWith(".txt"))).toHaveLength(3);
  const count = calls.length; await refreshHolderFilings({ root, now: now + 360001, signal: signal(), request }); expect(calls).toHaveLength(count);
  const failed = await refreshHolderFilings({ root, now: now + 720000, signal: signal(), request: async () => new Response("refused", { status: 403 }) });
  expect(failed.errors).toHaveLength(3); expect(readHolderFilings(root).holdings).toEqual(first.holdings);
});

test("large recent indexes cannot starve the three current holdings behind historical backfill", async () => {
  const scratch = join(tmpdir(), "desk-big-holders/tests"); mkdirSync(scratch, { recursive: true }); const root = mkdtempSync(join(scratch, "backfill-")), documents: string[] = [];
  const request = async (input: string) => {
    const company = BITCOIN_COMPANIES.find(c => input.endsWith(`CIK${c.cik}.json`));
    if (company) return new Response(JSON.stringify({ cik: Number(company.cik), filings: { recent: {
      form: Array(9).fill("10-Q"), filingDate: Array.from({ length: 9 }, (_, i) => i === 8 ? ref.filed : `2025-${String(i + 1).padStart(2, "0")}-01`),
      accessionNumber: Array.from({ length: 9 }, (_, i) => `${company.cik}-26-${String(i + 1).padStart(6, "0")}`), primaryDocument: Array.from({ length: 9 }, (_, i) => `q${i + 1}.htm`), reportDate: Array(9).fill(ref.period),
    } } }));
    documents.push(input); return new Response(html);
  };
  const state = await refreshHolderFilings({ root, now, signal: signal(), request });
  expect(state.errors).toEqual([]); expect(documents).toHaveLength(15); expect(documents.slice(0, 3).every(s => s.endsWith("q9.htm"))).toBe(true);
  for (const co of BITCOIN_COMPANIES) expect(state.holdings.some(h => h.holder === co.holder && h.filed === ref.filed)).toBe(true);
});

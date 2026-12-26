import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyFiling, companyEvent, filingBody, headlineKind, isCandidate, mergeCompanyEvents, statedDate } from "../src/calc/company-events";
import { dueNotices, eventLine, flowCalendar, type FlowEvent, type Role } from "../src/calc/forced-flow";
import { COMPANY_EVENTS, companyEventsFor, readCompanyEvents, scanCompanyEvents, type CompanyEventsReader } from "../src/data/company-events";
import { forcedFlowEvents } from "../src/data/forced-flow";
import type { FilingRef } from "../src/data/sec";

const page = (body: string) => `<html><body><p>FORM 8-K CURRENT REPORT</p><p>Written communications pursuant to Rule 425</p>${body}
  <p>Forward-Looking Statements</p><p>Risks include our outstanding convertible senior notes due 2030 and any offering of shares.</p><p>SIGNATURES</p></body></html>`;
const eightK = (filed: string, items = ["8.01"]) => ({ form: "8-K", filed, items });

test("candidates: 8-K only with deal items; the listed forms and resale prospectuses count", () => {
  expect(isCandidate({ form: "8-K", items: ["2.02", "9.01"] })).toBe(false);
  expect(isCandidate({ form: "8-K", items: ["7.01", "8.01"] })).toBe(true);
  for (const form of ["S-3ASR", "S-4/A", "424B5", "424B7", "425", "DEFM14A", "10-12B"]) expect(isCandidate({ form })).toBe(true);
  expect(isCandidate({ form: "10-Q" })).toBe(false);
});

test("a pending stock merger with a stated close date is caught even when the 8-K only says 'the Transaction'", () => {
  const body = filingBody(page(`<p>Item 8.01 Other Events.</p><p>Fictex Corporation entered into a merger agreement pursuant to which the Company will acquire Nimbra Systems Inc. (the "Transaction").
    All required regulatory approvals have now been received, and the Transaction is expected to close on or about December&nbsp;17, 2026.</p>`), "8-K");
  expect(body).not.toContain("convertible");
  expect(classifyFiling(eightK("2026-12-15"), body, false)).toEqual([]); // no stock words and no merger registration: maybe a cash deal
  const [c] = classifyFiling(eightK("2026-12-15"), body, true);
  expect(c).toEqual({ kind: "merger_shares", date: "2026-12-17", counterparty: "Nimbra Systems" });
  const e = companyEvent("FICX", "Fictex", c!, { filed: "2026-12-15", url: "https://example.test/8k.htm", status: "filing" });
  expect(e).toMatchObject({ id: "merger_shares:FICX", date: "2026-12-17", dateStated: true, direction: "likely selling pressure" });
  expect(eventLine(e, "2026-12-15")).toContain("Merger closing with new shares paid to Nimbra Systems's holders, expected Dec 17 (2 trading days out; date stated in the filing)");
});

test("the target's own merger filing is not share supply", () => {
  const body = filingBody(page(`<p>Item 1.01</p><p>Merger Sub will merge with and into the Company, with the Company continuing as the surviving corporation, and each share converts at the exchange ratio.</p>`), "8-K");
  expect(classifyFiling(eightK("2026-11-02", ["1.01"]), body, false)).toEqual([]);
});

test("offerings: at-the-market cover, convertible pricing, a closed bridge and a bridge to be repaid with shares", () => {
  const atm = filingBody(`<p>PROSPECTUS SUPPLEMENT</p><p>Up to $750 million of Common Stock. We have entered into an equity distribution agreement with the agents for sales of our common stock in an at-the-market offering. Our convertible notes due 2029 were issued last year.</p>`, "424B5");
  expect(classifyFiling({ form: "424B5", filed: "2026-11-03" }, atm)).toEqual([{ kind: "share_sale", amount: "$750 million" }]); // one offering per cover
  const conv = filingBody(page(`<p>Item 8.01</p><p>On November 4, 2026, Fictex announced the pricing of $400 million aggregate principal amount of 1.25% convertible senior notes due 2031. The offering is expected to settle on November 7, 2026.</p>`), "8-K");
  expect(classifyFiling(eightK("2026-11-04"), conv)).toEqual([{ kind: "convertible", date: "2026-11-07", amount: "$400 million" }]);
  const ended = filingBody(page(`<p>Item 8.01</p><p>The Bridge Debt Commitment was formally terminated in full on September 15, 2026, after proceeds from sales of shares under the equity distribution agreement.</p>`), "8-K");
  expect(classifyFiling(eightK("2026-09-15"), ended).map(c => c.kind)).toEqual(["share_sale"]);
  const bridge = filingBody(page(`<p>Item 2.03</p><p>The Company entered into a $2.0 billion senior secured bridge term loan facility. The Company intends to repay the bridge with proceeds from one or more equity offerings.</p>`), "8-K");
  expect(classifyFiling(eightK("2026-10-01", ["2.03"]), bridge)).toEqual([{ kind: "share_refinance", amount: "$2.0 billion" }]);
});

test("form-settled kinds, shelves and a lone item 3.02", () => {
  expect(classifyFiling({ form: "10-12B", filed: "2026-10-01" }, "")).toEqual([{ kind: "spin_off" }]);
  expect(classifyFiling({ form: "424B7", filed: "2026-10-01" }, "")).toEqual([{ kind: "holder_sale" }]);
  expect(classifyFiling({ form: "S-3ASR", filed: "2026-10-01" }, "Prospectus. Fictex may offer common stock, preferred stock and debt securities from time to time.")).toEqual([{ kind: "share_sale", shelf: true }]);
  expect(classifyFiling({ form: "S-3", filed: "2026-10-01" }, "Prospectus. 12,500,000 Shares of Common Stock offered by the selling stockholders named herein.")).toEqual([{ kind: "holder_sale", amount: "12,500,000 shares" }]);
  expect(classifyFiling(eightK("2026-10-01", ["3.02"]), "Item 3.02 Unregistered Sales of Equity Securities. Shares were issued to a supplier.")).toEqual([{ kind: "share_sale" }]);
});

test("a stated date before the filing or more than 400 days on is ignored", () => {
  expect(statedDate("The merger is expected to close on or about January 5, 2026.", "2026-12-15")).toBeUndefined();
  expect(statedDate("The merger is expected to close on or about January 5, 2029.", "2026-12-15")).toBeUndefined();
  expect(statedDate("Closing is expected to occur on January 5, 2027.", "2026-12-15")).toBe("2027-01-05");
});

test("release headlines: plain words only, and debt-only offerings are not share supply", () => {
  expect(headlineKind("Fictex Announces Pricing of $500 Million Convertible Senior Notes Offering")).toBe("convertible");
  expect(headlineKind("Fictex Announces Proposed Public Offering of Common Stock")).toBe("share_sale");
  expect(headlineKind("Fictex to Combine with Nimbra in All-Stock Transaction")).toBe("merger_shares");
  expect(headlineKind("Fictex Completes Spin-Off of Orvane")).toBe("spin_off");
  expect(headlineKind("Fictex Prices $1 Billion Senior Notes Offering")).toBeUndefined();
  expect(headlineKind("Fictex Reports Third Quarter Results")).toBeUndefined();
});

const ev = (over: Partial<FlowEvent>): FlowEvent => ({ id: "merger_shares:FICX", kind: "merger_shares", symbol: "FICX", company: "Fictex", date: "2026-12-17", dateStated: true,
  filed: "2026-12-15", status: "filing", label: "Merger", who: "Holders sell.", direction: "likely selling pressure", source: "https://example.test/a", ...over });

test("merging keeps a stated date over a later closing filing without one, and a newer stated date wins", () => {
  const stated = ev({}), closing = ev({ date: "2026-12-17", dateStated: false, filed: "2026-12-17", source: "https://example.test/b" });
  expect(mergeCompanyEvents([closing, stated])).toEqual([stated]);
  const moved = ev({ date: "2027-01-08", filed: "2026-12-16", source: "https://example.test/c" });
  expect(mergeCompanyEvents([stated, moved])).toEqual([moved]);
  const next = ev({ date: "2027-03-01", dateStated: false, filed: "2027-03-01" });
  expect(mergeCompanyEvents([stated, next])).toEqual([next]); // the old date has passed: a new filing is news
});

test("an event dated only by its filing shows for two weeks and raises a notice for three trading days", () => {
  const roles = new Map<string, Role[]>([["FICX", ["holding"]]]);
  const undated = ev({ id: "share_sale:FICX", kind: "share_sale", date: "2026-12-07", dateStated: false, filed: "2026-12-07" });
  expect(flowCalendar([undated], "2026-12-10", 30, roles).events.map(e => e.line)).toEqual([expect.stringContaining("filed Dec 7 (3 trading days ago; no date stated, this is the filing day)")]);
  expect(flowCalendar([undated], "2026-12-22", 30, roles).events).toEqual([]);
  expect(dueNotices([undated], "2026-12-10", roles, {}).length).toBe(1);
  expect(dueNotices([undated], "2026-12-11", roles, {}).length).toBe(0);
  expect(dueNotices([ev({})], "2026-12-15", roles, {}).length).toBe(1);
});

test("the scan reads only what it needs, saves privately, carries pending dates and feeds the calendar", async () => {
  const root = mkdtempSync(join(tmpdir(), "company-events-"));
  try {
    const filings: FilingRef[] = [
      { form: "S-4", filed: "2026-08-13", accession: "0000000001-26-000001", doc: "s4.htm" },
      { form: "8-K", filed: "2026-11-09", accession: "0000000001-26-000002", doc: "results.htm", items: ["2.02", "9.01"] },
      { form: "8-K", filed: "2026-12-15", accession: "0000000001-26-000003", doc: "close.htm", items: ["7.01", "8.01"] },
      { form: "8-K", filed: "2026-12-16", accession: "0000000001-26-000004", doc: "later.htm", items: ["8.01"] },
    ];
    const read: string[] = [];
    const reader: CompanyEventsReader = {
      company: async s => s === "FICX" ? { cik: "0000000001", name: "FICTEX CORP" } : undefined,
      filings: async (_cik, since, forms) => filings.filter(f => f.filed >= since && forms.includes(f.form)),
      document: async url => { read.push(url); return page(`<p>Item 8.01</p><p>The Company will acquire Nimbra Systems Inc. (the "Transaction"), which is expected to close on or about December 17, 2026.</p>`); },
      headlines: async () => [{ title: "Fictex Announces Proposed Public Offering of Common Stock", date: "2026-12-14", url: "https://example.test/release" }],
    };
    const found = await companyEventsFor("FICX", "2026-12-15", reader);
    expect(read).toEqual(["https://www.sec.gov/Archives/edgar/data/1/000000000126000003/close.htm"]); // not the results 8-K, not the later one
    expect(found.map(e => [e.id, e.date, e.dateStated, e.status, e.company])).toEqual([
      ["merger_shares:FICX", "2026-12-17", true, "filing", "Fictex Corp"],
      ["share_sale:FICX", "2026-12-14", false, "issuer feed", "Fictex Corp"],
    ]);
    // Funds are skipped and names without SEC filings drop out quietly.
    const s = await scanCompanyEvents(new AbortController().signal, "2026-12-15", root, reader, ["FICX", "QQQM", "4999.T"]);
    expect(s).toEqual({ scanned: 2, events: 2, errors: [] });
    expect(statSync(join(root, COMPANY_EVENTS)).mode & 0o777).toBe(0o600);
    // A later run whose window no longer holds the deal filings keeps the pending stated date.
    const empty: CompanyEventsReader = { ...reader, filings: async () => [], headlines: async () => [] };
    await scanCompanyEvents(new AbortController().signal, "2026-12-16", root, empty, ["FICX"]);
    expect(readCompanyEvents(root).events.map(e => e.id)).toEqual(["share_sale:FICX", "merger_shares:FICX"]);
    expect(forcedFlowEvents("2026-12-16", "2027-01-15", root).events.filter(e => e.symbol === "FICX").map(e => e.kind).sort()).toEqual(["merger_shares", "share_sale"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

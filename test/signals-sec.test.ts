import { describe, expect, test } from "bun:test";
import { parseForm4, purchaseCluster, type ParsedFiling } from "../src/data/sec";

const owner = (cik: string, name = `Person ${cik}`) => `<reportingOwner><reportingOwnerId><rptOwnerCik>${cik}</rptOwnerCik><rptOwnerName>${name}</rptOwnerName></reportingOwnerId><reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CFO</officerTitle></reportingOwnerRelationship></reportingOwner>`;
const tx = (code = "P", date = "2026-09-20", acquired = "A", derivative = false) => `<${derivative ? "derivativeTransaction" : "nonDerivativeTransaction"}><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>${date}</value></transactionDate><transactionCode>${code}</transactionCode><transactionShares><value>100</value></transactionShares><transactionPricePerShare><value>12.5</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>${acquired}</value></transactionAcquiredDisposedCode><sharesOwnedFollowingTransaction><value>1000</value></sharesOwnedFollowingTransaction><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></${derivative ? "derivativeTransaction" : "nonDerivativeTransaction"}>`;
const filing = (ids: string[], trades = tx(), form = "4", accession = "synthetic-1"): ParsedFiling => ({ ref: { form, filed: "2026-09-22", accession, doc: "synthetic.xml" }, data: parseForm4(`<ownershipDocument>${ids.map((id) => owner(id)).join("")}<aff10b5One>1</aff10b5One>${trades}</ownershipDocument>`) });
const cluster = (fs: ParsedFiling[]) => purchaseCluster(fs, "2026-09-01", "2026-09-30");

describe("purchase discovery evidence", () => {
  test("all joint owners, roles, CIK identity and reported holdings survive parsing", () => {
    const f = filing(["000101", "202"]);
    expect(f.data.owners).toEqual([{ cik: "101", name: "Person 000101", role: "CFO" }, { cik: "202", name: "Person 202", role: "CFO" }]);
    expect(f.data.transactions).toEqual([{ date: "2026-09-20", code: "P", shares: 100, price: 12.5, acquired: true, security: "Common Stock", holdingsAfter: 1000, ownership: "D" }]);
  });
  test("XML names and roles are decoded as reported text", () => {
    const f = parseForm4(`<ownershipDocument>${owner("101", "Person &amp; Co").replace("CFO", "CFO &amp; Secretary")}</ownershipDocument>`);
    expect(f.owners).toEqual([{ cik: "101", name: "Person & Co", role: "CFO & Secretary" }]);
  });
  test("an amendment with unidentified owners cannot leave uncorrected purchases as a cluster", () => {
    const amend = filing(["303"], tx("S"), "4/A");
    amend.data.owners = [];
    const c = cluster([filing(["101"]), filing(["202"]), amend]);
    expect(c.amendmentMissingIdentity).toBe(true);
    expect(c.independentPurchaseGroups).toBe(0);
    expect(c.excludedAmendedPurchases).toBe(2);
  });
  test("invalid SEC identities are missing rather than a shared NaN buyer", () => {
    const c = cluster([filing(["not-a-cik"])]);
    expect(c.independentPurchaseGroups).toBe(0);
    expect(c.purchasesMissingIdentity).toBe(1);
  });
  test("two separate purchasers create two groups and preserve plan marks and dates", () => {
    const c = cluster([filing(["101"]), filing(["202"], tx("P", "2026-09-21"), "4", "synthetic-2")]);
    expect(c.independentPurchaseGroups).toBe(2);
    expect(c.distinctReportingOwners).toBe(2);
    expect(c.purchases.map((p) => [p.transaction.date, p.filed, p.transaction.shares, p.filingMarked10b5_1])).toEqual([["2026-09-20", "2026-09-22", 100, true], ["2026-09-21", "2026-09-22", 100, true]]);
  });
  test("repeat owner and duplicate filings do not multiply independent buyers or purchase sizes", () => {
    const c = cluster([filing(["101"]), filing(["101"], tx(), "4", "synthetic-duplicate"), filing(["101"], tx("P", "2026-09-21"))]);
    expect(c.independentPurchaseGroups).toBe(1);
    expect(c.purchases.length).toBe(2);
    expect(c.purchases.reduce((n, p) => n + p.transaction.shares, 0)).toBe(200);
  });
  test("joint and overlapping signatories count as one economic reporting group", () => {
    const c = cluster([filing(["101", "202"]), filing(["202", "303"]), filing(["303"])]);
    expect(c.independentPurchaseGroups).toBe(1);
    expect(c.distinctReportingOwners).toBe(3);
  });
  test("amendments cannot restate or preserve a corrected-away purchase as a cluster", () => {
    const c = cluster([filing(["101"]), filing(["202"]), filing(["202"], tx("S", "2026-09-20", "D"), "4/A")]);
    expect(c.independentPurchaseGroups).toBe(1);
    expect(c.amendments).toBe(1);
    expect(c.excludedAmendedPurchases).toBe(1);
    expect(c.purchases.map((p) => p.owners[0]?.cik)).toEqual(["101"]);
  });
  test("grants, exercises, withholding, derivatives, dispositions and old trades are absent", () => {
    const c = cluster([filing(["101"], tx("A") + tx("M") + tx("X") + tx("F") + tx("P", "2026-09-20", "D") + tx("P", "2026-09-20", "A", true) + tx("P", "2026-08-31") + tx("P", "2026-10-01"))]);
    expect(c.independentPurchaseGroups).toBe(0);
    expect(c.purchases).toEqual([]);
  });
  test("missing owner identities never become independent buyers", () => {
    const f = filing(["101"]);
    f.data.owners = [{ name: "Unidentified Person", role: "Director" }];
    const c = cluster([f]);
    expect(c.independentPurchaseGroups).toBe(0);
    expect(c.purchasesMissingIdentity).toBe(1);
  });
});

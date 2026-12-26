import { describe, expect, test } from "bun:test";
import { changeView, levelView, monthlyView, yoyView, type Obs } from "../src/data/fred";
import { parseForm4 } from "../src/data/sec";
import { summarizeInsiders } from "../src/tools";

describe("SEC Form 4", () => {
  test("reads owner, role, the 10b5-1 flag and each transaction", () => {
    const xml = `<ownershipDocument><periodOfReport>2026-08-11</periodOfReport>
      <reportingOwner><reportingOwnerId><rptOwnerName>Doe Jane</rptOwnerName></reportingOwnerId>
      <reportingOwnerRelationship><isDirector>0</isDirector><isOfficer>1</isOfficer><isTenPercentOwner>0</isTenPercentOwner><officerTitle>Chief Technology Officer</officerTitle></reportingOwnerRelationship></reportingOwner>
      <aff10b5One>1</aff10b5One>
      <nonDerivativeTable><nonDerivativeTransaction><transactionDate><value>2026-08-11</value></transactionDate>
        <transactionCoding><transactionFormType>4</transactionFormType><transactionCode>S</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>12400</value></transactionShares><transactionPricePerShare><value>31.20</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
      </nonDerivativeTransaction><nonDerivativeTransaction><transactionDate><value>2026-08-06</value></transactionDate>
        <transactionCoding><transactionCode>F</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>500</value></transactionShares><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
      </nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;
    const f = parseForm4(xml);
    expect(f).toMatchObject({ owner: "Doe Jane", role: "Chief Technology Officer", planned10b5_1: true });
    expect(f.transactions).toEqual([
      { date: "2026-08-11", code: "S", shares: 12400, price: 31.2, acquired: false },
      { date: "2026-08-06", code: "F", shares: 500, acquired: false },
    ]);
  });
});

describe("insider totals", () => {
  test("dollars only from priced trades; sales split by the filing's 10b5-1 box", () => {
    const row = (code: string, shares: number, price: number | undefined, planMarked: boolean) => ({ filed: "2026-08-13", date: "2026-08-11", owner: "Doe Jane", role: "CFO", code, shares, ...(price ? { price } : {}), planMarked });
    const s = summarizeInsiders([row("S", 100, 10, true), row("S", 50, undefined, false), row("P", 10, 20, false), row("F", 5, 9, false)]);
    expect(s.salesInFilingsMarked10b5_1).toMatchObject({ count: 1, shares: 100, valueUsd: 1000 });
    expect(s.salesNotMarked10b5_1).toMatchObject({ count: 1, shares: 50, valueUsd: 0, sharesWithoutPrice: 50 });
    expect(s.openMarketBuys.valueUsd).toBe(200);
    expect(s.otherTransactions).toEqual({ "shares withheld for tax": 1 });
  });
});

describe("FRED views", () => {
  const daily: Obs[] = Array.from({ length: 120 }, (_, i) => ({ date: new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10), value: 4 + i / 100 }));
  test("level with 1w/1m/3m changes", () => {
    const v = levelView(daily)!;
    expect(v.value).toBe(5.19);
    expect(v.chg1w).toBe(0.07);
    expect(v.chg1m).toBe(0.3);
  });
  test("year-over-year from a monthly index, and monthly change", () => {
    const monthly: Obs[] = Array.from({ length: 14 }, (_, i) => ({ date: new Date(Date.UTC(2025, 6 + i, 1)).toISOString().slice(0, 10), value: 100 * 1.003 ** i }));
    expect(yoyView(monthly)!.yoyPct).toBeCloseTo((1.003 ** 12 - 1) * 100, 1);
    const gap = monthly.filter((o) => o.date !== "2025-08-01"); // the latest reading's year-ago month is missing
    expect(yoyView(gap)!.yoyPct).toBeUndefined();
    expect(monthlyView([{ date: "2026-07-01", value: 4.2 }, { date: "2026-08-01", value: 4.1 }])).toEqual({ date: "2026-08-01", value: 4.1, previous: 4.2 });
    expect(changeView([{ date: "2026-06-01", value: 100 }, { date: "2026-07-01", value: 250 }, { date: "2026-08-01", value: 412 }])).toEqual({ date: "2026-08-01", change: 162, previousChange: 150 });
  });
});

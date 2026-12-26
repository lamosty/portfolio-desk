import { expect, test } from "bun:test";
import { businessTestList } from "../src/business-tests";

const book = (...positions: [string, number | null][]) => ({ asOf: "2027-03-01T20:00:00Z", positions: positions.map(([symbol, weightPct]) => ({ symbol, weightPct })) });
const isFund = (symbol: string) => symbol.startsWith("FUND");
const lines = (text: string) => text.split("\n").filter(l => l.startsWith("- "));

test("every single company at 3% or more is listed, largest first, with its test, its date and how sure the date is", () => {
  const text = businessTestList(book(["FICB", 3], ["FICA", 12.24], ["FUNDX", 20], ["FICC", 2.99]), [
    { symbol: "FICA", stance: "hold", test: "Orders grow 20%.", testDate: "2027-04-20", testDateStatus: "confirmed" },
    { symbol: "FICB", stance: "hold", test: "Margins stay above 30%.", testDate: "2027-05-04" },
    { symbol: "FICC", stance: "hold" },
  ], "2027-03-02", isFund);
  expect(lines(text)).toEqual([
    "- FICA, 12.2%: due 2027-04-20 (confirmed). Test: Orders grow 20%.",
    "- FICB, 3.0%: due 2027-05-04 (estimated). Test: Margins stay above 30%.",
  ]);
  expect(text).toContain("Weights from the saved account reading of 2027-03-01;");
  expect(text).not.toContain("FUNDX");
});

test("a missing test, a missing date and a date more than a day old are named, so none can go unnoticed", () => {
  const holdings = [
    { symbol: "FICB", stance: "hold" as const, test: "Margins stay above 30%." },
    { symbol: "FICC", stance: "hold" as const, testDate: "2027-05-04" },
    { symbol: "FICD", stance: "hold" as const, test: "Orders grow 20%.", testDate: "2027-03-01" },
  ];
  const positions = book(["FICA", 9], ["FICB", 8], ["FICC", 7], ["FICD", 6]);
  expect(lines(businessTestList(positions, holdings, "2027-03-03", isFund))).toEqual([
    "- FICA, 9.0%: NO BUSINESS TEST.",
    "- FICB, 8.0%: NO DATE. Test: Margins stay above 30%.",
    "- FICC, 7.0%: NO BUSINESS TEST. Only a date, 2027-05-04 (estimated).",
    "- FICD, 6.0%: DATE PASSED WITHOUT A VERDICT, 2027-03-01. Test: Orders grow 20%.",
  ]);
  // The verdict has the day after the report too.
  expect(lines(businessTestList(positions, holdings, "2027-03-02", isFund)).at(-1)).toBe("- FICD, 6.0%: due 2027-03-01 (estimated). Test: Orders grow 20%.");
});

test("no large company and an unreadable weight are both said", () => {
  expect(businessTestList(book(["FICA", 1], ["FUNDX", 30]), [], "2027-03-02", isFund)).toContain("No single company is at 3% of the portfolio or more.");
  const text = businessTestList(book(["FICA", null], ["FUNDX", null]), [], "2027-03-02", isFund);
  expect(text).toContain("No weight could be read for FICA: check each against account.md; one below 3% needs nothing.");
});

import { expect, test } from "bun:test";
import { globalLiquidityView, pbocAssetsTable, type Series } from "../src/data/fred";

function series(id: string, units: string, frequency: string, obs: [string, number][]): Series {
  return { id, title: id, units, frequency, obs: obs.map(([date, value]) => ({ date, value })) };
}
function present(row: ReturnType<typeof globalLiquidityView>["centralBanks"][number]) {
  if (!("value" in row)) throw new Error("Expected balance-sheet observation");
  return row;
}
function data() {
  return new Map([
    ["WALCL", series("WALCL", "Millions of U.S. Dollars", "Weekly, As of Wednesday", [["2026-06-17", 80000], ["2026-08-19", 100000], ["2026-09-16", 110000], ["2026-09-23", 120000]])],
    ["ECBASSETSW", series("ECBASSETSW", "Millions of Euros", "Weekly", [["2026-08-21", 100000], ["2026-09-18", 100000], ["2026-09-25", 90000]])],
    ["JPNASSETS", series("JPNASSETS", "100 Million Yen", "Monthly, End of Period", [["2026-05-01", 100000], ["2026-07-01", 120000], ["2026-08-01", 150000]])],
    ["RPQB75A", series("RPQB75A", "Millions of Pounds", "Quarterly", [["2026-03-31", 80000], ["2026-06-30", 100000]])],
    ["PBOC_ASSETS", series("PBOC_ASSETS", "100 Million Yuan", "Monthly, End of Period", [["2026-05-31", 1000], ["2026-07-31", 1500], ["2026-08-31", 2000]])],
    ["DEXUSEU", series("DEXUSEU", "U.S. Dollars to One Euro", "Daily", [["2026-09-24", 1.2]])],
    ["DEXJPUS", series("DEXJPUS", "Japanese Yen to One U.S. Dollar", "Daily", [["2026-09-25", 150]])],
    ["DEXUSUK", series("DEXUSUK", "U.S. Dollars to One U.K. Pound Sterling", "Daily", [["2026-09-23", 1.25]])],
    ["DEXCHUS", series("DEXCHUS", "Chinese Yuan Renminbi to One U.S. Dollar", "Daily", [["2026-09-25", 8]])],
  ]);
}

test("five banks use literal units and correct FX directions; mixed dates stay visible", () => {
  const r = globalLiquidityView(data());
  expect(r.centralBanks.map(present).map((b) => [b.id, b.billionsLocal, b.billionsUsd, b.date, b.fx && "date" in b.fx ? b.fx.date : null])).toEqual([
    ["WALCL", 120, 120, "2026-09-23", null],
    ["ECBASSETSW", 90, 108, "2026-09-25", "2026-09-24"],
    ["JPNASSETS", 15000, 100, "2026-08-31", "2026-09-25"],
    ["RPQB75A", 100, 125, "2026-06-30", "2026-09-23"],
    ["PBOC_ASSETS", 200, 25, "2026-08-31", "2026-09-25"],
  ]);
  expect(r.combined.billionsUsd).toBe(478);
  expect(r.combined.missing).toEqual([]);
  expect(present(r.centralBanks[2]!).observationDate).toBe("2026-08-01");
});

test("changes use actual dates and calendar months; monthly/quarterly data never invent weekly moves", () => {
  const banks = globalLiquidityView(data()).centralBanks.map(present);
  expect(banks[0]!.change1w).toEqual({ fromDate: "2026-09-16", toDate: "2026-09-23", pct: 9.09, billionsLocal: 10 });
  expect(banks[0]!.change1m).toEqual({ fromDate: "2026-08-19", toDate: "2026-09-23", pct: 20, billionsLocal: 20 });
  expect(banks[0]!.change3m).toEqual({ fromDate: "2026-06-17", toDate: "2026-09-23", pct: 50, billionsLocal: 40 });
  expect(banks[1]!.change1w).toEqual({ fromDate: "2026-09-18", toDate: "2026-09-25", pct: -10, billionsLocal: -10 });
  expect(banks[2]!.change1w).toBeNull();
  expect(banks[2]!.change1m).toEqual({ fromDate: "2026-07-31", toDate: "2026-08-31", pct: 25, billionsLocal: 3000 });
  expect(banks[2]!.change3m).toEqual({ fromDate: "2026-05-31", toDate: "2026-08-31", pct: 50, billionsLocal: 5000 });
  expect(banks[3]!.change1w).toBeNull();
  expect(banks[3]!.change1m).toBeNull();
  expect(banks[3]!.change3m).toEqual({ fromDate: "2026-03-31", toDate: "2026-06-30", pct: 25, billionsLocal: 20 });
  expect(banks[4]!.change3m).toEqual({ fromDate: "2026-05-31", toDate: "2026-08-31", pct: 100, billionsLocal: 100 });
});

test("missing bank, absent FX and wrong FX units cannot become a partial or parity total", () => {
  const d = data();
  d.delete("DEXJPUS");
  d.delete("PBOC_ASSETS");
  d.get("DEXUSEU")!.units = "Euros to One U.S. Dollar";
  const r = globalLiquidityView(d);
  expect(r.combined.billionsUsd).toBeNull();
  expect(r.combined.missing).toEqual(["ECBASSETSW", "JPNASSETS", "PBOC_ASSETS"]);
  expect(present(r.centralBanks[2]!).billionsLocal).toBe(15000);
  expect(r.centralBanks[2]!.billionsUsd).toBeNull();
  expect("unavailable" in r.centralBanks[4]! ? r.centralBanks[4]!.unavailable : null).toBe("Chinese central-bank balance-sheet collection is off because its page forbids automated access.");
});

test("wrong asset scale, nonfinite values and missing comparison months stay absent", () => {
  const d = data();
  d.get("ECBASSETSW")!.units = "Billions of Euros";
  d.get("WALCL")!.obs.at(-1)!.value = NaN;
  d.get("JPNASSETS")!.obs = [{ date: "2026-05-01", value: 100000 }, { date: "2026-08-01", value: 150000 }];
  const r = globalLiquidityView(d);
  expect(r.combined.missing).toEqual(["WALCL", "ECBASSETSW"]);
  expect(present(r.centralBanks[2]!).change1m).toBeNull();
  expect(present(r.centralBanks[2]!).change3m).toEqual({ fromDate: "2026-05-31", toDate: "2026-08-31", pct: 50, billionsLocal: 5000 });
});

function table(values: string[], units = "100 Million Yuan") {
  const row = (cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
  return `<p>Unit: ${units}</p><table>${row(["Item", ...Array.from({ length: 12 }, (_, i) => `2024.${String(i + 1).padStart(2, "0")}`)])}${row(["Total Assets", ...values])}${row(["Total Liabilities", ...values])}</table>`;
}

test("PBOC table retains monthly period ends, decimals and blank future months", () => {
  expect(pbocAssetsTable(table(["100.25", "110.75", ...Array(10).fill("&nbsp;")]))).toEqual([
    { date: "2024-01-31", value: 100.25 }, { date: "2024-02-29", value: 110.75 },
  ]);
});

test("PBOC wrong units or malformed numeric cells fail instead of guessing assets", () => {
  expect(() => pbocAssetsTable(table(["100", ...Array(11).fill("")], "Million Yuan"))).toThrow("PBOC total assets invalid table/units");
  expect(() => pbocAssetsTable(table(["not a value", ...Array(11).fill("")]))).toThrow("PBOC total assets invalid value");
});

test("combined assets round after summation rather than adding rounded bank values", () => {
  const d = data();
  d.get("WALCL")!.obs = [{ date: "2026-09-23", value: 1004 }];
  d.get("ECBASSETSW")!.obs = [{ date: "2026-09-25", value: 1004 }];
  d.get("DEXUSEU")!.obs = [{ date: "2026-09-25", value: 1 }];
  expect(globalLiquidityView(d).combined.billionsUsd).toBe(252.01);
});

test("old BoE assets remain separately dated and cannot enter the named four-bank total", () => {
  const d = data();
  d.get("RPQB75A")!.obs = [{ date: "2025-03-31", value: 100000 }];
  const r = globalLiquidityView(d);
  expect(r.combined.billionsUsd).toBe(353);
  expect(r.combined.included).toEqual(["WALCL", "ECBASSETSW", "JPNASSETS", "PBOC_ASSETS"]);
  expect(r.combined.coveredBanks).toEqual(["Federal Reserve", "Eurosystem (ECB and national central banks)", "Bank of Japan", "People's Bank of China"]);
  expect(r.combined.excluded).toEqual([{ id: "RPQB75A", bank: "Bank of England", date: "2025-03-31", reason: "Balance-sheet date more than 120 days older than the newest bank observation" }]);
  expect(r.combined.balanceSheetDates).toEqual([{ id: "WALCL", date: "2026-09-23" }, { id: "ECBASSETSW", date: "2026-09-25" }, { id: "JPNASSETS", date: "2026-08-31" }, { id: "PBOC_ASSETS", date: "2026-08-31" }]);
  expect([r.centralBanks[3]!.bank, r.centralBanks[3]!.date, r.centralBanks[3]!.billionsUsd]).toEqual(["Bank of England", "2025-03-31", 125]);
});

test("lag exclusion applies to any bank only beyond 120 days from the newest assets date", () => {
  const d = data();
  d.get("WALCL")!.obs = [{ date: "2026-05-28", value: 120000 }];
  expect(globalLiquidityView(d).combined.billionsUsd).toBe(478);
  expect(globalLiquidityView(d).combined.excluded).toEqual([]);
  d.get("WALCL")!.obs[0]!.date = "2026-05-27";
  const r = globalLiquidityView(d);
  expect(r.combined.billionsUsd).toBe(358);
  expect(r.combined.included).toEqual(["ECBASSETSW", "JPNASSETS", "RPQB75A", "PBOC_ASSETS"]);
  expect(r.combined.excluded).toEqual([{ id: "WALCL", bank: "Federal Reserve", date: "2026-05-27", reason: "Balance-sheet date more than 120 days older than the newest bank observation" }]);
});

import type { Companyfacts, XbrlFact } from "../../src/data/fundamentals";

// Invented round counts in SEC companyfacts/submissions shapes, never account data.
export const quarterFilings = [
  { form: "10-Q", accession: "0001980994-25-000001", filed: "2025-05-06", periodEnd: "2025-03-31", doc: "fundq1.htm" },
  { form: "10-Q", accession: "0001980994-25-000002", filed: "2025-08-06", periodEnd: "2025-06-30", doc: "fundq2.htm" },
  { form: "10-Q", accession: "0001980994-25-000003", filed: "2025-11-06", periodEnd: "2025-09-30", doc: "fundq3.htm" },
  { form: "10-K", accession: "0001980994-26-000004", filed: "2026-02-20", periodEnd: "2025-12-31", doc: "fundannual.htm" },
] as const;
export const fidelityFiling = { form: "10-Q", accession: "0001852317-25-000001", filed: "2025-11-06", periodEnd: "2025-09-30", doc: "fidelity.htm" } as const;
export function submissions(cik: string, filings: readonly { form: string; accession: string; filed: string; periodEnd: string; doc: string }[]) {
  return { cik: Number(cik), filings: { recent: {
    form: filings.map(f => f.form), accessionNumber: filings.map(f => f.accession), filingDate: filings.map(f => f.filed),
    reportDate: filings.map(f => f.periodEnd), primaryDocument: filings.map(f => f.doc),
  }, files: [] } };
}
export function fact(f: typeof fidelityFiling | typeof quarterFilings[number], val: number, start?: string, end: string = f.periodEnd): XbrlFact {
  return { val, end, ...(start ? { start } : {}), accn: f.accession, filed: f.filed, form: f.form, frame: "CY1900Q1I" };
}
export function accounting(cik = "0001980994"): Companyfacts {
  if (cik === "0001852317") return { cik: Number(cik), entityName: "Invented Fidelity fixture", facts: { dei: {
    EntityCommonStockSharesOutstanding: { units: { shares: [fact(fidelityFiling, 2100, undefined, "2025-10-31")] } },
  }, "us-gaap": {
    CommonStockSharesOutstanding: { units: { shares: [fact(fidelityFiling, 2000)] } },
    StockIssuedDuringPeriodSharesNewIssues: { units: { shares: [fact(fidelityFiling, 200, "2025-07-01")] } },
    StockRepurchasedAndRetiredDuringPeriodShares: { units: { shares: [fact(fidelityFiling, 50, "2025-07-01")] } },
    InvestmentOwnedBalanceShares: { units: { shares: [fact(fidelityFiling, 999, undefined, "2024-12-31")] } },
  } } };
  const rows = (values: number[], duration = false) => quarterFilings.map((f, i) => fact(f, values[i]!, duration ? "2025-01-01" : undefined));
  return { cik: Number(cik), entityName: "Invented iShares fixture", facts: { dei: {
    EntityCommonStockSharesOutstanding: { units: { shares: [fact(quarterFilings[2], 1100, undefined, "2025-10-31")] } },
  }, "us-gaap": {
    TemporaryEquitySharesOutstanding: { units: { shares: rows([800, 900, 1000, 1200]) } },
    CryptoAssetNumberOfUnits: { units: { pure: rows([400, 450, 500, 600]) } },
    StockIssuedDuringPeriodSharesNewIssues: { units: { shares: rows([100, 250, 400, 600], true) } },
    StockIssuedDuringPeriodSharesPeriodIncreaseDecrease: { units: { shares: rows([80, 180, 280, 400], true) } },
  } } };
}

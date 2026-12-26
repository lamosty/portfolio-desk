import type { Companyfacts, XbrlFact } from "../../src/data/fundamentals";
import type { FilingEvidence } from "../../src/data/sec-evidence";
import { parseInstance } from "../../src/data/sec-evidence-worker";
export const CIK = "0900000001", ACCESSION = "0900000001-26-000001";
export const source = `https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/synthetic_htm.xml`;
export function instance(extra = "", ticker = "SYNTH") {
  return `<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:dei="http://xbrl.sec.gov/dei/2026" xmlns:us-gaap="http://fasb.org/us-gaap/2026" xmlns:iso4217="http://www.xbrl.org/2003/iso4217" xmlns:xbrldi="http://xbrl.org/2006/xbrldi">
<xbrli:context id="cover"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">${CIK}</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2026-04-01</xbrli:startDate><xbrli:endDate>2026-06-30</xbrli:endDate></xbrli:period></xbrli:context>
<xbrli:context id="count"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">${CIK}</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:instant>2026-07-31</xbrli:instant></xbrli:period></xbrli:context>
<xbrli:context id="prior"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">${CIK}</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2025-04-01</xbrli:startDate><xbrli:endDate>2025-06-30</xbrli:endDate></xbrli:period></xbrli:context>
<xbrli:unit id="shares"><xbrli:measure>xbrli:shares</xbrli:measure></xbrli:unit>
<xbrli:unit id="normalEPS"><xbrli:divide><xbrli:unitNumerator><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unitNumerator><xbrli:unitDenominator><xbrli:measure>xbrli:shares</xbrli:measure></xbrli:unitDenominator></xbrli:divide></xbrli:unit><us-gaap:EarningsPerShareBasic contextRef="cover" unitRef="normalEPS">2</us-gaap:EarningsPerShareBasic>
<dei:DocumentType contextRef="cover">10-Q</dei:DocumentType><dei:DocumentPeriodEndDate contextRef="cover">2026-06-30</dei:DocumentPeriodEndDate><dei:EntityCentralIndexKey contextRef="cover">${CIK}</dei:EntityCentralIndexKey><dei:TradingSymbol contextRef="cover">${ticker}</dei:TradingSymbol><dei:Security12bTitle contextRef="cover">Common stock</dei:Security12bTitle><dei:SecurityExchangeName contextRef="cover">NASDAQ</dei:SecurityExchangeName><dei:EntityCommonStockSharesOutstanding contextRef="count" unitRef="shares" decimals="0">1000000000</dei:EntityCommonStockSharesOutstanding>
<us-gaap:WeightedAverageNumberOfSharesOutstandingBasic contextRef="cover" unitRef="shares" decimals="0">900000000</us-gaap:WeightedAverageNumberOfSharesOutstandingBasic><us-gaap:WeightedAverageNumberOfSharesOutstandingBasic contextRef="prior" unitRef="shares" decimals="0">1000000000</us-gaap:WeightedAverageNumberOfSharesOutstandingBasic>${extra}</xbrli:xbrl>`;
}
export function primary(xml = instance(), filed = "2026-08-01"): FilingEvidence { return { version: 1, symbol: "SYNTH", cik: CIK, accession: ACCESSION, form: "10-Q", filed, source, fetchedAt: "2026-10-13T22:00:00Z", hash: "a".repeat(64), document: parseInstance(xml) }; }
export function accounting(): Companyfacts {
  const dates = [["2024-07-01", "2024-09-30"], ["2024-10-01", "2024-12-31"], ["2025-01-01", "2025-03-31"], ["2025-04-01", "2025-06-30"], ["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"]];
  const f = (start: string, end: string, val: number, accn = ACCESSION, form = "10-Q"): XbrlFact => ({ start, end, val, accn, form, filed: "2026-08-01" });
  const flow = (n: number) => dates.map(([s, e]) => f(s!, e!, n));
  return { cik: 900000001, entityName: "Invented Synthetic Issuer", facts: { "us-gaap": {
    Revenues: { units: { USD: flow(100e9) } }, NetIncomeLoss: { units: { USD: flow(10e9) } }, OperatingIncomeLoss: { units: { USD: flow(20e9) } },
    NetCashProvidedByUsedInOperatingActivities: { units: { USD: [...flow(40e9), f("2025-01-01", "2025-12-31", 160e9, "0900000001-26-000002", "10-K"), f("2026-01-01", "2026-06-30", 80e9), f("2025-01-01", "2025-06-30", 80e9)] } },
    PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [...flow(8e9), f("2025-01-01", "2025-12-31", 32e9, "0900000001-26-000002", "10-K"), f("2026-01-01", "2026-06-30", 16e9), f("2025-01-01", "2025-06-30", 16e9)] } },
    // Deliberately different generic cap input: never authoritative in quality_screen.
    CommonStockSharesOutstanding: { units: { shares: [{ end: "2026-06-30", val: 10, accn: ACCESSION, filed: "2026-08-01", form: "10-Q" }] } },
  } } };
}

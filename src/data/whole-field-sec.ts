import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { cachedDataOnly } from "./access";
import { secFetch } from "./sec";
import type { Companyfacts } from "./fundamentals";
import { collectPrimaryShares, type PrimaryShareEvidence } from "./whole-field-primary";
import { FINANCIAL_CONCEPTS, IFRS_MAP, financialReportingFacts, type FinancialReportingFact } from "../calc/whole-field-reporting";
import { shareUnitEvidence } from "./whole-field-unit-evidence";

// This cache is deliberately separate from the raw SEC evidence archive. Keep only
// the concepts needed by the ranking and their dated, entity-wide filing evidence.
export const WHOLE_FIELD_CONCEPTS = [
  "RevenuesNetOfInterestExpense", "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax",
  "OperatingIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic", "NetIncomeLoss", "NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
  "PaymentsToAcquireProductiveAssets", "PaymentsToAcquirePropertyPlantAndEquipment", "CommonStockSharesOutstanding", "WeightedAverageNumberOfSharesOutstandingBasic", "CashAndCashEquivalentsAtCarryingValue",
  "DebtLongtermAndShorttermCombinedAmount", "DebtCurrent", "LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtCurrent", "ShortTermBorrowings", "CommercialPaper",
] as const;
export type WholeFieldIssuer = { version: 3; reportingVersion?: 2; cik: string; company: string; fetchedAt: string; sic: string | null; tickers: string[]; facts: Companyfacts; sources: string[]; financialReporting: FinancialReportingFact[]; primary: PrimaryShareEvidence | null; primaryReason?: string };
type IssuerIndex = { version: 1; fetchedAt: string; companies: { cik: string; ticker: string; name: string }[] };
const ttl = 12 * 3600_000;
const dir = () => join(config().dataDir, "cache", "whole-field", "accounts");
function read<T>(file: string): T | undefined { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } }
function save(file: string, value: unknown) {
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, file);
}
const fresh = (at: string) => Number.isFinite(Date.parse(at)) && Date.now() >= Date.parse(at) && Date.now() - Date.parse(at) < ttl;

/** Read an existing raw cache without creating one; new responses live in memory only. */
async function json(url: string, legacy: string, signal: AbortSignal) {
  const old = read<{ at: number; text: string }>(join(config().dataDir, "cache", "sec", legacy));
  if (old && Date.now() - old.at >= 0 && Date.now() - old.at < ttl) return JSON.parse(old.text);
  const response = await secFetch(url, { signal, deadline: Date.now() + 25_000, claim() {}, publicIdentityOnly: true });
  if (!response.ok) { void response.body?.cancel(); throw new Error(`sec_http_${response.status}`); }
  return response.json();
}

export function compactWholeFieldFacts(data: Companyfacts, asOf: string): Companyfacts {
  if (!data || !/^\d{1,10}$/.test(String(data.cik)) || Number(data.cik) <= 0 || !data.facts) throw new Error("sec_facts_invalid");
  const since = new Date(Date.parse(asOf) - 4 * 366 * 864e5).toISOString().slice(0, 10);
  const facts: Companyfacts["facts"] = {};
  for (const [taxonomy, tags] of [["us-gaap", [...WHOLE_FIELD_CONCEPTS, ...FINANCIAL_CONCEPTS]], ["dei", ["EntityCommonStockSharesOutstanding"]], ["ifrs-full", [...new Set(Object.values(IFRS_MAP).flat())]]] as const) {
    facts[taxonomy] = {};
    for (const tag of tags) {
      const units = Object.fromEntries(Object.entries(data.facts[taxonomy]?.[tag]?.units ?? {}).flatMap(([unit, rows]) => {
        if (unit !== "shares" && !/^[A-Z]{3}$/.test(unit)) return [];
        const kept = rows.filter(f => /^(10-K|10-Q|20-F|40-F|6-K)(\/A)?$/.test(f.form) && f.end >= since && f.end <= asOf && f.filed <= asOf && Number.isFinite(f.val))
          .map(({ start, end, val, accn, filed, form }) => ({ ...(start ? { start } : {}), end, val, accn, filed, form }));
        return kept.length ? [[unit, kept]] : [];
      }));
      if (Object.keys(units).length) facts[taxonomy]![tag] = { units };
    }
  }
  return { cik: data.cik, entityName: data.entityName, facts };
}

export async function wholeFieldIssuerIndex(signal: AbortSignal): Promise<IssuerIndex> {
  if (cachedDataOnly()) throw new Error("Whole-field collection is unavailable in cached reads");
  const file = join(dir(), "index.json"), old = read<IssuerIndex>(file);
  if (old?.version === 1 && fresh(old.fetchedAt)) return old;
  const data = await json("https://www.sec.gov/files/company_tickers.json", "company_tickers.json", signal);
  const companies = Object.values(data as Record<string, { cik_str: number; ticker: string; title: string }>).map(c => ({ cik: String(c.cik_str).padStart(10, "0"), ticker: c.ticker.toUpperCase(), name: c.title }));
  if (!companies.length || companies.some(c => !/^\d{10}$/.test(c.cik) || !c.ticker || !c.name)) throw new Error("sec_ticker_index_invalid");
  const result: IssuerIndex = { version: 1, fetchedAt: new Date().toISOString(), companies }; save(file, result); return result;
}

export function cachedWholeFieldIssuer(cik: string) { return /^\d{10}$/.test(cik) ? read<WholeFieldIssuer>(join(dir(), `${cik}.json`)) : undefined; }
export async function collectWholeFieldIssuer(cik: string, signal: AbortSignal): Promise<WholeFieldIssuer> {
  if (cachedDataOnly()) throw new Error("Whole-field collection is unavailable in cached reads");
  if (!/^\d{10}$/.test(cik)) throw new Error("sec_cik_invalid");
  const old = cachedWholeFieldIssuer(cik);
  const outdatedPrimary=old?.primary&&(
    /^(20-F|40-F|6-K)$/.test(old.primary.form)&&(old.primary.revision!==2||old.primary.ordinaryPerListedUnit===1&&!old.primary.conversionSource)
    ||old.primary.count&&Object.keys(old.primary.count.classes).length>0
      &&!old.primary.count.basis.startsWith("sum of all reported")
      &&!old.primary.count.basis.startsWith("explicit outstanding class counts in dated issuer balance-sheet HTML")
  );
  const compactFresh=old?.version===3&&fresh(old.fetchedAt);
  // Refresh the narrow financial-reporting concept set without reacquiring an
  // already current primary share statement. Old compact caches lacked several
  // standard insurer claims-liability and broker-balance concepts.
  const sic=Number(old?.sic),outdatedReporting=(sic>=6000&&sic<=6499||sic===6712)&&old?.reportingVersion!==2;
  if (compactFresh && !outdatedPrimary && !old.primaryReason && !outdatedReporting) return old;
  const factsUrl = `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, submissionsUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
  const data = await json(factsUrl, `companyfacts-${cik}.json`, signal) as Companyfacts;
  if (Number(data.cik) !== Number(cik)) throw new Error("sec_cik_mismatch");
  // SIC is issuer-reported classification, not a ticker/name heuristic. A missing
  // classification stays a gap: it cannot certify that cash-flow scoring applies.
  const sub = await json(submissionsUrl, `submissions-${cik}.json`, signal) as { cik: number | string; sic?: string; tickers?: string[]; filings?: { recent?: Record<string,string[]> } };
  if (Number(sub.cik) !== Number(cik)) throw new Error("sec_submissions_cik_mismatch");
  let primary: PrimaryShareEvidence | null = old?.primary??null, primaryReason = old?.primaryReason;
  if(!compactFresh||outdatedPrimary||primaryReason){
    try { primary = await collectPrimaryShares(cik, sub, signal);primaryReason=undefined; }
    catch(e) { primaryReason = e instanceof Error && /^sec_[a-z0-9_]+$/.test(e.message) ? e.message : "sec_primary_evidence_unavailable"; }
  }
  const unitEvidence=shareUnitEvidence(cik,new Date().toISOString().slice(0,10));
  if(primary&&unitEvidence&&(!primary.count||unitEvidence.periodEnd>=primary.count.date)) { primary.ordinaryPerListedUnit=unitEvidence.ordinaryPerListedUnit;primary.conversionSource=unitEvidence.source;primary.conversionPeriodEnd=unitEvidence.periodEnd;primary.conversionPublishedOn=unitEvidence.publishedOn; }
  const result: WholeFieldIssuer = { version: 3, reportingVersion:2, cik, company: data.entityName, fetchedAt: new Date().toISOString(), sic: /^\d{4}$/.test(sub.sic ?? "") ? sub.sic! : null,
    tickers: sub.tickers ?? [], facts: compactWholeFieldFacts(data, new Date().toISOString().slice(0, 10)), sources: [factsUrl, submissionsUrl], financialReporting: financialReportingFacts(data,new Date().toISOString().slice(0,10)), primary, ...(primaryReason?{primaryReason}:{}) };
  save(join(dir(), `${cik}.json`), result); return result;
}

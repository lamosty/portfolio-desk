import type { Companyfacts, XbrlFact } from "../data/fundamentals";
export const FINANCIAL_CONCEPTS = ["Deposits", "DepositsDomestic", "DepositsForeign", "InterestExpenseDeposits", "LoansAndLeasesReceivableNetReportedAmount", "LoansAndLeasesReceivableNetOfDeferredIncome", "PayablesToCustomers", "ReceivablesFromCustomers", "ReceivablesFromBrokersDealersAndClearingOrganizations", "PayablesToBrokersDealersAndClearingOrganizations", "OtherReceivablesFromBrokerDealersAndClearingOrganizations", "OtherPayablesToBrokerDealersAndClearingOrganizations", "LiabilityForFuturePolicyBenefits", "LiabilityForFuturePolicyBenefitsAndUnpaidClaimsAndClaimsAdjustmentExpense", "UnpaidLossesAndLossAdjustmentExpenses", "LiabilityForClaimsAndClaimsAdjustmentExpense", "LiabilityForUnpaidClaimsAndClaimsAdjustmentExpenseNet", "ShortdurationInsuranceContractsLiabilityForUnpaidClaimsAndAllocatedClaimAdjustmentExpenseNet", "PolicyholderBenefitsAndClaimsIncurredNet", "PremiumsEarnedNet", "PremiumsWrittenNet"] as const;
export type FinancialReportingFact = { concept: string; value: number; end: string; filed: string; accession: string };
export function financialReportingFacts(data: Companyfacts, asOf: string): FinancialReportingFact[] {
  return FINANCIAL_CONCEPTS.flatMap(concept => Object.values(data.facts["us-gaap"]?.[concept]?.units ?? {}).flat().filter(f => f.val > 0 && Number.isFinite(f.val) && f.filed <= asOf && f.end <= asOf && Date.parse(asOf) - Date.parse(f.end) < 550 * 864e5).sort((a,b)=>b.end.localeCompare(a.end)||b.filed.localeCompare(a.filed)).slice(0,1).map(f=>({concept,value:f.val,end:f.end,filed:f.filed,accession:f.accn})));
}
export function reportedFinancialGroup(sic: string | null, evidence: FinancialReportingFact[]): string | null {
  const n = Number(sic), has = (...tags: string[]) => evidence.some(f => tags.includes(f.concept));
  if (!(n >= 6000 && n <= 6499 || n === 6712)) return null;
  const bank = has("Deposits", "DepositsDomestic", "DepositsForeign") && has("InterestExpenseDeposits", "LoansAndLeasesReceivableNetReportedAmount", "LoansAndLeasesReceivableNetOfDeferredIncome");
  const broker = has("PayablesToCustomers", "ReceivablesFromCustomers") && has("ReceivablesFromBrokersDealersAndClearingOrganizations", "PayablesToBrokersDealersAndClearingOrganizations", "OtherReceivablesFromBrokerDealersAndClearingOrganizations", "OtherPayablesToBrokerDealersAndClearingOrganizations");
  // Future insurance-policy benefits are themselves explicit underwriting
  // reporting (some conglomerates report premiums only in custom concepts).
  // Generic claims liabilities additionally need a premium/benefit flow.
  const insurer = has("LiabilityForFuturePolicyBenefits", "LiabilityForFuturePolicyBenefitsAndUnpaidClaimsAndClaimsAdjustmentExpense")
    || has("UnpaidLossesAndLossAdjustmentExpenses", "LiabilityForClaimsAndClaimsAdjustmentExpense", "LiabilityForUnpaidClaimsAndClaimsAdjustmentExpenseNet", "ShortdurationInsuranceContractsLiabilityForUnpaidClaimsAndAllocatedClaimAdjustmentExpenseNet") && has("PolicyholderBenefitsAndClaimsIncurredNet", "PremiumsEarnedNet", "PremiumsWrittenNet");
  if (n >= 6300 && n <= 6499 && insurer) return "insurance";
  // A financial holding company may report a banking/insurance subsidiary under
  // a securities-industry SIC. Its actual reporting, rather than that subrange,
  // establishes the cash-flow exclusion.
  if (bank) return "bank_or_bank_holding_company";
  if (broker) return "broker_or_securities_dealer";
  if (insurer) return "insurance";
  return null;
}
export const IFRS_MAP: Record<string,string[]> = {
  Revenues:["Revenue"], OperatingIncomeLoss:["ProfitLossFromOperatingActivities"], NetIncomeLoss:["ProfitLossAttributableToOwnersOfParent","ProfitLoss"],
  NetCashProvidedByUsedInOperatingActivities:["CashFlowsFromUsedInOperatingActivities"], PaymentsToAcquirePropertyPlantAndEquipment:["PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"],
  CashAndCashEquivalentsAtCarryingValue:["CashAndCashEquivalents"], DebtCurrent:["CurrentBorrowings"], LongTermDebtNoncurrent:["NoncurrentBorrowings"],
  WeightedAverageNumberOfSharesOutstandingBasic:["WeightedAverageNumberOfOrdinarySharesOutstandingBasic"],
};
export function rankingReportedFacts(data: Companyfacts) {
  const gaap = data.facts["us-gaap"] ?? {}, hasGaapRevenue = ["RevenuesNetOfInterestExpense","Revenues","SalesRevenueNet","RevenueFromContractWithCustomerExcludingAssessedTax","RevenueFromContractWithCustomerIncludingAssessedTax"].some(t=>Object.keys(gaap[t]?.units??{}).length);
  if (hasGaapRevenue || !data.facts["ifrs-full"]) return { data, basis:"US reported standard concepts; foreign filing forms included when present" };
  const mapped: Companyfacts["facts"][string] = {};
  for (const [target,tags] of Object.entries(IFRS_MAP)) { const tag=tags.find(t=>data.facts["ifrs-full"]?.[t]); if(tag) mapped[target]=data.facts["ifrs-full"]![tag]!; }
  return { data:{...data,facts:{...data.facts,"us-gaap":mapped}}, basis:"IFRS standard concepts mapped by name; no mixing with US reported periods or currency conversion" };
}
export function annualAccountingFallback(data: Companyfacts, asOf: string) {
  const normalized=rankingReportedFacts(data), fs=normalized.data.facts["us-gaap"]??{};
  const candidates=Object.entries(fs.Revenues?.units??fs.RevenueFromContractWithCustomerExcludingAssessedTax?.units??{}).flatMap(([currency,rows])=>rows.filter(f=>f.start&&f.end<=asOf&&f.filed<=asOf&&(Date.parse(f.end)-Date.parse(f.start))/864e5>=349&&(Date.parse(f.end)-Date.parse(f.start))/864e5<=379).map(f=>({...f,currency})));
  const latest=candidates.sort((a,b)=>b.end.localeCompare(a.end)||b.filed.localeCompare(a.filed))[0]; if(!latest)return null;
  const matched=(tag:string):XbrlFact|undefined=>(fs[tag]?.units[latest.currency]??[]).filter(f=>f.start===latest.start&&f.end===latest.end&&f.filed<=asOf).sort((a,b)=>b.filed.localeCompare(a.filed))[0];
  const cash=matched("NetCashProvidedByUsedInOperatingActivities"), cap=matched("PaymentsToAcquireProductiveAssets")??matched("PaymentsToAcquirePropertyPlantAndEquipment"), income=matched("NetIncomeLoss");
  return { basis:normalized.basis, periodStart:latest.start!,periodEnd:latest.end,currency:latest.currency,revenue:latest.val,operatingCashFlow:cash?.val??null,capitalSpending:cap?.val??null,freeCashFlow:cash&&cap&&cap.val>=0?cash.val-cap.val:null,reportedNetIncome:income?.val??null,form:latest.form,filed:latest.filed,source:`https://www.sec.gov/Archives/edgar/data/${Number(data.cik)}/${latest.accn.replaceAll("-","")}/${latest.accn}-index.html`,note:"Annual-only fallback, not a trailing four-quarter substitute; unscored when the required quarterly history is unavailable." };
}

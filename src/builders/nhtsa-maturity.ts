import { incidentMonth, matchEmployer } from "./parsers";
import type { Company, NhtsaOperatorMaturity } from "./types";

// The strict all-cohort 5% result is retained beside the timely setting; see docs/builders.md.
export const NHTSA_STRICT_LAG_MONTHS = 16;
export const NHTSA_COMPLETENESS_FRACTION = 0.9;
export const NHTSA_MIN_MEAN_MONTHLY_REPORTS = 20;

export function monthIndex(value: string): number {
    const [year, month] = incidentMonth(value).split("-").map(Number);
    return year! * 12 + month! - 1;
}
export function monthLabel(index: number): string {
    return `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, "0")}`;
}
function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Reconstruct whole submission-month vintages, using the same latest-version rule as counts. */
export function measureNhtsaMaturity(rows: Record<string, string>[], companies: Company[], fileDate: string): Map<string, NhtsaOperatorMaturity> {
    const referenceEnd = monthIndex(fileDate.slice(0, 7)) - NHTSA_STRICT_LAG_MONTHS;
    const prepared = rows.map(row => ({row, submission: monthIndex(row["Report Submission Date"]!)}));
    const latestAt = (cutoff: number) => {
        const latest = new Map<string, Record<string, string>>();
        for (const {row, submission} of prepared) {
            if (submission > cutoff) continue;
            const previous = latest.get(row["Report ID"]!);
            if (!previous || Number(row["Report Version"]) > Number(previous["Report Version"])) latest.set(row["Report ID"]!, row);
        }
        return [...latest.values()];
    };
    const countsAt = new Map<number, Map<string, number>>();
    const counts = (cutoff: number) => {
        const cached = countsAt.get(cutoff); if (cached) return cached;
        const result = new Map<string, number>();
        for (const row of latestAt(cutoff)) {
            if (!row["Incident Date"] || /unknown|redacted/i.test(row["Incident Date"])) continue;
            const entity = matchEmployer(row["Operating Entity"] || row["Reporting Entity"]!, companies, []);
            if (!entity) continue;
            const key = `${entity}|${incidentMonth(row["Incident Date"]!)}`;
            result.set(key, (result.get(key) ?? 0) + 1);
        }
        countsAt.set(cutoff, result); return result;
    };
    const final = counts(Infinity), result = new Map<string, NhtsaOperatorMaturity>();
    const lastSubmission = Math.max(...prepared.map(row => row.submission));
    for (const company of companies) {
        const cohorts = [...final].flatMap(([key, count]) => {
            const [entity, month] = key.split("|");
            return entity === company.name && monthIndex(month!) <= referenceEnd ? [{month: month!, index: monthIndex(month!), count}] : [];
        }).sort((a, b) => a.index - b.index);
        const lags: number[] = [];
        for (const cohort of cohorts) {
            for (let lag = 1; lag <= lastSubmission - cohort.index + 1; lag++) {
                const observed = counts(cohort.index + lag - 1).get(`${company.name}|${cohort.month}`) ?? 0;
                if (observed + 1e-9 >= NHTSA_COMPLETENESS_FRACTION * cohort.count) { lags.push(lag); break; }
            }
        }
        // Include zero-report months through the common reference end in the monthly mean.
        const referenceMonths = cohorts.length ? referenceEnd - cohorts[0]!.index + 1 : 0;
        const meanMonthlyReports = referenceMonths ? cohorts.reduce((sum, row) => sum + row.count, 0) / referenceMonths : null;
        const medianLag90Months = lags.length === cohorts.length && lags.length ? median(lags) : null;
        const lag90Months = medianLag90Months === null ? null : Math.ceil(medianLag90Months);
        result.set(company.name, {
            referenceStart: cohorts[0]?.month ?? null, referenceThrough: monthLabel(referenceEnd), referenceMonths,
            cohorts: cohorts.length, meanMonthlyReports, medianLag90Months, lag90Months,
            canFlag: lag90Months !== null && meanMonthlyReports !== null && meanMonthlyReports >= NHTSA_MIN_MEAN_MONTHLY_REPORTS,
            lagDistribution: Object.fromEntries([...new Set(lags)].sort((a,b)=>a-b).map(lag => [String(lag), lags.filter(value=>value===lag).length])),
        });
    }
    return result;
}

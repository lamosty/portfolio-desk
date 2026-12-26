import { NHTSA_STRICT_LAG_MONTHS, NHTSA_COMPLETENESS_FRACTION, NHTSA_MIN_MEAN_MONTHLY_REPORTS } from "./nhtsa-maturity";
import type { Count, Flag } from "./types";
export function median(values: number[]): number { const sorted = [...values].sort((a, b) => a - b); if (!sorted.length)
    throw new Error("Empty median"); const i = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[i]! : (sorted[i - 1]! + sorted[i]!) / 2; }
const changed = (before: number, after: number, pct: number, absolute: number) => Math.abs(after - before) >= absolute && (before === 0 ? after !== 0 : Math.abs(after - before) / Math.abs(before) >= pct - 1e-12);
const monthBefore = (month: string, n: number) => { const d = new Date(`${month.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };
export function flags(rows: Count[], day: string, since?: string) {
    const dated = rows.filter(r => r.date <= day && r.collectedAt.slice(0, 10) <= day);
    // A corrected full-file parse replaces its older interpretation, not just overlapping months.
    const reportStamp = dated.filter(r => r.metric === "reports").map(r => r.collectedAt).sort().at(-1);
    const usable = dated.filter(r => r.metric !== "reports" || r.collectedAt === reportStamp);
    const out: Flag[] = [];
    const recentContext: Flag[] = [];
    const operatorMaturity: Record<string, unknown>[] = [];
    const base = (current: Count, previous: Count[], before: number, reason: string): Flag => ({ source: current.source, entity: current.entity, metric: current.department ? `${current.metric}:${current.department}` : current.metric, reason, before, after: current.value, beforeDates: previous.map(r => r.date), afterDate: current.date, rawPaths: [...new Set([...previous, current].flatMap(r => r.inputRawPaths ?? [r.rawPath]).filter(Boolean))], ...(current.mode ? { mode: current.mode } : {}), ...(current.title ? { title: current.title } : {}), ...(current.detail ? { detail: current.detail } : {}) });
    const groups = new Map<string, Count[]>();
    for (const r of usable.filter(r => ["openings", "rank", "trips", "reports"].includes(r.metric))) {
        const key = [r.source, r.entity, r.metric, r.department ?? "", r.mode ?? ""].join("|");
        const list = groups.get(key) ?? [];
        list.push(r);
        groups.set(key, list);
    }
    for (const group of groups.values()) {
        const byDate = new Map<string, Count>();
        for (const r of group.sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)))
            byDate.set(r.date, r);
        let series = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
        const metric = series[0]!.metric;
        if (metric === "reports") {
            // Eligibility follows the measured reporting-development lag, not a fixed two-month guess.
            const latestPull = [...group].sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)).at(-1)!;
            const fileDay = latestPull.fileDate ?? latestPull.collectedAt.slice(0, 10);
            const calibration = latestPull.nhtsaMaturity;
            const lag = calibration?.lag90Months;
            const cutoff = lag === null || lag === undefined ? null : monthBefore(fileDay, lag);
            const strictCutoff = monthBefore(fileDay, NHTSA_STRICT_LAG_MONTHS);
            const canFlag = calibration !== undefined && calibration.meanMonthlyReports !== null && calibration.meanMonthlyReports >= NHTSA_MIN_MEAN_MONTHLY_REPORTS && lag !== null && lag !== undefined;
            const eligible = cutoff ? series.filter(row => row.date <= cutoff) : [];
            const latestEligible = eligible.at(-1);
            operatorMaturity.push({entity: latestPull.entity, ...calibration, canFlag, contextOnly: !canFlag, cutoff: cutoff?.slice(0,7) ?? null, strictCutoff: strictCutoff.slice(0,7), latestEligibleMonth: latestEligible?.date.slice(0,7) ?? null, latestEligibleReports: latestEligible?.value ?? null, provisionalMonths: eligible.filter(row => row.date > strictCutoff).map(row => row.date.slice(0,7)), provisional: latestEligible ? latestEligible.date > strictCutoff : null});
            if (!canFlag || !cutoff) continue;
            series = series.filter(r => r.date <= cutoff);
            if (!series.length)
                continue;
            const current = series.at(-1)!;
            const previous = [1, 2, 3].map(n => byDate.get(monthBefore(current.date, n))).filter((r): r is Count => !!r);
            if (previous.length !== 3)
                continue;
            const before = previous.reduce((s, r) => s + r.value, 0) / 3;
            if (changed(before, current.value, .3, 3)) {
                const flag = base(current, previous, before, "Monthly reports changed by at least 30% and 3");
                flag.provisional = current.date > strictCutoff;
                flag.completenessLagMonths = lag!;
                flag.detail = `Compare incident months through ${cutoff.slice(0, 7)} only; file dated ${fileDay}. Operator median lag to 90% completeness is ${lag} calendar months; reference average ${calibration!.meanMonthlyReports} reports per month. ${flag.provisional ? "Provisional: this month has not reached the strict 16-month lag." : "This month has also reached the strict 16-month lag."} Reports measure activity, not a safety rate. ${current.detail ?? ""}`;
                out.push(flag);
            }
            continue;
        }
        const current = series.at(-1)!;
        if (metric === "trips" && usable.some(r => r.source === current.source && r.entity === current.entity && r.metric === "trips" && r.mode !== "drivered" && r.date > current.date))
            continue;
        if (metric === "trips" && current.mode === "drivered")
            continue;
        if (metric === "trips") {
            const previous = byDate.get(monthBefore(current.date, 1));
            if (previous && changed(previous.value, current.value, .15, 0))
                out.push(base(current, [previous], previous.value, "Monthly trips changed by at least 15%"));
            continue;
        }
        const previous: Count[] = [];
        let boundary = Date.parse(current.date) - 7 * 86400000;
        for (const r of [...series].reverse()) {
            if (Date.parse(r.date) <= boundary) {
                previous.push(r);
                boundary = Date.parse(r.date) - 7 * 86400000;
                if (previous.length === 4)
                    break;
            }
        }
        const short = previous.length < 4;
        const baseline = short ? [series[0]!] : previous;
        const before = median(baseline.map(r => r.value));
        // Unranked is not a number of places. Preserve it as a coverage issue below.
        if (metric === "rank" && (before === 0 || current.value === 0))
            continue;
        if (changed(before, current.value, metric === "openings" ? .2 : 0, metric === "openings" ? 5 : 10))
            out.push({ ...base(current, baseline, before, `${metric === "openings" ? "Department openings changed by at least 20% and 5" : "Chart rank moved at least 10 places"}${short ? "; short baseline" : ""}`), shortBaseline: short });
    }
    for (const source of ["warn-ca", "warn-tx", "blog"]) {
        const sourceRows = usable.filter(r => r.source === source && r.metric !== "failure");
        const completions = sourceRows.filter(r => r.metric === "pull_complete").map(r => r.collectedAt).sort();
        const first = source === "blog" ? sourceRows.map(r => r.collectedAt).sort()[0] : completions[0];
        const latest = source === "blog" ? undefined : completions.at(-1);
        if (!first)
            continue;
        const events = sourceRows.filter(r => (r.metric === "post" || r.metric === "notice") && (r.metric !== "notice" || r.watched));
        const lower = since ?? first;
        const seen = new Set(events.filter(r => r.collectedAt <= lower).map(r => r.id));
        const current = events.filter(r => source === "blog" ? r.collectedAt > lower : r.collectedAt === latest);
        const emitted = new Set<string>();
        for (const row of current) {
            if (!row.id || seen.has(row.id) || emitted.has(row.id))
                continue;
            emitted.add(row.id);
            const prior = sourceRows.filter(r => r.collectedAt <= lower).sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)).at(-1);
            const flag = base(row, prior ? [prior] : [], 0, row.metric === "post" ? "New blog post" : "New watched employer notice");
            flag.beforeDates = [lower.slice(0, 10)];
            out.push(flag);
        }
        if (!since) {
            const contextRows = events.filter(r => r.collectedAt <= first);
            const contextSeen = new Set<string>();
            for (const row of contextRows)
                if (!contextSeen.has(row.id!) && Date.parse(row.date) >= Date.parse(first.slice(0, 10)) - 30 * 86400000 && row.date <= first.slice(0, 10)) {
                    contextSeen.add(row.id!);
                    recentContext.push({ ...base(row, [], 0, "before baseline") });
                }
        }
    }
    const latestRanks=new Map<string,Count>();
    for(const row of usable.filter(r=>r.metric==="rank").sort((a,b)=>a.collectedAt.localeCompare(b.collectedAt)))latestRanks.set(`${row.source}|${row.entity}`,row);
    const sources = [...new Set(usable.map(r => r.source))].map(source => { const relevant = usable.filter(r => r.source === source); const good = relevant.filter(r => r.metric !== "failure" && r.metric !== "pull_complete"); return { source, latestPull: relevant.map(r => r.collectedAt).sort().at(-1), latestSuccess: relevant.filter(r => r.metric !== "failure").map(r => r.collectedAt).sort().at(-1), firstDate: good.map(r => r.date).sort()[0], lastDate: good.map(r => r.date).sort().at(-1), observations: good.length }; });
    const latestReport = usable.filter(r => r.metric === "reports").at(-1);
    const maturityFileDate = latestReport?.fileDate ?? latestReport?.collectedAt.slice(0, 10);
    const nhtsaMaturity = { strictLagMonths: NHTSA_STRICT_LAG_MONTHS, strictTolerancePct: 5, completenessFraction: NHTSA_COMPLETENESS_FRACTION, minMeanMonthlyReports: NHTSA_MIN_MEAN_MONTHLY_REPORTS, operators: operatorMaturity, calibratedAt: latestReport?.collectedAt.slice(0, 10) ?? null, strictCalibratedAt: "2026-10-22", basis: "Reconstructed submission-month vintages; latest-known reference counts", fileDate: maturityFileDate, strictCutoff: maturityFileDate ? monthBefore(maturityFileDate, NHTSA_STRICT_LAG_MONTHS).slice(0, 7) : null };
    return { date: day, nhtsaMaturity, flags: out, recentContext, sources, failures: usable.filter(r => r.metric === "failure" && (!since || r.collectedAt > since) && !usable.some(done => done.metric === "pull_complete" && done.collectedAt >= r.collectedAt && (done.source === r.source || (r.source.startsWith("jobs:") && done.source === "jobs" && done.entity === r.source.slice(5))))), resolvedFailureCount: usable.filter(r => r.metric === "failure" && usable.some(done => done.metric === "pull_complete" && done.source === r.source && done.collectedAt >= r.collectedAt)).length, coverage: [...latestRanks.values()].filter(r=>r.value===0), caveats: ["Job boards and chart ranks have no historical baseline before collection started.", "Texas WARN data may be stale; source evidence dates above show coverage.", "NHTSA counts are deduplicated reports by incident month, not exposure-adjusted crash rates.", "A flag is a research lead, not a directional investment claim."] };
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms } from "../config";
import { fredReleaseDates, releaseCalendarView } from "./fred";
import { cachedEarnings } from "./marketdata";
import { earningsDateEvidence, earningsCoverage, EARNINGS_PROVIDER_DOC } from "./earnings";
import { GLOBAL_X_OFF, storedHoldingWeights, type IssuerUniverse } from "./etf-holdings";
import { sentimentRoot } from "./sentiment";
import { sessionClock } from "./volume";
import { GIANTS } from "../../web/js/market-tape.js";
import { fomcCalendar } from "./fomc-calendar";

const RELEASES = [{ id: 50, name: "Jobs report" }, { id: 10, name: "CPI" }, { id: 54, name: "PCE" }];
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export async function collectSentimentCalendar(_root = sentimentRoot(), read = fredReleaseDates, now = new Date().toISOString()) {
  const from = sessionClock(now).date, through = addDays(from, 30), dates: Awaited<ReturnType<typeof fredReleaseDates>> = [];
  const coverage: { release: string; status: string; count: number }[] = [];
  for (const r of RELEASES) {
    try {
      const rows = await read(r.id, from, through); dates.push(...rows);
      coverage.push({ release: r.name, status: "source-published dates", count: rows.filter(x => x.date >= from && x.date <= through).length });
    } catch { coverage.push({ release: r.name, status: "unavailable from existing FRED reader", count: 0 }); }
  }
  const snapshot = { collectedAt: now, ...releaseCalendarView(dates, from, through), coverage };
  return snapshot;
}
type WeightEvidence = { symbol: string; name: string; weightPct: number | null; index: string; fund: string | null; asOf: string | null; source: string; basis: string };
/** Rank the latest saved, checked issuer files, never today's guessed market caps. */
export function sentimentEventCompanies(dataDir = config().dataDir) {
  const candidates: WeightEvidence[] = [], missing: { type: string; reason: string }[] = [];
  let saved: IssuerUniverse | undefined;
  try { saved = JSON.parse(readFileSync(join(dataDir, "sources", "issuer-universes.json"), "utf8")); } catch { /* explicit gaps below */ }
  for (const [index, fund] of [["S&P 500", "SPY"], ["Nasdaq 100", "QYLD"]]) {
    const src = saved?.sources?.find(s => s.etf === fund);
    const disabled = (fund === "QYLD" || src?.issuer === "globalx") && !ownTerms("global-x");
    try {
      if (disabled || !src || !["spdr", "globalx"].includes(src.issuer)) throw new Error();
      const permitted = new Set(src.symbols);
      const rows = storedHoldingWeights(readFileSync(src.rawFile), src.issuer as "spdr" | "globalx").filter(r => permitted.has(r.symbol)).slice(0, 10);
      if (!rows.length) throw new Error();
      candidates.push(...rows.map(r => ({ ...r, index: index!, fund: fund!, asOf: src.asOf, source: src.sourceUrl,
        basis: fund === "SPY" ? "Saved SPY issuer equity weights, ten largest share-class positions." : "Saved QYLD equity-weight proxy, ten largest share-class positions; covered-call fund weights are not official Nasdaq 100 or QQQ weights." })));
    } catch {
      missing.push({ type: `${index} largest weights`, reason: disabled ? GLOBAL_X_OFF : `Saved ${fund} issuer weights unavailable; using the desk's existing fixed giants list as unranked candidates.` });
      candidates.push(...GIANTS.map(([symbol, name]) => ({ symbol: symbol!, name: name!, weightPct: null, index: index!, fund: null, asOf: null,
        source: "desk's existing fixed dashboard giants list", basis: "Unranked fallback; current largest index weights unverified." })));
    }
    if (fund === "QYLD") missing.push({ type: "Exact Nasdaq 100 weights", reason: "The existing issuer collection has QYLD, not QQQ. Proxy weights and dates are shown; exact current index ranking is unavailable." });
  }
  return { candidates, missing };
}
export function sentimentEvents(root = sentimentRoot(), dataDir = config().dataDir, now = new Date().toISOString(), readEarnings = cachedEarnings) {
  const from = sessionClock(now).date, through = addDays(from, 30);
  const fed = fomcCalendar(from, through);
  const missing: { type: string; reason: string }[] = [...fed.missing];
  for (const r of RELEASES) missing.push({ type: r.name, reason: "FRED release dates are unavailable in stored-only reads." });
  const companies = sentimentEventCompanies(dataDir); missing.push(...companies.missing);
  const symbols = [...new Set(companies.candidates.map(c => c.symbol))];
  const earnings: Record<string, unknown>[] = [], earningsCoverageRows: Record<string, unknown>[] = [];
  for (const symbol of symbols) {
    const weights = companies.candidates.filter(c => c.symbol === symbol);
    try {
      const rows = readEarnings(symbol), cov = earningsCoverage(rows);
      const future = rows.filter(r => r.reportedEPS === undefined && r.reportDate >= from).sort((a, b) => a.reportDate.localeCompare(b.reportDate));
      const selected = future.filter(r => r.reportDate <= through);
      earnings.push(...selected.map(r => ({ type: "earnings", symbol, company: weights[0]!.name, ...earningsDateEvidence(r),
        source: r.dateConfirmation?.sourceUrl ?? EARNINGS_PROVIDER_DOC, observedAt: r.dateConfirmation?.recordedAt ?? r.fetchedAt ?? null, weights })));
      const status = !rows.length || !future.length ? "No cached upcoming earnings date" : selected.length ? "dated" : "Next cached earnings date outside the window";
      earningsCoverageRows.push({ symbol, status, nextDate: future[0]?.reportDate ?? null, ...cov });
      if (!rows.length || !future.length || cov.providerUnavailable || cov.confirmationStoreWarnings?.length)
        missing.push({ type: `${symbol} earnings coverage`, reason: cov.providerUnavailable ?? cov.confirmationStoreWarnings?.join("; ") ?? status });
    } catch { missing.push({ type: `${symbol} earnings`, reason: "Stored earnings dates unreadable; no paid refresh attempted." }); }
  }
  return { from, through, calendarCollectedAt: null,
    macro: [...fed.events].sort((a, b) => a.date.localeCompare(b.date)),
    fomc: fed.coverage,
    earnings: earnings.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.symbol).localeCompare(String(b.symbol))),
    companySelection: companies.candidates, earningsCoverage: earningsCoverageRows, missing,
    method: "Next 30 US civil dates; the code-defined Federal Reserve 2026–27 meeting schedule, cached provider earnings and saved issuer confirmations. Confirmed means published schedule or saved issuer confirmation; provider projections remain estimated. Missing dates are not inferred. No provider requests or paid refreshes." };
}

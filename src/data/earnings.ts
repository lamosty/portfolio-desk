import type { EarningsRow } from "./marketdata";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deskTimeZone, config } from "../config";
import { sessionClock } from "./volume";

type Close = { date: string; close: number };

/** Use the report's first subsequent close, anchored to actual observed market sessions.
 * Unknown/in-session timing cannot support this before-open/after-close convention. */
export function earningsReaction(row: EarningsRow, own: Close[], sessions: Close[]) {
  if (isPendingEarnings(row)) return { unavailable: "Actual EPS not reported; no release reaction assigned." };
  const before = row.reportTime === "before market open" || row.reportTime === "before open";
  const after = row.reportTime === "after market close" || row.reportTime === "after close";
  if (!before && !after) return { unavailable: "Report timing is unknown or during market hours; release reaction cannot be isolated with daily closes." };
  const i = sessions.findIndex((s) => before ? s.date >= row.reportDate : s.date > row.reportDate);
  if (i < 1) return { unavailable: "Reaction session or preceding close unavailable." };
  const start = own.find((s) => s.date === sessions[i - 1]!.date);
  const end = own.find((s) => s.date === sessions[i]!.date);
  if (!start || !end || start.close <= 0) return { unavailable: "The exact before/after session close is missing; a later close is not substituted." };
  return { from: start.date, through: end.date, fromClose: start.close, reactionClose: end.close, changePct: Math.round((end.close / start.close - 1) * 10000) / 100,
    window: "prior close to first post-release close",
    method: "Close-to-close price reaction: prior close to first close after the release. Other news can contribute; source/adjustment basis is shown beside the reaction." };
}

// The provider documents typical non-GAAP EPS, but supplies no per-row accounting basis.
// Keep its figures separate from an issuer verification, including when reading old caches.
export const EARNINGS_PROVIDER_DOC = "https://www.marketdata.app/docs/api/stocks/earnings/";
export const EARNINGS_EPS_BASIS = "MarketData provider EPS, typically non-GAAP according to its documentation; this row's accounting basis is unspecified and has not been reconciled to issuer reported or adjusted earnings per share. Consensus basis is also unspecified. The arithmetic surprise is an unverified provider comparison, not a verified company beat or miss.";
export const EARNINGS_SURPRISE_AUDIT = "In one check of 99 companies it matched neither the company's reported nor its adjusted earnings per share for 38, and its beat or miss disagreed with the market's for 6 of 53.";
export const EARNINGS_SURPRISE_WARNING = `This is the data provider's own figure, not the company's. ${EARNINGS_SURPRISE_AUDIT} Read the company's release and record its figures with confirm_earnings before calling a beat or a miss.`;

type EarningsResultFields = {
  reportedEPS?: number; adjustedEPS?: number; epsCurrency?: string;
  consensusEPS?: number; consensusSource?: string; consensusUrl?: string;
};

export type EarningsGuidance = {
  period: string; metric: string; basis: "reported" | "adjusted";
  low?: number; high?: number; point?: number; sourceUrl: string;
};

export type IssuerResult = {
  reportedEPS: number; adjustedEPS?: number; currency: string;
  consensusEPS?: number; consensusSource?: string; consensusUrl?: string;
  comparedOn: "adjusted" | "reported"; outcome?: "beat" | "miss" | "in line";
  sourceUrl: string; recordedAt: string;
};

export type EarningsConfirmation = EarningsResultFields & {
  symbol: string; fiscal: string; reportDate: string;
  reportTime: "before market open" | "after market close" | "unknown";
  /** Preserve the issuer's clock and zone text without correcting its wording. */
  issuerTime?: string; issuerTimeZone?: string;
  guidance?: EarningsGuidance;
  sourceUrl: string; recordedAt: string;
};
const confirmationsDir = (dataDir?: string) => join(dataDir ?? config().dataDir, "earnings-confirmations");
const validSymbol = (s: string) => /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(s);

function guidanceFields(guidance: EarningsGuidance | undefined): { guidance?: EarningsGuidance } {
  if (guidance === undefined) return {};
  if (!guidance || typeof guidance !== "object" || Array.isArray(guidance)
    || [guidance.period, guidance.metric].some(s => typeof s !== "string" || !s.trim() || s.length > 200)
    || !["reported", "adjusted"].includes(guidance.basis)) throw new Error("Guidance requires a period, metric with units, and reported or adjusted basis.");
  const { low, high, point } = guidance;
  if ([low, high, point].some(n => n !== undefined && (typeof n !== "number" || !Number.isFinite(n)))
    || (point === undefined ? low === undefined || high === undefined || low > high : low !== undefined || high !== undefined)) throw new Error("Guidance requires either a finite point or a finite low/high range with low no greater than high.");
  let url: URL;
  try { url = new URL(guidance.sourceUrl); } catch { throw new Error("Guidance source must be an HTTPS link without credentials."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Guidance source must be an HTTPS link without credentials.");
  return { guidance: { period: guidance.period, metric: guidance.metric, basis: guidance.basis, sourceUrl: guidance.sourceUrl,
    ...(point !== undefined ? { point } : { low, high }) } };
}

/** Validate stored results too, so malformed evidence cannot become a verified comparison.
 * Date-only confirmations retain their original shape, including no default currency. */
function resultFields(args: EarningsResultFields & { reportDate: string }): EarningsResultFields {
  const { reportedEPS, adjustedEPS, epsCurrency, consensusEPS, consensusSource, consensusUrl } = args;
  if ([reportedEPS, adjustedEPS, epsCurrency, consensusEPS, consensusSource, consensusUrl].every(v => v === undefined)) return {};
  if (reportedEPS === undefined) throw new Error("Any result field requires the company's reported diluted earnings per share in reportedEPS.");
  for (const value of [reportedEPS, adjustedEPS, consensusEPS]) if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) throw new Error("Earnings per share must be finite numbers.");
  if (args.reportDate > sessionClock(new Date().toISOString()).date) throw new Error("Result fields require a report date of today or earlier in New York.");
  if (epsCurrency !== undefined && (typeof epsCurrency !== "string" || !epsCurrency.trim() || epsCurrency.length > 12)) throw new Error("EPS currency must be a nonempty string of at most 12 characters.");
  if (consensusEPS !== undefined && (consensusSource === undefined || consensusUrl === undefined)) throw new Error("consensusEPS requires consensusSource and consensusUrl.");
  if (consensusSource !== undefined && (typeof consensusSource !== "string" || !consensusSource.trim() || consensusSource.length > 200)) throw new Error("Consensus source must be a nonempty name of at most 200 characters.");
  if (consensusUrl !== undefined) {
    let url: URL;
    try { url = new URL(consensusUrl); } catch { throw new Error("Consensus URL must be an HTTPS link without credentials."); }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Consensus URL must be an HTTPS link without credentials.");
  }
  return { reportedEPS, ...(adjustedEPS !== undefined ? { adjustedEPS } : {}), epsCurrency: epsCurrency ?? "USD",
    ...(consensusEPS !== undefined ? { consensusEPS } : {}), ...(consensusSource !== undefined ? { consensusSource } : {}), ...(consensusUrl !== undefined ? { consensusUrl } : {}) };
}

function issuerResult(c: EarningsConfirmation): IssuerResult | undefined {
  if (c.reportedEPS === undefined) return undefined;
  const comparedOn = c.adjustedEPS !== undefined ? "adjusted" : "reported";
  // Decimal EPS subtraction can put an exact half cent just below the threshold.
  const difference = c.consensusEPS === undefined ? undefined : Math.round(((c.adjustedEPS ?? c.reportedEPS) - c.consensusEPS) * 1e12) / 1e12;
  return { reportedEPS: c.reportedEPS, ...(c.adjustedEPS !== undefined ? { adjustedEPS: c.adjustedEPS } : {}), currency: c.epsCurrency ?? "USD",
    ...(c.consensusEPS !== undefined ? { consensusEPS: c.consensusEPS } : {}), ...(c.consensusSource !== undefined ? { consensusSource: c.consensusSource } : {}), ...(c.consensusUrl !== undefined ? { consensusUrl: c.consensusUrl } : {}),
    comparedOn, ...(difference !== undefined ? { outcome: Math.abs(difference) < 0.005 ? "in line" as const : difference > 0 ? "beat" as const : "miss" as const } : {}), sourceUrl: c.sourceUrl, recordedAt: c.recordedAt };
}

export function recordEarningsConfirmation(args: Omit<EarningsConfirmation, "recordedAt" | "reportTime"> & { reportTime?: EarningsConfirmation["reportTime"] }) {
  const reportTime = args.reportTime ?? "unknown";
  const symbol = args.symbol.trim().toUpperCase();
  if (!validSymbol(symbol)) throw new Error("Use a stock symbol of up to 12 letters, numbers, dots or hyphens.");
  if (!/^\d{4}Q[1-4]$/.test(args.fiscal)) throw new Error("Fiscal period must be YYYYQ1 through YYYYQ4; use the issuer's fiscal year.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.reportDate) || !Number.isFinite(Date.parse(args.reportDate)) || new Date(args.reportDate).toISOString().slice(0, 10) !== args.reportDate) throw new Error("Report date must be a valid YYYY-MM-DD date.");
  if (!["before market open", "after market close", "unknown"].includes(reportTime)) throw new Error("Report time must be before market open, after market close or unknown.");
  for (const text of [args.issuerTime, args.issuerTimeZone]) if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > 60)) throw new Error("Issuer clock and zone text must be nonempty strings of at most 60 characters.");
  let url: URL;
  try { url = new URL(args.sourceUrl); } catch { throw new Error("Source must be an issuer or official filing HTTPS link."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Source must be an issuer or official filing HTTPS link without credentials.");
  const confirmation: EarningsConfirmation = { ...args, ...resultFields(args), ...guidanceFields(args.guidance), reportTime, symbol, recordedAt: new Date().toISOString() };
  mkdirSync(confirmationsDir(), { recursive: true, mode: 0o700 });
  // One file per period avoids concurrent writers for different periods clobbering each other.
  const file = join(confirmationsDir(), `${symbol}-${args.fiscal}.json`);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(confirmation) + "\n", { mode: 0o600 });
  renameSync(temp, file);
  return { ...confirmation, ...(confirmationTiming(confirmation) ? { issuerTiming: confirmationTiming(confirmation) } : {}), dateStatus: "confirmed", dateSource: "issuer", note: "Analyst-recorded issuer confirmation; source content is not fetched or independently verified by this tool. Later earnings reads use this fiscal-period date and any recorded company results, and retain the provider figures and date/time." };
}

export type IssuerTiming = { status: "unknown" | "stated" | "ambiguous" | "unresolved"; note: string;
  printedTime?: string; printedZone?: string; localTimeZone?: string;
  possibleLocalTimes?: { interpretation: string; utc: string; localTime: string }[] };

/** A printed CET label can mean fixed UTC+1 or civil Central European time. Retain both
 * when the date disagrees; this is calendar evidence, not a provider timing guess. */
function confirmationTiming(c: EarningsConfirmation): IssuerTiming | undefined {
  const printed = { ...(c.issuerTime ? { printedTime: c.issuerTime } : {}), ...(c.issuerTimeZone ? { printedZone: c.issuerTimeZone } : {}) };
  if (!c.issuerTime) return c.reportTime === "unknown" ? { ...printed, status: "unknown", note: "Date confirmed, time not stated." } : undefined;
  const unresolved = (): IssuerTiming => ({ ...printed, status: "unresolved", note: "Date confirmed; issuer clock or zone cannot be interpreted unambiguously. Printed evidence retained; no provider time substituted." });
  const clock = c.issuerTime?.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!clock || !c.issuerTimeZone || Number(clock[1]) > 23 || Number(clock[2]) > 59 || Number(clock[3] ?? 0) > 59) return unresolved();
  const time = `${clock[1]!.padStart(2, "0")}:${clock[2]}:${clock[3] ?? "00"}`;
  const wall = Date.parse(`${c.reportDate}T${time}Z`), localTimeZone = deskTimeZone();
  const wallAt = (at: number, zone: string) => {
    const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: zone, calendar: "gregory", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const p = Object.fromEntries(formatter.formatToParts(new Date(at)).map(p => [p.type, p.value]));
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
  };
  const candidates = (zone: string) => {
    const offsets = new Set<number>();
    for (let h = -36; h <= 36; h += 12) { const sample = wall + h * 3600e3; offsets.add(wallAt(sample, zone) - sample); }
    return [...offsets].map(offset => wall - offset).filter(at => wallAt(at, zone) === wall).sort((a,b) => a-b);
  };
  const offsetText = (minutes: number) => `${minutes < 0 ? "-" : "+"}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2,"0")}:${String(Math.abs(minutes) % 60).padStart(2,"0")}`;
  const possibility = (at: number, interpretation: string) => {
    const local = wallAt(at, localTimeZone), offset = (local - at) / 60000;
    return { interpretation, utc: new Date(at).toISOString(), localTime: new Date(local).toISOString().slice(0,19) + offsetText(offset) };
  };
  try {
    const label = c.issuerTimeZone.trim().toUpperCase(), fixed = ({ CET: 60, CEST: 120, UTC: 0, GMT: 0 } as Record<string, number>)[label];
    const possible: NonNullable<IssuerTiming["possibleLocalTimes"]> = [];
    if (fixed !== undefined) {
      const literal = wall - fixed * 60000;
      possible.push(possibility(literal, `As printed: ${c.issuerTimeZone} (UTC${offsetText(fixed)})`));
      if (label === "CET" || label === "CEST") {
        const civilTimes = candidates(localTimeZone);
        if (!civilTimes.length) return { ...printed, localTimeZone, status: "unresolved", possibleLocalTimes: possible,
          note: "Date confirmed; the civil clock does not occur on this date. The literal conversion is evidence only; issuer clarification is needed." };
        for (const civil of civilTimes) if (civil !== literal) possible.push(possibility(civil, "Central European local civil time on this date"));
      }
    } else {
      // Other abbreviations do not establish a region. Explicit IANA zones do.
      if (!c.issuerTimeZone.includes("/")) return unresolved();
      for (const at of candidates(c.issuerTimeZone)) possible.push(possibility(at, `Issuer local clock in ${c.issuerTimeZone}`));
    }
    if (!possible.length) return unresolved();
    return { ...printed, localTimeZone, status: possible.length > 1 ? "ambiguous" : "stated", possibleLocalTimes: possible,
      note: possible.length > 1 ? "Date confirmed; issuer time is ambiguous. The printed zone and civil calendar allow different instants; both possible local times are shown, and neither is selected." : "Date confirmed; issuer-stated clock and zone retained." };
  } catch { return unresolved(); }
}

type CalendarEvidence = { providerUnavailable?: string; confirmationStoreWarnings?: string[] };
type EvidenceRow = EarningsRow & CalendarEvidence & { issuerTiming?: IssuerTiming; issuerClock?: "unresolved" };

function readConfirmations(symbol: string, dataDir?: string): { confirmations: EarningsConfirmation[]; warnings: string[] } {
  const sym = symbol.toUpperCase(), dir = confirmationsDir(dataDir);
  const confirmations: EarningsConfirmation[] = [], warnings: string[] = [];
  if (!validSymbol(sym) || !existsSync(dir)) return { confirmations, warnings };
  let files: string[];
  try { files = readdirSync(dir).sort(); }
  catch { return { confirmations, warnings: ["Earnings confirmation store could not be read; issuer dates are unavailable."] }; }
  for (const file of files) {
    // Match the whole symbol-period key, including symbols containing dots or hyphens.
    if (!file.startsWith(`${sym}-`)) continue;
    const fiscal = file.slice(sym.length + 1).match(/^(\d{4}Q[1-4])\.json$/)?.[1];
    if (!fiscal) continue;
    try {
      const c = JSON.parse(readFileSync(join(dir, file), "utf8"));
      if (!c || typeof c !== "object" || c.symbol !== sym || c.fiscal !== fiscal
        || typeof c.reportDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.reportDate)
        || !Number.isFinite(Date.parse(c.reportDate)) || new Date(c.reportDate).toISOString().slice(0, 10) !== c.reportDate
        || !["before market open", "after market close", "unknown"].includes(c.reportTime)
        || [c.issuerTime, c.issuerTimeZone].some(t => t !== undefined && (typeof t !== "string" || !t.trim() || t.length > 60))
        || typeof c.sourceUrl !== "string" || typeof c.recordedAt !== "string"
        || !Number.isFinite(Date.parse(c.recordedAt)) || new Date(c.recordedAt).toISOString() !== c.recordedAt) throw new Error("Invalid confirmation");
      const url = new URL(c.sourceUrl);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid source");
      confirmations.push({ symbol: c.symbol, fiscal: c.fiscal, reportDate: c.reportDate, reportTime: c.reportTime, ...(c.issuerTime !== undefined ? { issuerTime: c.issuerTime } : {}), ...(c.issuerTimeZone !== undefined ? { issuerTimeZone: c.issuerTimeZone } : {}), sourceUrl: c.sourceUrl, recordedAt: c.recordedAt, ...resultFields(c), ...guidanceFields(c.guidance) });
    } catch {
      // Isolate each bad record without modifying private evidence or exposing its contents.
      warnings.push(`Ignored invalid or unreadable earnings confirmation ${file}; issuer date not applied.`);
    }
  }
  return { confirmations, warnings };
}

export function earningsConfirmations(symbol: string, dataDir?: string): EarningsConfirmation[] {
  return readConfirmations(symbol, dataDir).confirmations;
}

/** Inspect the whole calendar before selecting future rows: historical cached evidence
 * can be the only carrier of a provider failure. Array metadata also covers empty reads. */
export function earningsCoverage(rows: EarningsRow[]): CalendarEvidence {
  const calendar = rows as EarningsRow[] & CalendarEvidence;
  const failures = [...new Set([calendar.providerUnavailable, ...rows.map(r => r.providerUnavailable)].filter((s): s is string => !!s))];
  const warnings = [...new Set([...(calendar.confirmationStoreWarnings ?? []), ...rows.flatMap(r => (r as EvidenceRow).confirmationStoreWarnings ?? [])])];
  return { ...(failures.length ? { providerUnavailable: failures.join("; ") } : {}), ...(warnings.length ? { confirmationStoreWarnings: warnings } : {}) };
}

export function isPendingEarnings(row: EarningsRow): boolean {
  if (row.issuerResult) return false;
  if (row.dateSource === "issuer" && row.providerDate?.reportDate !== row.reportDate) return true;
  return row.reportedEPS === undefined;
}

export function earningsView(symbol: string, rows: EarningsRow[], providerUnavailable?: string, dataDir?: string): EarningsRow[] {
  const stored = readConfirmations(symbol, dataDir);
  const confirmations = new Map(stored.confirmations.map((r) => [r.fiscal, r]));
  const coverage: CalendarEvidence = { ...(providerUnavailable ? { providerUnavailable } : {}), ...(stored.warnings.length ? { confirmationStoreWarnings: stored.warnings } : {}) };
  const all = [
    ...rows.filter(row => {
      const c = confirmations.get(row.fiscal);
      return !(c && c.reportDate !== row.reportDate && row.reportedEPS == null);
    }).map(row => ({ row, provider: row, confirmed: confirmations.get(row.fiscal)?.reportDate === row.reportDate ? confirmations.get(row.fiscal) : undefined })),
    ...stored.confirmations.filter(c => !rows.some(r => r.fiscal === c.fiscal && r.reportDate === c.reportDate))
      .map(c => ({ row: { fiscal: c.fiscal, reportDate: c.reportDate } as EarningsRow, provider: rows.find(r => r.fiscal === c.fiscal), confirmed: c })),
  ];
  const today = sessionClock(new Date().toISOString()).date;
  const calendar = all.map(({ row, provider, confirmed }): EvidenceRow => {
    const reportedEPS = row.reportedEPS ?? undefined;
    const estimatedEPS = row.estimatedEPS ?? undefined;
    const periodConfirmation = confirmations.get(row.fiscal);
    const result = confirmed ? issuerResult(confirmed) : undefined;
    const providerDate = provider ? { reportDate: provider.reportDate, reportTime: provider.reportTime, dateStatus: provider.reportedEPS == null ? "estimated" as const : "confirmed" as const } : null;
    const supersededEstimate = confirmed && provider && provider.reportedEPS == null && provider.reportDate !== confirmed.reportDate
      ? { fiscal: provider.fiscal, reportDate: provider.reportDate, reportTime: provider.reportTime, estimatedEPS: provider.estimatedEPS, currency: provider.currency, updated: provider.updated, fetchedAt: provider.fetchedAt }
      : undefined;
    const reportDate = confirmed?.reportDate ?? row.reportDate;
    const issuerTiming = confirmed ? confirmationTiming(confirmed) : undefined;
    // An unreadable issuer clock leaves the confirmed session (before open, after close) intact;
    // only the clock is flagged. With no confirmed session the time stays unknown.
    const clockUnresolved = issuerTiming?.status === "ambiguous" || issuerTiming?.status === "unresolved";
    const reportTime = confirmed?.reportTime ?? row.reportTime;
    // A shared release date can expose conflicting fiscal labels. A different
    // quarter on a different date is ordinary calendar coverage, not a dispute.
    const conflictingPeriods = !confirmed ? stored.confirmations.filter(c => c.reportDate === row.reportDate && c.fiscal !== row.fiscal).map(c => c.fiscal) : [];
    const providerDiscrepancy: EarningsRow["providerDiscrepancy"] = periodConfirmation && providerDate && providerDate.reportDate !== periodConfirmation.reportDate
      ? { status: "unresolved", kind: "date", issuerFiscalPeriods: [periodConfirmation.fiscal], note: supersededEstimate ? "The issuer has confirmed this fiscal period's release date. The provider's different-date estimate is superseded and retained only as discrepancy evidence." : "Provider and issuer report dates disagree for this fiscal period; the issuer date is current and the provider date is retained separately.", ...(supersededEstimate ? { supersededEstimate } : {}) }
      : conflictingPeriods.length
        ? { status: "unresolved", kind: "fiscal", issuerFiscalPeriods: conflictingPeriods, note: "Provider and issuer rows share a release date but use different fiscal periods. They remain separate; no equivalence between fiscal labels is assumed." }
        : undefined;
    const difference = reportedEPS !== undefined && estimatedEPS !== undefined ? reportedEPS - estimatedEPS : undefined;
    const pending = isPendingEarnings({ ...row, reportDate, dateSource: confirmed ? "issuer" : row.dateSource, providerDate, issuerResult: result }) && reportDate < today;
    return { ...row, reportDate, reportTime, ...(issuerTiming ? { issuerTiming } : {}), ...(clockUnresolved ? { issuerClock: "unresolved" as const } : {}), reportedEPS, estimatedEPS,
      dateStatus: confirmed || reportedEPS !== undefined ? "confirmed" : "estimated",
      dateSource: confirmed ? "issuer" : reportedEPS !== undefined ? "provider_historical" : "provider_projection",
      ...(confirmed ? { dateConfirmation: confirmed, providerDate } : {}),
      ...(providerDiscrepancy ? { providerDiscrepancy } : {}),
      ...(result ? { issuerResult: result } : {}),
      ...(confirmed?.guidance ? { guidance: confirmed.guidance } : {}),
      resultStatus: reportedEPS !== undefined ? "provider_result_available" : result ? "issuer_result_available" : pending ? "past_date_no_provider_result" : "scheduled",
      ...(pending ? { resultNote: "The report date has passed, but the provider has no result yet. This does not establish whether the issuer has released earnings; check its announcement or filing." } : {}),
      ...coverage,
      epsBasis: EARNINGS_EPS_BASIS, epsAccountingBasis: "unspecified", epsSource: "MarketData", epsSourceUrl: EARNINGS_PROVIDER_DOC,
      surpriseEPS: difference === undefined ? undefined : Math.round(difference * 10000) / 10000,
      surprisePct: difference !== undefined && estimatedEPS !== undefined && estimatedEPS !== 0 ? Math.round(difference / Math.abs(estimatedEPS) * 10000) / 100 : undefined,
      surpriseVerified: false, surpriseBasis: "provider EPS minus consensus; accounting bases not verified comparable",
      ...(reportedEPS !== undefined ? { surpriseWarning: result ? "Use issuerResult for the beat or miss; the data provider's figure is not the company's." : EARNINGS_SURPRISE_WARNING } : {}),
    };
  }).sort((a, b) => a.reportDate.localeCompare(b.reportDate));
  return Object.assign(calendar, coverage);
}

export function earningsDateEvidence(row: EarningsRow) {
  const issuerTiming = row.dateConfirmation ? confirmationTiming(row.dateConfirmation) : undefined;
  return { ...(issuerTiming ? { issuerTiming } : {}), date: row.reportDate, time: row.reportTime, fiscal: row.fiscal, dateStatus: row.dateStatus, dateSource: row.dateSource,
    ...earningsCoverage([row]),
    ...(row.dateConfirmation ? { sourceUrl: row.dateConfirmation.sourceUrl, recordedAt: row.dateConfirmation.recordedAt, providerDate: row.providerDate } : {}) };
}

export function beforeResults(rows: EarningsRow[], now = new Date().toISOString()) {
  const today = sessionClock(now).date;
  const next = rows.filter(r => isPendingEarnings(r) && r.reportDate >= today).sort((a, b) => a.reportDate.localeCompare(b.reportDate))[0];
  if (!next) return undefined;
  const daysLeft = Math.round((Date.parse(next.reportDate) - Date.parse(today)) / 864e5);
  if (!Number.isFinite(daysLeft) || daysLeft < 0 || daysLeft > 14) return undefined;
  return { date: next.reportDate, confirmed: next.dateStatus === "confirmed", daysLeft,
    note: "Before advising a sale or keeping a price-line sale before these results, set out growth, the guidance trend and what the results must show, and say whether the sale dodges the results or judges the company." };
}

export function earningsWindow(rows: EarningsRow[], expiry: string) {
  const today = sessionClock(new Date().toISOString()).date;
  const coverage = earningsCoverage(rows);
  const unreported = rows.filter((r) => isPendingEarnings(r));
  const events = unreported.filter((r) => r.reportDate >= today && r.reportDate <= expiry).map(earningsDateEvidence);
  const next = unreported.find((r) => r.reportDate >= today);
  return { spansEarnings: events.length > 0 ? true : coverage.providerUnavailable ? null : false,
    ...(coverage.providerUnavailable ? { earningsUnavailable: coverage.providerUnavailable } : {}),
    ...(coverage.confirmationStoreWarnings ? { confirmationStoreWarnings: coverage.confirmationStoreWarnings } : {}),
    earningsBeforeExpiry: events, nextEarnings: next ? earningsDateEvidence(next) : null,
    earningsPendingResults: unreported.filter((r) => r.reportDate < today).map((r) => ({ ...earningsDateEvidence(r), resultStatus: r.resultStatus, note: r.resultNote })),
    earningsWindowBasis: "Report dates from today's New York date through expiry, inclusive, using issuer confirmations when recorded; otherwise provider estimates. Same-day after-close reports may occur after option trading ends; assignment risk can remain." };
}

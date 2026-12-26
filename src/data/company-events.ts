// Company-made forced flow for holdings: the after-close watch reads each holding's SEC filings of the last 60 days,
// classifies them with the plain rules in src/calc/company-events.ts and saves the events beside the other forced-flow
// stores. Reads (forced_flow, whats_new) use the saved file only. The reader is injected so a replay or a test can
// serve saved filings without calling SEC.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { saveLevelJson } from "../level-watch";
import { savedSecFilerSymbols } from "./report-dates";
import { companyFilings, companyFor, filingUrl, secDocument, type FilingRef } from "./sec";
import { issuerHeadlines } from "../results-ir";
import { addCalendarDays, isCompanyEvent, UNDATED_SHOW_DAYS, type FlowEvent } from "../calc/forced-flow";
import {
  CANDIDATE_FORMS, classifyFiling, companyEvent, filingBody, formKind, headlineKind, isCandidate, mergeCompanyEvents, MERGER_REGISTRATION_FORMS,
} from "../calc/company-events";

export const COMPANY_EVENTS = "forced-flow-company-events.json";
export const COMPANY_LOOKBACK_DAYS = 60;
/** How far back a merger registration (S-4) still marks a pending deal as paid partly in new shares. */
const MERGER_REGISTRATION_DAYS = 400;

export type Headline = { title: string; date: string; url: string };
export type CompanyEventsReader = {
  company(symbol: string): Promise<{ cik: string; name: string } | undefined>;
  filings(cik: string, since: string, forms: string[]): Promise<FilingRef[]>;
  /** The filing's primary document as HTML. */
  document(url: string): Promise<string>;
  /** The company's own release headlines, where its investor-relations feed is reviewed. */
  headlines?(symbol: string): Promise<Headline[]>;
};
export const secCompanyReader = (signal: AbortSignal, headlines?: CompanyEventsReader["headlines"]): CompanyEventsReader => ({
  company: companyFor,
  // Refresh the filing list: an 8-K filed after the close is exactly what the watch exists to catch.
  filings: (cik, since, forms) => companyFilings(cik, since, forms, true, { signal }),
  document: async url => (await secDocument(url)).text,
  ...(headlines ? { headlines } : {}),
});

type Store = { version: 1; scannedAt?: string; events: FlowEvent[]; errors: string[] };
export function readCompanyEvents(root = config().dataDir): Store {
  const path = join(root, COMPANY_EVENTS);
  if (!existsSync(path)) return { version: 1, events: [], errors: [] };
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (s?.version !== 1 || !Array.isArray(s.events)) throw new Error("The company-event scan is unreadable.");
  return s;
}

const titleCase = (name: string) => name === name.toUpperCase() ? name.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()) : name;

/** Events for one company from its filings and headlines, as of `today`. */
export async function companyEventsFor(symbol: string, today: string, reader: CompanyEventsReader, signal?: AbortSignal, errors: string[] = []) {
  const company = await reader.company(symbol);
  if (!company) return [];
  const name = titleCase(company.name), since = addCalendarDays(today, -COMPANY_LOOKBACK_DAYS);
  const all = (await reader.filings(company.cik, addCalendarDays(today, -MERGER_REGISTRATION_DAYS), [...new Set([...CANDIDATE_FORMS, ...MERGER_REGISTRATION_FORMS])]))
    .filter(f => f.filed <= today);
  const mergerRegistered = all.some(f => MERGER_REGISTRATION_FORMS.includes(f.form));
  // Merger communications (425) repeat each other; the newest one says what the others said.
  const newest425 = all.filter(f => f.form === "425").sort((a, b) => b.filed.localeCompare(a.filed))[0]?.accession;
  const candidates = all.filter(f => f.filed >= since && isCandidate(f) && (f.form !== "425" || f.accession === newest425));
  const events: FlowEvent[] = [];
  for (const f of candidates.sort((a, b) => a.filed.localeCompare(b.filed))) {
    if (signal?.aborted) throw new Error("the run's time ran out");
    const url = filingUrl(company.cik, f);
    const found = formKind(f.form) ? classifyFiling(f, "")
      : classifyFiling(f, filingBody(await reader.document(url), f.form), mergerRegistered);
    for (const c of found) events.push(companyEvent(symbol, name, c, { filed: f.filed, url, status: "filing" }));
  }
  // A feed that fails costs only its headlines: the filings above still count.
  let headlines: Headline[] = [];
  try { headlines = (await reader.headlines?.(symbol)) ?? []; }
  catch (e) { errors.push(`${symbol} issuer feed: ${e instanceof Error ? e.message : "read failed"}`); }
  for (const h of headlines) {
    const kind = h.date >= since && h.date <= today ? headlineKind(h.title) : undefined;
    if (kind) events.push(companyEvent(symbol, name, { kind }, { filed: h.date, url: h.url, status: "issuer feed", title: h.title }));
  }
  return mergeCompanyEvents(events);
}

/** After-close refresh for every holding with SEC filings; funds and bitcoin have none and are skipped. Events still
 * ahead (or dated only by a filing of the last two weeks) are kept from the last run for names still held, so a
 * pending deal whose filing has left the 60-day window stays in the calendar. */
export async function scanCompanyEvents(signal: AbortSignal, today: string, root = config().dataDir,
  reader: CompanyEventsReader = secCompanyReader(signal, symbol => issuerHeadlines(symbol, signal)), holdings = savedSecFilerSymbols()) {
  // Loaded here, not at the top: the calendar read path (whats_new) needs none of the grading module.
  const { knownFund } = await import("../grade");
  const names = [...new Set(holdings.map(s => s.trim().toUpperCase()))].filter(s => s && !knownFund(s, root)).sort();
  const previous = readCompanyEvents(root), errors: string[] = [], found: FlowEvent[] = [];
  const recent = addCalendarDays(today, -UNDATED_SHOW_DAYS);
  const kept = previous.events.filter(e => e.symbol && names.includes(e.symbol) && (e.dateStated ? e.date >= today : e.date >= recent));
  for (const symbol of names) {
    if (signal.aborted) { errors.push(`Stopped at ${symbol}: the run's time ran out.`); break; }
    try { found.push(...await companyEventsFor(symbol, today, reader, signal, errors)); }
    catch (e) { errors.push(`${symbol}: ${e instanceof Error ? e.message : "filing read failed"}`); }
  }
  const events = mergeCompanyEvents([...kept, ...found]).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const store: Store = { version: 1, scannedAt: new Date().toISOString(), events, errors };
  saveLevelJson(root, COMPANY_EVENTS, store);
  return { scanned: names.length, events: events.length, errors };
}

/** Saved company events for the calendar; an unreadable store is reported, not fatal for the index dates. */
export function savedCompanyEvents(root = config().dataDir) {
  try { const s = readCompanyEvents(root); return { events: s.events.filter(isCompanyEvent), scannedAt: s.scannedAt, errors: s.errors }; }
  catch (e) { return { events: [], scannedAt: undefined, errors: [e instanceof Error ? e.message : "company-event scan unreadable"] }; }
}

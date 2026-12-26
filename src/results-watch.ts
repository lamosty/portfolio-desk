import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deskTimeZone, config } from "./config";
import { loadPlanSteps } from "./store-readers";
import { savedAccountBook } from "./data/account-book";
import { cachedEarnings, type EarningsRow } from "./data/marketdata";
import { earningsCoverage, isPendingEarnings } from "./data/earnings";
import { withCachedData } from "./data/access";
import { historyBars } from "./data/bars";
import { companyFor, secFetch } from "./data/sec";
import { parseNewsFeed, type FeedEntry } from "./data/news";
import { politeResponseRefusal, politeSourcePause, PoliteRefusal } from "./data/polite-http";
import { readIdeas } from "./store";
import { openIdeaMembership } from "./open-ideas";
import { candidateNames, resolveResultsReport } from "./results-prep";
import { saveLevelJson } from "./level-watch";
import { notifyResultsLead, notifyResultsNotice } from "./level-notify";
import { resultsIrEntries, resultsIrLink, resultsIrSources, resultsIrText, resultsIrWindow, type ResultsIrSource } from "./results-ir";

export type WatchName = { symbol: string; company: string; date: string; timing: string; dateSource: string; why: string[]; cik?: string; fiscal?: string };
type NameList = { date: string; builtOn: string; names: WatchName[]; warnings: string[]; calendarNames?: WatchName[] };
type ExtraName = Pick<WatchName, "symbol" | "date" | "company"> & { cik: string };
type ExtraNames = Record<string, string | ExtraName>;
type Delivery = "accepted" | "failed" | "uncertain";
type SavedRelease = { extract: string; texts: string[]; index: string };
type Found = { name: WatchName; filing: FeedEntry; saved?: SavedRelease; preparationFailures?: number; preparationError?: string; attempts: number; status: "preparing" | "ready" | Delivery;
  outcomes: { at: string; status: Delivery }[] };
type IrRelease = { name: WatchName; entry: FeedEntry; observedAt: string; attempts: number; status: "ready" | Delivery };
export type WatchState = { version: 1; filings: Record<string, Found>;
  sourceNotices?: Record<string, { at: string; status: Delivery }>;
  irReleases?: Record<string, IrRelease> };
const validSymbol = (s: string) => /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(s);
export const validResultsDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const addDay = (s: string, n: number) => new Date(Date.parse(s) + n * 864e5).toISOString().slice(0, 10);
export function resultsClock(now: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map(p => [p.type, p.value]));
  const minute = Number(p.hour) * 60 + Number(p.minute);
  return { date: `${p.year}-${p.month}-${p.day}`, minute,
    active: !["Sat", "Sun"].includes(p.weekday!) && minute >= 360 && minute < 1200 };
}
const loadJson = <T>(file: string, empty: T): T => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : empty;
export function readResultsExtra(root: string): ExtraNames {
  const extra = loadJson<ExtraNames>(join(root, "extra.json"), {});
  if (!extra || typeof extra !== "object" || Array.isArray(extra) || Object.entries(extra).some(([s, d]) => !validSymbol(s)
    || (typeof d === "string" ? !validResultsDate(d) : !d || d.symbol !== s || typeof d.date !== "string" || !validResultsDate(d.date)
      || typeof d.company !== "string" || !d.company || typeof d.cik !== "string" || !/^\d{1,10}$/.test(d.cik)))) throw new Error("Invalid results-watch extra list; retained unchanged.");
  return extra;
}
export async function changeResultsExtra(root: string, symbol: string, date?: string, company = companyFor) {
  symbol = symbol.toUpperCase();
  if (!validSymbol(symbol) || date !== undefined && !validResultsDate(date)) throw new Error("Invalid results-watch symbol or date.");
  const identity = date === undefined ? undefined : await company(symbol);
  if (date !== undefined && !identity) throw new Error("SEC issuer identity unavailable.");
  const extra = readResultsExtra(root);
  if (date === undefined) delete extra[symbol]; else extra[symbol] = { symbol, date, company: identity!.name, cik: identity!.cik };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  saveLevelJson(root, "extra.json", extra);
}

/** No broker connection: scope comes only from the last retained account read. */
async function resultsScope(date: string, warnings: string[]) {
  const cfg = config();
  let held = new Set<string>();
  const names = await withCachedData(async () => {
    const snapshot = savedAccountBook(warnings)?.account;
    if (!snapshot) warnings.push("No saved account reading or end-of-day statement: holding coverage is unavailable.");
    const plan = loadPlanSteps();
    if (plan.errors.length) warnings.push("Some Book plan steps could not be read.");
    held = new Set(candidateNames(snapshot, []).keys());
    return candidateNames(snapshot, plan.plan);
  });
  const benchmarkThrough = historyBars(cfg.benchmark).filter(b => b.date <= date).at(-1)?.date;
  // Each wake re-reads the lead's whole context, so background research alone must not trigger it.
  const { openIdeas } = openIdeaMembership(readIdeas(), date, benchmarkThrough, idea => idea.origin === "owner" || idea.source !== "background");
  const reasons = new Map<string, string[]>();
  for (const [symbol, exposure] of names) reasons.set(symbol, [
    ...(held.has(symbol) ? ["holding"] : []), ...(exposure.steps.length ? ["plan"] : []),
  ]);
  for (const symbol of openIdeas) if (validSymbol(symbol)) reasons.set(symbol, [...(reasons.get(symbol) ?? []), "open idea"]);
  return { names, reasons };
}

export async function buildResultsNames(date: string, signal: AbortSignal): Promise<Pick<NameList, "names" | "warnings">> {
  const warnings: string[] = [], cfg = config();
  const { names, reasons } = await resultsScope(date, warnings);
  const output: WatchName[] = [];
  for (const [symbol, why] of reasons) {
    signal.throwIfAborted();
    const report = await resolveResultsReport(symbol, [date, addDay(date, -1), addDay(date, 1)], names.get(symbol)?.steps ?? [], warnings);
    if (!report || Math.abs(Date.parse(report.date) - Date.parse(date)) > 864e5) continue;
    let company: Awaited<ReturnType<typeof companyFor>>;
    try { company = await companyFor(symbol); } catch { warnings.push(`${symbol}: SEC issuer lookup unavailable.`); }
    if (!company) warnings.push(`${symbol}: no SEC issuer identity; cannot poll this name.`);
    output.push({ symbol, company: company?.name ?? cfg.dailyPage?.instruments?.[symbol]?.name ?? symbol, ...report, why, cik: company?.cik });
  }
  return { names: output.sort((a, b) => a.symbol.localeCompare(b.symbol)), warnings };
}

export async function resultsConfirmationGaps(root: string, date: string, days = 30, signal: AbortSignal = new AbortController().signal,
  deps: { scope?: typeof resultsScope; calendar?: (symbol: string) => EarningsRow[] } = {}) {
  if (!validResultsDate(date) || !Number.isInteger(days) || days < 1 || days > 100) throw new Error("Use a valid results date and a horizon of 1 to 100 days.");
  const through = addDay(date, days), warnings: string[] = [];
  const { reasons } = await (deps.scope ?? resultsScope)(date, warnings);
  const extras = readResultsExtra(root);
  for (const symbol of Object.keys(extras)) reasons.set(symbol, [...new Set([...(reasons.get(symbol) ?? []), "added"])]);
  const missing: { symbol: string; date: string | null; fiscal?: string; why: string[]; status: "unconfirmed" | "no_cached_date" }[] = [];
  for (const [symbol, why] of reasons) {
    signal.throwIfAborted();
    let rows: EarningsRow[] = [];
    try { rows = (deps.calendar ?? cachedEarnings)(symbol); }
    catch { warnings.push(`${symbol}: cached earnings calendar unavailable.`); }
    const coverage = earningsCoverage(rows);
    warnings.push(...(coverage.confirmationStoreWarnings ?? []).map(w => `${symbol}: ${w}`));
    const future = rows.filter(r => r.reportDate >= date && isPendingEarnings(r));
    const extra = extras[symbol], extraDate = typeof extra === "string" ? extra : extra?.date;
    const events: { reportDate: string; fiscal?: string; dateSource?: EarningsRow["dateSource"] }[] = future.filter(r => r.reportDate <= through);
    if (extraDate && extraDate >= date && extraDate <= through && !events.some(r => r.reportDate === extraDate)
      && !rows.some(r => r.providerDiscrepancy?.supersededEstimate?.reportDate === extraDate)) {
      const confirmed = rows.find(r => r.dateSource === "issuer" && r.reportDate === extraDate);
      events.push({ reportDate: extraDate, ...(confirmed ? { dateSource: confirmed.dateSource, fiscal: confirmed.fiscal } : {}) });
    }
    // Match confirmation to the selected event, never to a later quarter. Same-
    // date conflicting fiscal rows remain unconfirmed rather than being joined.
    const next = events.sort((a, b) => a.reportDate.localeCompare(b.reportDate) || Number(a.dateSource === "issuer") - Number(b.dateSource === "issuer"))[0];
    if (next?.dateSource === "issuer") continue;
    const nextDate = next?.reportDate;
    if (!nextDate && (future.length || extraDate && extraDate >= date)) continue;
    missing.push({ symbol, date: nextDate ?? null, ...(next?.fiscal ? { fiscal: next.fiscal } : {}), why,
      status: nextDate ? "unconfirmed" : "no_cached_date" });
  }
  return { from: date, through, cacheOnly: true, missing: missing.sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999") || a.symbol.localeCompare(b.symbol)), warnings };
}
export async function saveResultsNames(root: string, date: string, signal: AbortSignal, build = buildResultsNames): Promise<NameList> {
  if (!validResultsDate(date)) throw new Error("Invalid results-watch date.");
  const result = { date, builtOn: resultsClock(Date.now()).date, ...await build(date, signal) };
  result.names = reconcileProviderWatches(result.names, result.warnings, signal);
  // Keep the calendar base so removing an addition can restore it. The visible
  // snapshot includes extras; the poller also re-merges them on every run.
  const merged = await mergeResultsExtra(root, date, result.names, result.warnings, signal);
  signal.throwIfAborted();
  const folder = join(root, date);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const saved = { ...result, names: merged, calendarNames: result.names };
  saveLevelJson(folder, "names.json", saved);
  return saved;
}
async function mergeResultsExtra(root: string, date: string, base: WatchName[], warnings: string[], signal: AbortSignal, company = companyFor) {
  const names = new Map(base.map(n => [n.symbol, n]));
  for (const [symbol, extra] of Object.entries(readResultsExtra(root))) {
    const addedDate = typeof extra === "string" ? extra : extra.date;
    if (Math.abs(Date.parse(addedDate) - Date.parse(date)) > 864e5) continue;
    signal.throwIfAborted();
    let identity = typeof extra === "string" ? undefined : { name: extra.company, cik: extra.cik };
    if (typeof extra === "string") {
      try { identity = await company(symbol); }
      catch { warnings.push(`${symbol}: SEC issuer lookup unavailable.`); }
    }
    if (!identity) warnings.push(`${symbol}: no SEC issuer identity; cannot poll this name through SEC.`);
    const prior = names.get(symbol), sameDate = prior?.date === addedDate;
    names.set(symbol, { symbol, company: identity?.name ?? prior?.company ?? symbol, cik: identity?.cik ?? prior?.cik,
      date: addedDate, timing: sameDate ? prior.timing : "unknown", dateSource: sameDate ? prior.dateSource : "added", ...(sameDate && prior.fiscal ? { fiscal: prior.fiscal } : {}),
      why: [...new Set([...(prior?.why ?? []), "added"])] });
  }
  return [...names.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}
function reconcileProviderWatches(names: WatchName[], warnings: string[], signal: AbortSignal, retained: WatchName[] = []): WatchName[] {
  const output: WatchName[] = [];
  for (const name of names) {
    signal.throwIfAborted();
    if (name.dateSource !== "provider estimate" || name.why.includes("added")) { output.push(name); continue; }
    try {
      const rows = cachedEarnings(name.symbol);
      let fiscal = name.fiscal;
      if (!fiscal) {
        const matches = new Set([
          ...rows.filter(r => r.reportDate === name.date || r.providerDate?.reportDate === name.date).map(r => r.fiscal),
          ...retained.filter(n => n.symbol === name.symbol && n.date === name.date && n.fiscal).map(n => n.fiscal!),
        ]);
        if (matches.size === 1) fiscal = [...matches][0];
      }
      if (!fiscal || !/^\d{4}Q[1-4]$/.test(fiscal)) {
        warnings.push(`${name.symbol}: provider watch skipped because its fiscal quarter cannot be identified from saved or current calendar evidence; rebuild the list to restore coverage.`);
        continue;
      }
      if (rows.some(r => r.fiscal === fiscal && r.dateSource === "issuer" && r.reportDate !== name.date)) continue;
      output.push({ ...name, fiscal });
    } catch {
      warnings.push(`${name.symbol}: provider watch skipped because its local earnings cache could not be read; other watches continue.`);
    }
  }
  return output;
}
/** Polling only reads retained lists; a slow calendar build has its own command and lock. */
export async function resultsNames(root: string, date: string, signal: AbortSignal, options: { fallback?: boolean; company?: typeof companyFor } = {}): Promise<NameList & { available: boolean; errors: string[] }> {
  if (!validResultsDate(date)) throw new Error("Invalid results-watch date.");
  let stored = loadJson<NameList | undefined>(join(root, date, "names.json"), undefined);
  const errors: string[] = [];
  if (!stored && options.fallback) {
    const yesterday = addDay(date, -1);
    stored = loadJson<NameList | undefined>(join(root, yesterday, "names.json"), undefined);
    if (stored) errors.push(`Today's results list is not built yet; using ${yesterday}'s list.`);
    else errors.push(`No results list has been built for ${date} or ${yesterday}; watching manual additions only.`);
  }
  const warnings = [...(stored?.warnings ?? [`No results list has been built for ${date}.`])];
  const merged = await mergeResultsExtra(root, date, stored?.calendarNames ?? stored?.names ?? [], warnings, signal, options.company);
  const coverageWarnings: string[] = [];
  const names = reconcileProviderWatches(merged, coverageWarnings, signal, [...(stored?.calendarNames ?? []), ...(stored?.names ?? [])]);
  warnings.push(...coverageWarnings); errors.push(...coverageWarnings);
  return { date, builtOn: stored?.builtOn ?? "", names, warnings, available: !!stored || names.length > 0, errors };
}
export function formatResultsNames(list: Pick<NameList, "date" | "names" | "warnings">) {
  return [`Results watch for ${list.date} (New York; results date within one day).`,
    ...list.names.map(n => `${n.symbol} | ${n.date} | ${n.timing} | ${n.dateSource} | ${n.why.join(", ")}${n.cik ? "" : " | SEC identity unavailable"}`),
    ...list.warnings.map(w => `Warning: ${w}`)].join("\n");
}

type SecText = (url: string, signal: AbortSignal) => Promise<string>;
export const resultsSecText: SecText = async (url, signal) => {
  const r = await secFetch(url, { signal, deadline: Date.now() + 30_000, claim() {}, publicIdentityOnly: true });
  const refusal = politeResponseRefusal(r);
  if (refusal) throw refusal;
  if (!r.ok) { void r.body?.cancel().catch(() => {}); throw new Error(`SEC results source unavailable (HTTP ${r.status}).`); }
  return r.text();
};
const atomUrl = (cik: string, form: string) => `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=${form}&owner=include&count=10&output=atom`;
const submissionsUrl = (cik: string) => `https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`;
/** The issuer's latest 8-K or 6-K filings (amendments included) from its data.sec.gov submissions file, shaped
 * like the Atom feed's entries. Its acceptanceDateTime is UTC: the feed's 16:26:04-04:00 is the file's 20:26:04Z. */
export function submissionEntries(json: string, cik: string, form: "8-K" | "6-K"): FeedEntry[] {
  const recent = (JSON.parse(json) as { filings?: { recent?: Record<string, unknown> } }).filings?.recent ?? {};
  const list = (key: string) => Array.isArray(recent[key]) ? recent[key] as unknown[] : [];
  const forms = list("form"), accessions = list("accessionNumber"), accepted = list("acceptanceDateTime"), items = list("items");
  return forms.flatMap((f, i): FeedEntry[] => {
    const accession = accessions[i], at = accepted[i], listed = items[i];
    if (typeof f !== "string" || f !== form && f !== `${form}/A` || typeof accession !== "string" || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) return [];
    const time = typeof at === "string" && at.endsWith("Z") ? Date.parse(at) : NaN;
    return [{ headline: `${f} - ${form === "8-K" ? "Current report" : "Report of foreign issuer"}`, link: indexUrl(cik, accession, "-index.htm"),
      publishedAt: Number.isFinite(time) ? new Date(time).toISOString() : null, issuer: "", tickers: [], form: f, accession,
      items: typeof listed === "string" ? listed.split(",").map(s => s.trim()).filter(Boolean) : [] }];
  }).slice(0, 10);
}
// The browse-edgar Atom feed failed for minutes at a time while data.sec.gov answered (HTTP 400 with an
// empty body). A failed feed read falls back to the submissions file, which lists the same filings. A refusal pauses all of SEC and is not retried here.
async function secFilings(cik: string, form: "8-K" | "6-K", signal: AbortSignal, read: SecText) {
  try { return parseNewsFeed(await read(atomUrl(cik, form), signal)).entries; }
  catch (error) {
    if (error instanceof PoliteRefusal || signal.aborted) throw error;
    return submissionEntries(await read(submissionsUrl(cik), signal), cik, form);
  }
}
export function resultsHit(entries: FeedEntry[], date: string, now: number, seen: Set<string>, probe = false) {
  return entries.filter(e => e.accession && /^\d{10}-\d{2}-\d{6}$/.test(e.accession) && !seen.has(e.accession) && e.publishedAt
    && (probe || Date.parse(e.publishedAt) <= now && now - Date.parse(e.publishedAt) <= 864e5)
    && (e.form === "8-K" && e.items.includes("2.02") || !probe && e.form === "6-K" && resultsClock(Date.parse(e.publishedAt!)).date === date))
    .sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!))[0];
}
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", hellip: "…", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥", cent: "¢", minus: "−", times: "×", divide: "÷", le: "≤", ge: "≥", deg: "°" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key: string) => {
  if (!key.startsWith("#")) return entities[key] ?? all;
  const code = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
});
const inlineText = (s: string) => decode(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
export function resultsPlainText(html: string) {
  return decode(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi, (_all, row: string) => "\n" + [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi)].map(c => c[1]!.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()).join(" | ") + "\n")
    .replace(/<br\b[^>]*\/?\s*>|<\/?(?:p|div|li|h[1-6]|table)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, ""))
    .split(/\r?\n/).map(s => s.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}
// SEC's index.json names the filing index <accession>-index.html. Try the
// -index.htm alias only when the canonical .html page is missing; the aliases are not interchangeable for every filing.
const indexUrl = (cik: string, accession: string, suffix = "-index.html") => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${accession}${suffix}`;
async function readIndex(cik: string, accession: string, signal: AbortSignal, read: SecText) {
  const index = indexUrl(cik, accession);
  try { return { index, html: await read(index, signal) }; } catch (error) {
    if (!(error instanceof Error && error.message === "SEC results source unavailable (HTTP 404).")) throw error;
    const alias = indexUrl(cik, accession, "-index.htm");
    return { index: alias, html: await read(alias, signal) };
  }
}
export function resultsExhibits(html: string, index: string) {
  const base = new URL(".", index).href, out: { type: string; url: string }[] = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = [...row[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi)];
    const type = cells.map(c => inlineText(c[1]!)).find(c => /^EX-99\.\d+$/i.test(c));
    const href = row[1]!.match(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!type || !href) continue;
    const url = new URL(decode(href), index);
    if (!url.href.startsWith(base) || url.username || url.password || url.search || url.hash ) continue;
    if (!out.some(e => e.url === url.href)) out.push({ type: type.toUpperCase(), url: url.href });
  }
  return out;
}
function localTime(at: string, zone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(Date.parse(at));
}
export async function saveResultsRelease(name: WatchName, filing: FeedEntry, folder: string, signal: AbortSignal, read: SecText = resultsSecText): Promise<SavedRelease> {
  if (!name.cik || !/^\d{1,10}$/.test(name.cik) || !filing.accession || !/^\d{10}-\d{2}-\d{6}$/.test(filing.accession) || !filing.publishedAt) throw new Error("Missing SEC results identity.");
  folder = resolve(folder);
  const { index, html } = await readIndex(name.cik, filing.accession, signal, read), exhibits = resultsExhibits(html, index);
  if (!exhibits.length) throw new Error("No EX-99 release exhibits available yet.");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const texts: string[] = [], releases: { type: string; url: string; text: string; html: string }[] = [];
  for (const [i, exhibit] of exhibits.entries()) {
    signal.throwIfAborted();
    const body = await read(exhibit.url, signal), text = resultsPlainText(body), file = `${exhibit.type}-${i + 1}`;
    writeFileSync(join(folder, `${file}.html`), body, { mode: 0o600 });
    const path = join(folder, `${file}.txt`); writeFileSync(path, text, { mode: 0o600 }); texts.push(path);
    releases.push({ ...exhibit, text, html: body });
  }
  const all = releases.flatMap(e => e.text.split("\n").filter(Boolean).map(line => ({ exhibit: e.type, line })));
  const matched = (pattern: RegExp) => {
    const seen = new Set<string>();
    return all.filter(({ line }) => { if (!pattern.test(line) || seen.has(line.slice(0, 400))) return false; seen.add(line.slice(0, 400)); return true; }).slice(0, 15)
      .map(({ exhibit, line }) => ({ exhibit, line: line.slice(0, 400) }));
  };
  const bullets = (rows: ReturnType<typeof matched>) => rows.length ? rows.map(r => `- [${r.exhibit}] ${r.line}`).join("\n") : "No matching lines found.";
  const revenue = matched(/\brevenues?\b/i), perShare = matched(/\bper[ -]share\b|\bEPS\b/i), outlook = matched(/\boutlook\b|\bguidance\b|\bexpects?\b|\bfourth[ -]quarter\b|\bfull[ -]year\b|\bnext[ -]quarter\b|\bQ[1-4]\b.*\b(?:forecast|outlook)\b/i);
  const isAdjusted = (line: string) => /non[ -]?GAAP|adjusted/i.test(line);
  const isReported = (line: string) => /\bGAAP\b|\breported\b/i.test(line.replace(/non[ -]?GAAP/gi, ""));
  const adjusted = perShare.filter(r => isAdjusted(r.line) && !isReported(r.line));
  const reported = perShare.filter(r => isReported(r.line) && !isAdjusted(r.line));
  const unspecified = perShare.filter(r => !adjusted.includes(r) && !reported.includes(r));
  const headline = all.find(r => /(?:reports|announces)\b|financial results|quarter.*results/i.test(r.line))?.line.slice(0, 400)
    ?? inlineText(releases[0]!.html.match(/<(?:h1|title)\b[^>]*>([\s\S]*?)<\/(?:h1|title)>/i)?.[1] ?? "Headline not identified.");
  const extract = join(folder, "extract.md");
  writeFileSync(extract, [`These are matched lines from the exhibits, not checked figures.`, "", `# ${name.company} (${name.symbol})`, "",
    `${filing.form}; items ${filing.items.join(", ") || "not stated"}.`, ...(filing.form === "6-K" ? ["6-K on results day; release relevance unverified."] : []),
    `Accepted ${localTime(filing.publishedAt, "America/New_York")} New York; ${localTime(filing.publishedAt, deskTimeZone())} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}.`, "",
    `[SEC filing index](${index})`, ...releases.map(e => `[${e.type}](${e.url})`), "", `Release headline: ${headline}`, "", "## Revenue", bullets(revenue), "",
    "## Per-share", "### Reported (GAAP)", bullets(reported), "", "### Adjusted (non-GAAP)", bullets(adjusted), "", "### Basis not stated or mixed", bullets(unspecified), "",
    "## Guidance and outlook", bullets(outlook), ""].join("\n"), { mode: 0o600 });
  return { extract, texts, index };
}
function preparationFailureReason(error: unknown): string {
  if (error instanceof Error && error.message === "No EX-99 release exhibits available yet.") return "the filing index has no EX-99 release exhibits yet";
  if (error instanceof PoliteRefusal) return "SEC access is paused after a source refusal";
  const status = error instanceof Error ? error.message.match(/^SEC results source unavailable \(HTTP (\d{3})\)\.$/)?.[1] : undefined;
  if (status) return `a SEC release request failed with HTTP ${status}`;
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return "a SEC release request timed out or was interrupted";
  // Do not forward arbitrary provider/OS exceptions, which can contain private data.
  return "the filing index or an exhibit could not be read or saved";
}
export function readResultsWatchState(root: string): WatchState {
  const state = loadJson<WatchState>(join(root, "state.json"), { version: 1, filings: {} });
  if (state.version !== 1 || !state.filings || typeof state.filings !== "object" || Array.isArray(state.filings)) throw new Error("Invalid results-watch state; retained unchanged.");
  for (const [key, f] of Object.entries(state.filings)) {
    if (!/^\d{10}-\d{2}-\d{6}$/.test(key) || key !== f?.filing?.accession || !validSymbol(f.name?.symbol ?? "") || !validResultsDate(f.name?.date ?? "")
      || !["preparing", "ready", "accepted", "failed", "uncertain"].includes(f.status) || !Number.isInteger(f.attempts) || f.attempts < 0 || f.attempts > 5 || !Array.isArray(f.outcomes)
      || f.preparationFailures !== undefined && (!Number.isInteger(f.preparationFailures) || f.preparationFailures < 0 || f.preparationFailures > 3)
      || f.preparationError !== undefined && (typeof f.preparationError !== "string" || f.preparationError.length > 300)) throw new Error("Invalid results-watch filing; retained unchanged.");
  }
  for (const rows of [state.sourceNotices, state.irReleases]) if (rows !== undefined && (!rows || typeof rows !== "object" || Array.isArray(rows)))
    throw new Error("Invalid results-watch notice state; retained unchanged.");
  for (const [key, n] of Object.entries(state.sourceNotices ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}:/.test(key) || !n || !["accepted", "failed", "uncertain"].includes(n.status) || !Number.isFinite(Date.parse(n.at)))
      throw new Error("Invalid results-watch source notice; retained unchanged.");
  }
  for (const [key, r] of Object.entries(state.irReleases ?? {})) {
    if (!r || key !== `${r.name?.symbol}:${r.name?.date}` || !validSymbol(r.name.symbol) || !validResultsDate(r.name.date)
      || !["ready", "accepted", "failed", "uncertain"].includes(r.status) || !Number.isInteger(r.attempts) || r.attempts < 0 || r.attempts > 5
      || typeof r.entry?.headline !== "string" || !resultsIrLink(r.name.symbol, r.entry?.link ?? "")
      || !Number.isFinite(Date.parse(r.entry.publishedAt ?? "")) || !Number.isFinite(Date.parse(r.observedAt)))
      throw new Error("Invalid results-watch IR release; retained unchanged.");
  }
  return state;
}
// A notice about a held name asks for a results verdict, which is the lead's job; every other
// results notice goes to the notice link. A name added by hand counts with the holdings: an
// addition the calendar did not list carries no other reason, even when the name is held.
// A saved name without a `why` array counts as not held.
function resultsLinkFor(input: { lead: string; noticeLink?: string }, names: (WatchName | undefined)[]): string {
  return names.some(n => Array.isArray(n?.why) && (n.why.includes("holding") || n.why.includes("added"))) ? input.lead : input.noticeLink ?? input.lead;
}
export async function runResultsWatch(input: { root: string; now: number; signal: AbortSignal; lead: string; noticeLink?: string;
  names?: (date: string) => Promise<WatchName[]>; read?: SecText; irRead?: SecText;
  pause?: (host: string, now: number) => { until: number } | undefined;
  sendNotice?: (link: string, text: string, signal: AbortSignal) => Promise<Delivery>;
  send?: (link: string, text: string, signal: AbortSignal, releaseSaved: boolean) => Promise<Delivery> }) {
  const clock = resultsClock(input.now), errors: string[] = [];
  if (!clock.active) return { active: false, errors, found: 0 };
  const { root, signal } = input, read = input.read ?? resultsSecText, send = input.send ?? ((link, text, signal, releaseSaved) => notifyResultsLead(link, text, signal, undefined, releaseSaved));
  const notice = input.sendNotice ?? ((link, text, signal) => notifyResultsNotice(link, text, signal));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const state = readResultsWatchState(root), save = () => saveLevelJson(root, "state.json", state);
  const list = input.names ? undefined : await resultsNames(root, clock.date, signal, { fallback: true });
  if (list) errors.push(...list.errors);
  // Manual additions are sufficient even when a calendar build failed.
  if (list && !list.available) return { active: true, found: Object.keys(state.filings).length, errors };
  const names = list ? list.names : await input.names!(clock.date);
  const eligible = names.filter(n => validResultsDate(n.date) && Math.abs(Date.parse(n.date) - Date.parse(clock.date)) <= 864e5);
  const due = eligible.filter(n => n.date === clock.date);
  const sourceProblem = async (source: string, affected: WatchName[], until?: number) => {
    if (!affected.length) return;
    const key = `${clock.date}:${source}`;
    if (state.sourceNotices?.[key]) return;
    signal.throwIfAborted();
    const text = `${source} is ${until ? "paused" : "failing"}. Pause ends: ${until ? `${localTime(new Date(until).toISOString(), deskTimeZone())} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}` : "unknown; no retry time supplied"}. Affected results names: ${[...new Set(affected.map(n => n.symbol))].join(", ")}. Check coverage and the issuer release links in this conversation.`;
    // One dispatch per source per reporting day, including an uncertain result.
    (state.sourceNotices ??= {})[key] = { at: new Date(input.now).toISOString(), status: "uncertain" }; save();
    try { state.sourceNotices[key]!.status = await notice(resultsLinkFor(input, affected), text, signal); } catch { /* May already be queued. */ }
    save();
  };
  const pause = input.pause ?? politeSourcePause;
  let secUnavailable = false;
  for (const [host, source] of [["sec.gov", "SEC EDGAR"], ["www.globenewswire.com", "GlobeNewswire"]] as const) {
    try {
      const paused = pause(host, input.now);
      if (paused) {
        if (source === "SEC EDGAR") secUnavailable = true;
        await sourceProblem(source, due, paused.until);
      }
    } catch { if (source === "SEC EDGAR") secUnavailable = true; await sourceProblem(source, due); }
  }
  const irFor = (n: WatchName) => state.irReleases?.[`${n.symbol}:${n.date}`];
  for (const name of names) {
    signal.throwIfAborted();
    if (!name.cik || !/^\d{1,10}$/.test(name.cik) || !validResultsDate(name.date) || Math.abs(Date.parse(name.date) - Date.parse(clock.date)) > 864e5
      || secUnavailable || irFor(name) || Object.values(state.filings).some(f => f.name.symbol === name.symbol && f.name.date === name.date)) continue;
    try {
      const entries = await secFilings(name.cik, "8-K", signal, read);
      let hit = resultsHit(entries, name.date, input.now, new Set(Object.keys(state.filings)));
      // Domestic filers have 8-K entries even when none is a results filing.
      // Only an empty 8-K history needs the explicitly unverified 6-K fallback.
      if (!hit && !entries.some(e => /^8-K(?:\/A)?$/.test(e.form ?? ""))) {
        hit = resultsHit(await secFilings(name.cik, "6-K", signal, read), name.date, input.now, new Set(Object.keys(state.filings)));
      }
      if (!hit) continue;
      state.filings[hit.accession!] = { name, filing: hit, preparationFailures: 0, attempts: 0, status: "preparing", outcomes: [] }; save();
    } catch (error) {
      errors.push(`${name.symbol}: SEC results feed unavailable.`); secUnavailable = true;
      await sourceProblem("SEC EDGAR", due, error instanceof PoliteRefusal ? error.retryAt : undefined);
    }
  }
  // Issuer detection precedes potentially slow pending exhibit downloads.
  let irSources: Record<string, ResultsIrSource> = {};
  try { irSources = resultsIrSources(); } catch (error) { errors.push((error as Error).message); }
  for (const name of eligible) {
    signal.throwIfAborted();
    const source = irSources[name.symbol], key = `${name.symbol}:${name.date}`;
    if (!source || !resultsIrWindow(name, clock)) continue;
    const sec = Object.values(state.filings).find(f => f.name.symbol === name.symbol && f.name.date === name.date);
    if (sec?.saved || sec && ["accepted", "uncertain"].includes(sec.status)) continue;
    // A fresh filing gets the normal EX-99 path first. An earlier failed
    // preparation or a paused SEC can use IR without waiting on other filings.
    if (sec && !secUnavailable && !(sec.preparationFailures ?? 0)) continue;
    let found = irFor(name);
    if (!found) {
      try {
        // Exactly one issuer metadata request per name per poll, never a second
        // request to retrieve the release body or a JavaScript API.
        const entries = resultsIrEntries(name.symbol, await (input.irRead ?? resultsIrText)(source.url, signal), irSources);
        const hit = entries.filter(e => e.publishedAt && Date.parse(e.publishedAt) <= input.now && resultsClock(Date.parse(e.publishedAt)).date === name.date)
          .sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!))[0];
        if (!hit) continue;
        found = { name, entry: hit, observedAt: new Date(input.now).toISOString(), attempts: 0, status: "ready" };
        (state.irReleases ??= {})[key] = found; save();
      } catch (error) {
        errors.push(`${name.symbol}: investor-relations results source unavailable.`);
        await sourceProblem(`${name.symbol} investor relations`, [name], error instanceof PoliteRefusal ? error.retryAt : undefined);
        continue;
      }
    }
    if (["accepted", "uncertain"].includes(found.status) || found.attempts >= 5) continue;
    const text = `${name.company} (${name.symbol}) published its results release: ${found.entry.headline}. Published ${localTime(found.entry.publishedAt!, "America/New_York")} New York; ${localTime(found.entry.publishedAt!, deskTimeZone())} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}.\nIssuer release: ${found.entry.link}\nDetected on the official investor-relations ${source.format === "rss" ? "press-release RSS" : "press-release page"}: ${source.url}. Only the listing metadata is retained; read the linked release and write the verdict here.`;
    found.status = "uncertain"; found.attempts++; save();
    try { found.status = await notice(resultsLinkFor(input, [found.name]), text, signal); } catch { /* Preserve uncertainty across crashes. */ }
    save();
  }
  for (const found of Object.values(state.filings)) {
    signal.throwIfAborted();
    if (["accepted", "uncertain"].includes(found.status) || found.attempts >= 5) continue;
    if (["accepted", "uncertain"].includes(irFor(found.name)?.status ?? "")) continue;
    try {
      if (!found.saved && (found.preparationFailures ?? 0) < 3) {
        const folder = join(root, clock.date, `${found.name.symbol}-${found.filing.accession}`);
        try { found.saved = await saveResultsRelease(found.name, found.filing, folder, signal, read); }
        catch (error) {
          found.preparationFailures = (found.preparationFailures ?? 0) + 1;
          found.preparationError = preparationFailureReason(error); save();
          errors.push(`${found.name.symbol}: release preparation failed (${found.preparationFailures} of 3).`);
          if (!(error instanceof Error && error.message === "No EX-99 release exhibits available yet."))
            await sourceProblem("SEC EDGAR", due, error instanceof PoliteRefusal ? error.retryAt : undefined);
          if (found.preparationFailures < 3) continue;
        }
        if (found.saved) { found.status = "ready"; save(); }
      }
      // Three failed runs are enough: wake the lead with the filing itself,
      // then use normal delivery retries without reading the release again.
      const f = found.filing, saved = found.saved;
      const release = saved ? `Extract: ${saved.extract}. Full text: ${saved.texts.join(", ")}. SEC: ${saved.index}.`
        : `SEC: ${indexUrl(found.name.cik!, f.accession!)}.\nThe release could not be saved because ${found.preparationError ?? "the filing index or an exhibit could not be read or saved"}.`;
      const text = `${found.name.company} (${found.name.symbol}) filed its ${f.form === "8-K" ? "results 8-K" : "6-K on results day; release relevance unverified"} (items ${f.items.join(", ") || "not stated"}), accepted ${localTime(f.publishedAt!, "America/New_York")} New York, ${localTime(f.publishedAt!, deskTimeZone())} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}. ${release}`;
      signal.throwIfAborted();
      // Persist uncertainty before the external effect. A crash after dispatch
      // must never replay a possibly accepted filing on the next invocation.
      found.status = "uncertain"; found.attempts++; found.outcomes.push({ at: new Date(input.now).toISOString(), status: "uncertain" }); save();
      let outcome: Delivery;
      try { outcome = await send(resultsLinkFor(input, [found.name]), text, signal, !!saved); } catch { outcome = "uncertain"; }
      found.status = outcome; found.outcomes[found.outcomes.length - 1]!.status = outcome; save();
    } catch { errors.push(`${found.name.symbol}: release preparation or delivery state could not be saved.`); }
  }
  return { active: true, found: Object.keys(state.filings).length, errors };
}
export async function probeResults(symbol: string, folder: string, signal: AbortSignal, deps = { company: companyFor, read: resultsSecText }) {
  symbol = symbol.toUpperCase(); if (!validSymbol(symbol)) throw new Error("Invalid results-watch symbol.");
  const company = await deps.company(symbol);
  if (!company) throw new Error("SEC issuer identity unavailable.");
  const filing = resultsHit(await secFilings(company.cik, "8-K", signal, deps.read), "", Date.now(), new Set(), true);
  if (!filing) throw new Error("No results 8-K with item 2.02 in the latest SEC feed.");
  return saveResultsRelease({ symbol, company: company.name, cik: company.cik, date: resultsClock(Date.parse(filing.publishedAt!)).date, timing: "unknown", dateSource: "SEC filing", why: ["probe"] }, filing, folder, signal, deps.read);
}

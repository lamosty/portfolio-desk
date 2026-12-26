// Forced-flow calendar data: which names are covered, the SEC prospectus scan for lock-up tables and new listings, and
// the store of index notices the lead or newswatch recorded. Reads (forced_flow, whats_new) use saved files only;
// only the after-close watch calls SEC.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { saveLevelJson } from "../level-watch";
import { readIdeas } from "../store";
import { savedHoldingSymbols } from "./report-dates";
import { watchlistSymbols } from "./watchlist";
import { companyFilings, companyFor, filingUrl, secFetch } from "./sec";
import { savedCompanyEvents } from "./company-events";
import {
  addCalendarDays, fastEntryEvent, flowCalendar, listingExchange, lockupEvents, millionsText, nextTradingDay, isTradingDay, parseLockupTable,
  previousTradingDay, prospectusText, ruleEvents, simpleLockupDays, type FlowEvent, type LockupRow, type Role,
} from "../calc/forced-flow";

const NOTICES = "forced-flow-notices.json", LISTINGS = "forced-flow-listings.json";
export const nyToday = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
export const FORCED_FLOW_GAPS = [
  "Index notices: Nasdaq's and S&P's own releases cannot be read automatically from this host (GlobeNewswire refuses it, PR Newswire's terms exclude it, Nasdaq's methodology PDF refuses automated reads). Rule dates are computed; announced additions and removals enter through forced_flow's add with their source link.",
  "New listings are scanned for holdings, Favorites, names with a desk idea in the last 60 days and recorded notices; log an idea or add a notice to cover another name.",
  "Company-made events (mergers paid in new shares, share sales, convertibles, bridge loans to be repaid with shares, spin-offs, sales by existing holders) are read from holdings' SEC filings of the last 60 days and their reviewed investor-relations feeds, by plain word rules; a deal whose only filings are older appears only if an earlier scan saw it, and Favorites are not scanned.",
];

// ---- Recorded index notices ----

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const flowNoticeInput = z.object({
  symbol: z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z][A-Z0-9.-]{0,9}$/)),
  company: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(["index_add", "index_remove", "fast_entry"]),
  index: z.enum(["Nasdaq-100", "S&P 500"]),
  effective: day.describe("The first trading day the change is in the index (it takes effect before that day's open)."),
  announce: day.optional(), rank: day.optional(),
  status: z.enum(["reported", "confirmed"]).describe("confirmed only from the index provider's own notice; reported for press accounts."),
  source: z.string().url().max(500), note: z.string().trim().max(500).optional(),
}).strict();
const storedNotice = flowNoticeInput.extend({ addedAt: z.string() });
type StoredNotice = z.infer<typeof storedNotice>;
const noticeFile = z.object({ version: z.literal(1), notices: z.array(storedNotice) });

function readNotices(root = config().dataDir): StoredNotice[] {
  const path = join(root, NOTICES);
  if (!existsSync(path)) return [];
  const parsed = noticeFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error("The forced-flow notice store is unreadable.");
  return parsed.data.notices;
}
const noticeId = (n: Pick<StoredNotice, "kind" | "index" | "symbol">) => `${n.kind}:${n.index}:${n.symbol}`;

/** Records or replaces one index notice; a later notice for the same name, index and kind replaces the earlier one. */
export function recordFlowNotice(input: z.input<typeof flowNoticeInput>, root = config().dataDir, now = new Date().toISOString()) {
  const n = flowNoticeInput.parse(input);
  if (!isTradingDay(n.effective)) throw new Error(`${n.effective} is not a US trading day; give the first trading day the change is in effect.`);
  const notices = readNotices(root).filter(x => noticeId(x) !== noticeId(n));
  const saved: StoredNotice = { ...n, addedAt: now };
  saveLevelJson(root, NOTICES, { version: 1, notices: [...notices, saved] });
  return noticeEvent(saved);
}

function noticeEvent(n: StoredNotice): FlowEvent {
  const adding = n.kind !== "index_remove";
  return { id: noticeId(n), kind: n.kind, symbol: n.symbol, company: n.company, index: n.index, date: previousTradingDay(n.effective), effective: n.effective,
    ...(n.announce ? { announce: n.announce } : {}), ...(n.rank ? { rank: n.rank } : {}), status: n.status, source: n.source,
    label: n.kind === "fast_entry" ? `${n.index} fast entry` : `${n.index} ${adding ? "addition" : "removal"}`,
    who: `Funds tracking the ${n.index} must ${adding ? "buy" : "sell"} at this close${n.status === "reported" ? " if the index provider confirms it" : ""}.`,
    ...(n.note ? { note: n.note } : {}) };
}

// ---- Prospectus scan ----

export type Listing = { symbol: string; company: string; cik: string; form: string; accession: string; filed: string; url: string;
  ipo: boolean; exchange?: "Nasdaq" | "NYSE"; listed: string; rows: LockupRow[]; simpleDays?: number; scannedAt: string };
type ListingStore = { version: 1; scannedAt?: string; listings: Record<string, Listing>; errors: string[] };
function readListings(root = config().dataDir): ListingStore {
  const path = join(root, LISTINGS);
  if (!existsSync(path)) return { version: 1, listings: {}, errors: [] };
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (s?.version !== 1 || typeof s.listings !== "object") throw new Error("The forced-flow listing scan is unreadable.");
  return s;
}

/** Reads one prospectus into its lock-up rows, exchange and listing day. Exported for tests with fictional text. */
export function readProspectus(html: string, filed: string) {
  const text = prospectusText(html);
  if (!/prospectus/i.test(text.slice(0, 50_000))) throw new Error("not a prospectus page");
  const rows = parseLockupTable(text);
  const first = rows.find(r => r.date && /^The first trading day/.test(r.trigger))?.date;
  return { rows, ipo: /no (?:established )?public market for (?:our|the) /i.test(text.slice(0, 30_000)), exchange: listingExchange(text),
    listed: first ?? (isTradingDay(filed) ? filed : nextTradingDay(filed)), ...(rows.length ? {} : { simpleDays: simpleLockupDays(text) }) };
}

const symbolPattern = /^[A-Z][A-Z0-9.-]{0,9}$/;
// The whole-field snapshot is about 5 MB; parse it once per change rather than on every whats_new.
let big: { path: string; mtime: number; names: string[] } | undefined;
function bigNames(root: string) {
  const path = join(root, "cache", "whole-field", "latest.json");
  if (!existsSync(path)) return [];
  const mtime = statSync(path).mtimeMs;
  if (big?.path !== path || big.mtime !== mtime) big = { path, mtime, names: ((JSON.parse(readFileSync(path, "utf8")).rows ?? []) as { symbol?: string; marketValue?: number | null }[])
    .filter(r => (r.marketValue ?? 0) >= 100e9 && r.symbol).map(r => r.symbol!) };
  return big.names;
}
/** Names whose dated events count, with why each is covered. */
export function flowCoverage(today: string, root = config().dataDir) {
  const roles = new Map<string, Role[]>();
  const add = (s: string | undefined, r: Role) => { const k = s?.toUpperCase(); if (!k || !symbolPattern.test(k)) return; const x = roles.get(k) ?? []; if (!x.includes(r)) x.push(r); roles.set(k, x); };
  for (const s of savedHoldingSymbols()) add(s, "holding");
  for (const s of watchlistSymbols()) add(s, "favorite");
  const since = addCalendarDays(today, -60);
  for (const i of readIdeas()) if (i.createdAt.slice(0, 10) >= since) add(i.symbol, "idea");
  for (const s of bigNames(root)) add(s, "big");
  for (const n of readNotices(root)) add(n.symbol, "notice");
  return roles;
}

/** After-close refresh: the newest IPO or offering prospectus (424B4/424B1) of each covered name filed in the last
 * 400 days, read once per filing. Names worth over $100 billion that listed long ago have none, so only holdings,
 * Favorites, recent idea names and recorded notices are asked. */
export async function scanListings(signal: AbortSignal, today = nyToday(), root = config().dataDir) {
  const store = readListings(root), errors: string[] = [], roles = flowCoverage(today, root);
  const names = [...roles].filter(([, r]) => r.some(x => x !== "big")).map(([s]) => s).sort();
  for (const symbol of names) {
    if (signal.aborted) { errors.push(`Stopped at ${symbol}: the run's time ran out.`); break; }
    try {
      const company = await companyFor(symbol);
      if (!company) continue;
      const filings = (await companyFilings(company.cik, addCalendarDays(today, -400), ["424B4", "424B1"], false, { signal }))
        .sort((a, b) => b.filed.localeCompare(a.filed));
      const f = filings[0];
      if (!f) { delete store.listings[symbol]; continue; }
      if (store.listings[symbol]?.accession === f.accession) continue;
      const url = filingUrl(company.cik, f), res = await secFetch(url, { signal });
      if (!res.ok) throw new Error(`SEC ${res.status}`);
      // SEC's ticker list spells many names in capitals ("SPACE EXPLORATION TECHNOLOGIES CORP").
      const name = company.name === company.name.toUpperCase() ? company.name.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()) : company.name;
      store.listings[symbol] = { symbol, company: name, cik: company.cik, form: f.form, accession: f.accession, filed: f.filed, url,
        ...readProspectus(await res.text(), f.filed), scannedAt: new Date().toISOString() };
    } catch (e) { errors.push(`${symbol}: ${e instanceof Error ? e.message : "prospectus read failed"}`); }
  }
  store.scannedAt = new Date().toISOString(); store.errors = errors;
  saveLevelJson(root, LISTINGS, store);
  return { scanned: names.length, listings: Object.keys(store.listings).length, errors };
}

function listingEvents(l: Listing): FlowEvent[] {
  const events = lockupEvents(l.symbol, l.company, l.rows, l.url);
  if (!l.rows.length && l.simpleDays) {
    const end = addCalendarDays(l.filed, l.simpleDays), date = isTradingDay(end) ? end : nextTradingDay(end);
    events.push({ id: `lockup_expiry:${l.symbol}:${date}`, kind: "lockup_expiry", symbol: l.symbol, company: l.company, date, status: "estimated", label: "Lock-up end", source: l.url,
      who: `Insiders and early holders may sell from about this day: the prospectus lock-up runs ${l.simpleDays} days from the prospectus date, counted here from its filing day.` });
  }
  // Releases tied to results days have no fixed date; the prospectus order is kept, so some may already be past.
  const undated = l.rows.filter(r => !r.date);
  const note = undated.length ? `The prospectus also ties ${undated.length} release${undated.length === 1 ? "" : "s"} to results days, first: ${undated.slice(0, 2).map(r => `${r.sharesMillions ? `up to ${millionsText(r.sharesMillions)} shares on ` : ""}${r.trigger.slice(0, 120)}`).join("; ")}.` : undefined;
  if (note) for (const e of events) e.note = note;
  if (l.ipo && l.exchange === "Nasdaq") events.push(fastEntryEvent(l.symbol, l.company, l.listed, l.url));
  return events;
}

export function forcedFlowEvents(today: string, through: string, root = config().dataDir) {
  const listings = readListings(root), byId = new Map<string, FlowEvent>();
  for (const e of ruleEvents(addCalendarDays(today, -7), through)) byId.set(e.id, e);
  for (const l of Object.values(listings.listings)) for (const e of listingEvents(l)) byId.set(e.id, e);
  // A recorded notice beats a computed estimate of the same event.
  for (const n of readNotices(root)) byId.set(noticeId(n), noticeEvent(n));
  const company = savedCompanyEvents(root);
  for (const e of company.events) byId.set(e.id, e);
  return { events: [...byId.values()], scannedAt: listings.scannedAt, companyScannedAt: company.scannedAt,
    scanErrors: [...listings.errors, ...company.errors.map(e => `Company events: ${e}`)] };
}

export function forcedFlow(args: { days?: number; symbols?: string[]; add?: z.input<typeof flowNoticeInput> } = {}, today = nyToday(), root = config().dataDir) {
  const recorded = args.add ? recordFlowNotice(args.add, root) : undefined;
  const days = Math.min(Math.max(Math.round(args.days ?? 30), 1), 120), roles = flowCoverage(today, root);
  const wanted = args.symbols?.map(s => s.trim().toUpperCase()).filter(Boolean);
  for (const s of wanted ?? []) if (!roles.has(s)) roles.set(s, ["notice"]);
  const { events, scannedAt, companyScannedAt, scanErrors } = forcedFlowEvents(today, addCalendarDays(today, days), root);
  const view = flowCalendar(wanted?.length ? events.filter(e => !e.symbol || wanted.includes(e.symbol)) : events, today, days, roles);
  return { ...(recorded ? { recorded } : {}), ...view, listingsScannedAt: scannedAt ?? null, companyEventsScannedAt: companyScannedAt ?? null,
    ...(scanErrors.length ? { scanErrors } : {}), gaps: FORCED_FLOW_GAPS };
}

/** The whats_new digest: the next 30 days as plain lines, nearest first. */
export function forcedFlowDigest(today = nyToday()) {
  try {
    const v = forcedFlow({ days: 30 }, today);
    // whats_new's compact budget is tight: name the company-event scan only once one has run.
    return { through: v.through, lines: v.events.map(e => e.line), listingsScannedAt: v.listingsScannedAt,
      ...(v.companyEventsScannedAt ? { companyEventsScannedAt: v.companyEventsScannedAt } : {}) };
  } catch (e) { return { unavailable: e instanceof Error ? e.message : "forced-flow calendar unreadable" }; }
}

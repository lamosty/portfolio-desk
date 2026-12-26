// Plain watcher for holdings' official news: SEC filing lists (never filing bodies) and reviewed
// issuer newsroom feeds (desk.config.json resultsIr). No model call, no phone or Telegram send,
// and no forced-flow classification (that stays in src/data/company-events.ts). New items go in
// one message to the triage seat; items are marked seen only after the send is accepted.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, deskTimeZone } from "./config";
import { saveLevelJson } from "./level-watch";
import { nyDate } from "./grade";
import { addCalendarDays } from "./calc/forced-flow";
import { CANDIDATE_FORMS } from "./calc/company-events";
import { savedSecFilerSymbols } from "./data/report-dates";
import { companyFilings, companyFor, filingUrl, LATE_FILING_FORMS, parse8kItems, type FilingRef } from "./data/sec";
import { PoliteRefusal } from "./data/polite-http";
import { issuerReleases, resultsIrSources, resultsIrText, type ResultsIrSource } from "./results-ir";

export const OFFICIAL_NEWS_STATE = "official-news-watch-state.json";
export const OFFICIAL_NEWS_STATUS = "official-news-watch-status.json";
export const OFFICIAL_NEWS_HEADER =
  "Official news watch: filings and company releases on holdings, caught without a model. Information only; no order is authorized. Summarise what matters and apply your forwarding rules; do not send a phone notification.";

export const OFFICIAL_SEC_FORMS = [
  ...new Set([
    ...CANDIDATE_FORMS,
    "6-K", "6-K/A",
    "424B6",
    "4", "4/A",
    ...LATE_FILING_FORMS,
  ]),
] as const;

export const EIGHT_K_ITEM_NAMES: Record<string, string> = {
  "1.01": "Entry into a Material Definitive Agreement",
  "1.02": "Termination of a Material Definitive Agreement",
  "1.03": "Bankruptcy or Receivership",
  "1.04": "Mine Safety Reporting",
  "1.05": "Material Cybersecurity Incidents",
  "2.01": "Completion of Acquisition or Disposition of Assets",
  "2.02": "Results of Operations and Financial Condition",
  "2.03": "Creation of a Direct Financial Obligation",
  "2.04": "Triggering Events Accelerating a Financial Obligation",
  "2.05": "Costs Associated with Exit or Disposal Activities",
  "2.06": "Material Impairments",
  "3.01": "Notice of Delisting or Failure to Satisfy a Listing Rule",
  "3.02": "Unregistered Sales of Equity Securities",
  "3.03": "Material Modification to Rights of Security Holders",
  "4.01": "Changes in Certifying Accountant",
  "4.02": "Non-Reliance on Previously Issued Financial Statements",
  "5.01": "Changes in Control of Registrant",
  "5.02": "Departure or Appointment of Directors or Officers",
  "5.03": "Amendments to Articles of Incorporation or Bylaws",
  "5.04": "Temporary Suspension of Trading Under Benefit Plans",
  "5.05": "Amendments or Waiver of Code of Ethics",
  "5.06": "Change in Shell Company Status",
  "5.07": "Submission of Matters to a Vote of Security Holders",
  "5.08": "Shareholder Director Nominations",
  "6.01": "ABS Informational and Computational Material",
  "6.02": "Change of Servicer or Trustee",
  "6.03": "Change in Credit Enhancement or External Support",
  "6.04": "Failure to Make a Required Distribution",
  "6.05": "Securities Act Updating Disclosure",
  "7.01": "Regulation FD Disclosure",
  "8.01": "Other Events",
  "9.01": "Financial Statements and Exhibits",
};

const LOOKBACK_DAYS = 7;
const BOOTSTRAP_WINDOW_MS = 24 * 3_600_000;
const SEND_TIMEOUT_MS = 60_000;
const SEEN_RETENTION_MS = 90 * 86_400_000;
// notifyLead rejects bodies over 3500 characters; keep every batch inside that ceiling.
const NOTICE_CHAR_LIMIT = 3500;
const MAX_FORM4_LINKS = 5;
const MAX_RELEASE_TITLE = 180;

export type OfficialFiling = FilingRef & { acceptedAt?: string };
export type OfficialRelease = { title: string; link: string; publishedAt: string | null };
export type OfficialNewsReader = {
  company(symbol: string): Promise<{ cik: string; name: string } | undefined>;
  filings(cik: string, since: string, forms: string[]): Promise<OfficialFiling[]>;
  /** Undefined means no reviewed IR feed is configured for the symbol; a read failure throws. */
  releases?(symbol: string): Promise<OfficialRelease[] | undefined>;
};

export type OfficialNewsItem =
  | {
      kind: "filing";
      key: string;
      symbol: string;
      company: string;
      form: string;
      filed: string;
      at: string | null;
      items: string[];
      url: string;
    }
  | {
      kind: "release";
      key: string;
      symbol: string;
      company: string;
      title: string;
      at: string | null;
      url: string;
    };

export type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";

export type OfficialNewsWatchState = {
  version: 1;
  seen: Record<string, string>;
  seeded: Record<string, { sec?: string; ir?: string }>;
  lastRun?: string;
};

export type OfficialNewsWatchOptions = {
  root: string;
  asOf: string;
  signal: AbortSignal;
  dryRun?: boolean;
  timeZone?: string;
  holdings?: string[];
  isSkipped?: (symbol: string) => boolean;
  reader: OfficialNewsReader;
  send: (text: string, signal: AbortSignal) => Promise<Delivery>;
};

export type OfficialNewsRunResult = {
  at: string;
  dryRun: boolean;
  holdings: string[];
  newItems: number;
  sentItems: number;
  deferredItems: number;
  seededQuietly: number;
  delivery: Delivery | "none";
  text: string;
  errors: string[];
};

const isCryptoSymbol = (symbol: string) => /^(?:BTC|ETH)(?:-?USD)?$/i.test(symbol) || symbol.endsWith("-USD");
const titleCase = (name: string) =>
  name === name.toUpperCase() ? name.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()) : name;
const oneLine = (text: string) => text.replace(/[\x00-\x1f\r\n]+/g, " ").replace(/\s+/g, " ").trim();
const isForm4 = (form: string) => form === "4" || form === "4/A";

/** Strip tracking parameters and fragments so identical release links share one seen key. */
export function canonicalFeedLink(link: string): string {
  try {
    const u = new URL(link);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^feedref$/i.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return link.trim();
  }
}

export function formatWatchTime(iso: string, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).formatToParts(new Date(iso)).map(p => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

function formatName(company: string, symbol: string): string {
  const clean = oneLine(company);
  return clean && clean.toUpperCase() !== symbol.toUpperCase() ? `${clean} (${symbol})` : symbol;
}

function format8kItems(items: string[]): string {
  if (!items.length) return "";
  const named = items.map(code => (EIGHT_K_ITEM_NAMES[code] ? `${code} (${EIGHT_K_ITEM_NAMES[code]})` : code));
  return ` (items ${named.join(", ")})`;
}

function lateNote(form: string): string {
  if (!LATE_FILING_FORMS.includes(form)) return "";
  const report = form.slice(3).replace(/\/A$/, "");
  const kind = report === "10-Q" ? "late quarterly report" : "late annual report";
  return ` (${kind}${form.endsWith("/A") ? ", amended" : ""})`;
}

function formatSingleLine(item: OfficialNewsItem, timeZone: string): string {
  const label = formatName(item.company, item.symbol);
  if (item.kind === "release") {
    const when = item.at ? formatWatchTime(item.at, timeZone) : "time not stated";
    const raw = oneLine(item.title);
    const title = raw.length > MAX_RELEASE_TITLE ? `${raw.slice(0, MAX_RELEASE_TITLE - 1).trimEnd()}…` : raw;
    return `- ${label}: company release, ${when} — "${title || "Untitled release"}" — ${item.url}`;
  }
  const when = item.at ? formatWatchTime(item.at, timeZone) : `filed ${item.filed}`;
  const detail = item.form === "8-K" || item.form === "8-K/A" ? format8kItems(item.items) : lateNote(item.form);
  return `- ${label}: Form ${item.form}${detail}, ${when} — ${item.url}`;
}

function formatForm4Line(filings: Extract<OfficialNewsItem, { kind: "filing" }>[], timeZone: string): string {
  const sorted = [...filings].sort((a, b) => (b.at ?? `${b.filed}T00:00:00.000Z`).localeCompare(a.at ?? `${a.filed}T00:00:00.000Z`) || a.key.localeCompare(b.key));
  const first = sorted[0]!;
  const label = formatName(first.company, first.symbol);
  const amended = sorted.filter(f => f.form === "4/A").length;
  const countText = sorted.length === 1
    ? `1 Form ${first.form} filing`
    : `${sorted.length} Form 4 filings${amended ? ` (incl. ${amended} Form 4/A)` : ""}`;
  const when = first.at ? `${sorted.length > 1 ? "latest " : ""}${formatWatchTime(first.at, timeZone)}` : `filed ${first.filed}`;
  const links = sorted.slice(0, MAX_FORM4_LINKS).map(f => f.url).join(" | ");
  const extra = sorted.length > MAX_FORM4_LINKS ? ` (+${sorted.length - MAX_FORM4_LINKS} more)` : "";
  return `- ${label}: ${countText}, ${when} — ${links}${extra}`;
}

type NoticeLine = { line: string; keys: string[] };

/** One message for the run: material filings and releases first, then one grouped Form 4 line per holding.
 * Respects notifyLead's character limit; overflow items stay unseen for the next run instead of dropping. */
export function formatOfficialNewsNotice(items: OfficialNewsItem[], timeZone: string, limit = NOTICE_CHAR_LIMIT): {
  text: string;
  includedKeys: string[];
  deferredCount: number;
} {
  if (!items.length) return { text: "", includedKeys: [], deferredCount: 0 };
  const primary = items.filter(i => !(i.kind === "filing" && isForm4(i.form)));
  const form4s = items.filter((i): i is Extract<OfficialNewsItem, { kind: "filing" }> => i.kind === "filing" && isForm4(i.form));

  const sortStamp = (i: OfficialNewsItem) => i.at ?? (i.kind === "filing" ? `${i.filed}T00:00:00.000Z` : "");
  primary.sort((a, b) => sortStamp(b).localeCompare(sortStamp(a)) || a.symbol.localeCompare(b.symbol) || a.key.localeCompare(b.key));

  const form4BySymbol = new Map<string, Extract<OfficialNewsItem, { kind: "filing" }>[]>();
  for (const f of form4s) form4BySymbol.set(f.symbol, [...(form4BySymbol.get(f.symbol) ?? []), f]);

  const entries: NoticeLine[] = [
    ...primary.map(i => ({ line: formatSingleLine(i, timeZone), keys: [i.key] })),
    ...[...form4BySymbol.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => ({
      line: formatForm4Line(group, timeZone),
      keys: group.map(f => f.key),
    })),
  ];

  const lines: string[] = [];
  const includedKeys: string[] = [];
  let deferredCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const remainingAfter = entries.slice(i + 1).reduce((sum, e) => sum + e.keys.length, 0);
    const tail = remainingAfter ? `\n(+${remainingAfter} more queued for the next run)` : "";
    const candidate = [...lines, entry.line].join("\n");
    if (lines.length > 0 && (candidate + tail).length > limit) {
      deferredCount = entries.slice(i).reduce((sum, e) => sum + e.keys.length, 0);
      lines.push(`(+${deferredCount} more queued for the next run)`);
      break;
    }
    lines.push(entry.line.length > limit ? `${entry.line.slice(0, limit - 1)}…` : entry.line);
    includedKeys.push(...entry.keys);
  }
  return { text: lines.join("\n"), includedKeys, deferredCount };
}

/** Parse a saved SEC submissions JSON file (same recent-filings list companyFilings reads), keeping acceptanceDateTime. */
export function parseSecSubmissions(json: string, sinceDate: string, forms: readonly string[]): OfficialFiling[] {
  const sub = JSON.parse(json) as { filings?: { recent?: Record<string, unknown> } };
  const r = sub?.filings?.recent ?? {};
  const list = (key: string) => (Array.isArray(r[key]) ? (r[key] as unknown[]) : []);
  const formList = list("form"), filedList = list("filingDate"), accList = list("accessionNumber");
  const docList = list("primaryDocument"), itemList = list("items"), acceptedList = list("acceptanceDateTime");
  const seen = new Set<string>(), out: OfficialFiling[] = [];
  for (let i = 0; i < formList.length; i++) {
    const form = formList[i], filed = filedList[i], accession = accList[i], doc = docList[i];
    if (typeof form !== "string" || typeof filed !== "string" || typeof accession !== "string" || typeof doc !== "string") continue;
    if (filed < sinceDate || !forms.includes(form) || seen.has(accession)) continue;
    seen.add(accession);
    const rawItems = itemList[i];
    const items = Array.isArray(rawItems)
      ? parse8kItems(rawItems.map(String).join(","))
      : typeof rawItems === "string" && rawItems.trim() ? parse8kItems(rawItems) : undefined;
    const rawAccepted = acceptedList[i], acceptedMs = typeof rawAccepted === "string" ? Date.parse(rawAccepted) : NaN;
    out.push({
      form,
      filed,
      accession,
      doc,
      ...(items?.length ? { items } : {}),
      ...(Number.isFinite(acceptedMs) ? { acceptedAt: new Date(acceptedMs).toISOString() } : {}),
    });
  }
  return out;
}

/** Read acceptanceDateTime from the submissions file companyFilings just cached on disk (zero extra SEC requests). */
function readCachedAcceptanceTimes(dataDir: string, cik: string): Map<string, string> {
  const out = new Map<string, string>();
  const file = join(dataDir, "cache", "sec", `submissions-${cik}.json`);
  if (!existsSync(file)) return out;
  try {
    const cached = JSON.parse(readFileSync(file, "utf8")) as { text?: string };
    const sub = typeof cached?.text === "string" ? JSON.parse(cached.text) : undefined;
    const recent = sub?.filings?.recent;
    const accessions = Array.isArray(recent?.accessionNumber) ? recent.accessionNumber : [];
    const accepted = Array.isArray(recent?.acceptanceDateTime) ? recent.acceptanceDateTime : [];
    for (let i = 0; i < accessions.length; i++) {
      const acc = accessions[i], at = accepted[i];
      if (typeof acc === "string" && typeof at === "string") {
        const ms = Date.parse(at);
        if (Number.isFinite(ms)) out.set(acc, new Date(ms).toISOString());
      }
    }
  } catch { /* Unreadable or absent cache falls back to the filing date. */ }
  return out;
}

/** Live reader backed by companyFilings (via secFetch) and reviewed resultsIr feeds. Never fetches filing bodies. */
export function liveOfficialNewsReader(signal: AbortSignal): OfficialNewsReader {
  let irSources: Record<string, ResultsIrSource> = {};
  let irConfigError: Error | undefined;
  try { irSources = resultsIrSources(); }
  catch (e) { irConfigError = e instanceof Error ? e : new Error("resultsIr configuration is invalid."); }
  let reportedConfigError = false;
  return {
    company: companyFor,
    filings: async (cik, since, forms) => {
      const refs = await companyFilings(cik, since, forms, true, { signal });
      const accepted = readCachedAcceptanceTimes(config().dataDir, cik);
      return refs.map(f => {
        const at = (f as OfficialFiling).acceptedAt ?? accepted.get(f.accession);
        return at ? { ...f, acceptedAt: at } : f;
      });
    },
    releases: async symbol => {
      if (irConfigError) {
        if (!reportedConfigError) { reportedConfigError = true; throw irConfigError; }
        return undefined;
      }
      const source = irSources[symbol];
      if (!source) return undefined;
      const body = await resultsIrText(source.url, signal);
      return issuerReleases(symbol, body, irSources).map(e => ({
        title: e.headline,
        link: e.link,
        publishedAt: e.publishedAt,
      }));
    },
  };
}

export type SavedReplaySource = {
  symbol: string;
  cik: string;
  name: string;
  submissionsFile?: string;
  ir?: { source: ResultsIrSource; bodyFile: string };
};

/** Offline injected reader backed purely by saved SEC submissions and IR feed files (zero network calls). */
export function savedOfficialNewsReader(entries: SavedReplaySource[]): OfficialNewsReader {
  const bySymbol = new Map(entries.map(e => [e.symbol.toUpperCase(), e]));
  const byCik = new Map(entries.map(e => [e.cik.padStart(10, "0"), e]));
  return {
    company: async symbol => {
      const hit = bySymbol.get(symbol.toUpperCase());
      return hit ? { cik: hit.cik.padStart(10, "0"), name: hit.name } : undefined;
    },
    filings: async (cik, since, forms) => {
      const hit = byCik.get(cik.padStart(10, "0"));
      if (!hit?.submissionsFile) return [];
      return parseSecSubmissions(readFileSync(hit.submissionsFile, "utf8"), since, forms);
    },
    releases: async symbol => {
      const hit = bySymbol.get(symbol.toUpperCase());
      if (!hit?.ir) return undefined;
      const body = readFileSync(hit.ir.bodyFile, "utf8");
      const sources: Record<string, ResultsIrSource> = { [symbol.toUpperCase()]: hit.ir.source };
      return issuerReleases(symbol.toUpperCase(), body, sources).map(e => ({
        title: e.headline,
        link: e.link,
        publishedAt: e.publishedAt,
      }));
    },
  };
}

export function readOfficialNewsState(root: string): OfficialNewsWatchState {
  const path = join(root, OFFICIAL_NEWS_STATE);
  if (!existsSync(path)) return { version: 1, seen: {}, seeded: {} };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (raw?.version !== 1 || !raw.seen || typeof raw.seen !== "object" || Array.isArray(raw.seen)
    || !raw.seeded || typeof raw.seeded !== "object" || Array.isArray(raw.seeded)) {
    throw new Error("Official news watch state is unreadable.");
  }
  return raw as OfficialNewsWatchState;
}

export async function runOfficialNewsWatch(o: OfficialNewsWatchOptions): Promise<OfficialNewsRunResult> {
  const asOfMs = Date.parse(o.asOf);
  if (!Number.isFinite(asOfMs)) throw new Error(`Invalid --as-of timestamp: ${o.asOf}`);
  const asOf = new Date(asOfMs).toISOString();
  const cutoffMs = asOfMs - BOOTSTRAP_WINDOW_MS;
  const nyToday = nyDate(asOf);
  const nyCutoffDay = nyDate(new Date(cutoffMs).toISOString());
  const sinceDate = addCalendarDays(nyToday, -LOOKBACK_DAYS);
  const timeZone = o.timeZone ?? deskTimeZone(o.root);

  const state = readOfficialNewsState(o.root);
  const isFirstRun = !state.lastRun;
  const errors: string[] = [];

  let isSkipped = o.isSkipped;
  if (!isSkipped) {
    const { knownFund } = await import("./grade");
    isSkipped = symbol => knownFund(symbol, o.root) || isCryptoSymbol(symbol);
  }
  const rawHoldings = o.holdings ?? savedSecFilerSymbols();
  const holdings = [...new Set(rawHoldings.map(s => s.trim().toUpperCase()))].filter(s => s && !isSkipped!(s)).sort();

  const freshByKey = new Map<string, OfficialNewsItem>();
  const quietSeedKeys = new Set<string>();
  const filingsByCik = new Map<string, Promise<OfficialFiling[]>>();
  let secPaused: string | undefined;

  const readFilingsOnce = (cik: string) => {
    let p = filingsByCik.get(cik);
    if (!p) {
      p = o.reader.filings(cik, sinceDate, [...OFFICIAL_SEC_FORMS]);
      filingsByCik.set(cik, p);
    }
    return p;
  };

  for (const symbol of holdings) {
    if (o.signal.aborted) {
      errors.push(`Stopped at ${symbol}: the run's time ran out.`);
      break;
    }

    let companyName = symbol;
    let company: { cik: string; name: string } | undefined;
    if (!secPaused) {
      try {
        company = await o.reader.company(symbol);
        if (company?.name) companyName = titleCase(company.name);
      } catch (e) {
        if (e instanceof PoliteRefusal && (e.host === "sec.gov" || e.host.endsWith(".sec.gov"))) {
          secPaused = e.message;
          errors.push(`SEC paused: ${e.message}`);
        } else {
          errors.push(`${symbol} SEC lookup: ${e instanceof Error ? e.message : "failed"}`);
        }
      }
    }

    // SEC filing list (metadata only, never bodies).
    if (company && !secPaused) {
      try {
        const refs = await readFilingsOnce(company.cik);
        const secBootstrap = isFirstRun || !state.seeded[symbol]?.sec;
        for (const f of refs) {
          if (!OFFICIAL_SEC_FORMS.includes(f.form as (typeof OFFICIAL_SEC_FORMS)[number])) continue;
          const atMs = f.acceptedAt ? Date.parse(f.acceptedAt) : NaN;
          const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : null;
          // Exclude filings strictly after asOf so point-in-time replays never see the future.
          if (at ? Date.parse(at) > asOfMs : f.filed > nyToday) continue;

          const key = f.accession;
          if (key in state.seen) {
            state.seen[key] = asOf;
            continue;
          }
          const olderThan24h = at ? Date.parse(at) < cutoffMs : f.filed < nyCutoffDay;
          if (secBootstrap && olderThan24h) {
            quietSeedKeys.add(key);
            continue;
          }
          if (!freshByKey.has(key)) {
            freshByKey.set(key, {
              kind: "filing",
              key,
              symbol,
              company: companyName,
              form: f.form,
              filed: f.filed,
              at,
              items: f.items ?? [],
              url: filingUrl(company.cik, f),
            });
          }
        }
        state.seeded[symbol] = { ...state.seeded[symbol], sec: state.seeded[symbol]?.sec ?? asOf };
      } catch (e) {
        if (e instanceof PoliteRefusal && (e.host === "sec.gov" || e.host.endsWith(".sec.gov"))) {
          secPaused = e.message;
          errors.push(`SEC paused: ${e.message}`);
        } else {
          errors.push(`${symbol} SEC filings: ${e instanceof Error ? e.message : "failed"}`);
        }
      }
    }

    // Company newsroom feed (reviewed resultsIr only).
    if (o.reader.releases) {
      try {
        const list = await o.reader.releases(symbol);
        if (list !== undefined) {
          const irBootstrap = isFirstRun || !state.seeded[symbol]?.ir;
          for (const r of list) {
            if (!r.link) continue;
            const atMs = r.publishedAt ? Date.parse(r.publishedAt) : NaN;
            const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : null;
            if (at && Date.parse(at) > asOfMs) continue;

            const key = canonicalFeedLink(r.link);
            if (key in state.seen) {
              // Refresh timestamp while still present in the feed so slow-publishing feeds never re-alert.
              state.seen[key] = asOf;
              continue;
            }
            const olderThan24h = at ? Date.parse(at) < cutoffMs : true;
            if (irBootstrap && olderThan24h) {
              quietSeedKeys.add(key);
              continue;
            }
            if (!freshByKey.has(key)) {
              freshByKey.set(key, {
                kind: "release",
                key,
                symbol,
                company: companyName,
                title: r.title,
                at,
                url: r.link,
              });
            }
          }
          state.seeded[symbol] = { ...state.seeded[symbol], ir: state.seeded[symbol]?.ir ?? asOf };
        }
      } catch (e) {
        errors.push(`${symbol} company newsroom: ${e instanceof Error ? e.message : "failed"}`);
      }
    }
  }

  // Drop sold holdings from the seeded table when an account snapshot is present so a name
  // that leaves and later re-enters the account gets its 24-hour quiet seed again.
  if (rawHoldings.length > 0) {
    const active = new Set(holdings);
    for (const symbol of Object.keys(state.seeded)) {
      if (!active.has(symbol)) delete state.seeded[symbol];
    }
  }

  const freshItems = [...freshByKey.values()];
  const quietOnlyKeys = [...quietSeedKeys].filter(k => !freshByKey.has(k));
  const { text, includedKeys, deferredCount } = formatOfficialNewsNotice(freshItems, timeZone);

  if (o.dryRun) {
    return {
      at: asOf,
      dryRun: true,
      holdings,
      newItems: freshItems.length,
      sentItems: includedKeys.length,
      deferredItems: deferredCount,
      seededQuietly: quietOnlyKeys.length,
      delivery: "none",
      text,
      errors,
    };
  }

  // Quietly seeded (>24h backlog) items are marked seen even if a fresh send fails, so retries never flood old backlog.
  for (const key of quietOnlyKeys) state.seen[key] = asOf;

  let delivery: Delivery | "none" = "none";
  if (includedKeys.length > 0) {
    // Its own time budget: slow SEC or feed reads must not use up the send's time and leave the alert an hour late.
    delivery = await o.send(text, AbortSignal.timeout(SEND_TIMEOUT_MS)).catch((): Delivery => "uncertain");
    // Mark items seen only after an accepted send; failed or uncertain sends retry on the next run.
    if (delivery === "accepted" || delivery === "accepted_without_reply_link") {
      for (const key of includedKeys) state.seen[key] = asOf;
    } else {
      errors.push(`Triage delivery was ${delivery}; ${includedKeys.length} item${includedKeys.length === 1 ? "" : "s"} left unseen for retry.`);
    }
  }

  // Prune keys unseen for over 90 days (still-present feed items were refreshed above).
  const retentionCutoff = asOfMs - SEEN_RETENTION_MS;
  for (const [key, markedAt] of Object.entries(state.seen)) {
    const t = Date.parse(markedAt);
    if (Number.isFinite(t) && t < retentionCutoff) delete state.seen[key];
  }

  state.lastRun = asOf;
  saveLevelJson(o.root, OFFICIAL_NEWS_STATE, state);

  const status: OfficialNewsRunResult = {
    at: asOf,
    dryRun: false,
    holdings,
    newItems: freshItems.length,
    sentItems: delivery === "accepted" || delivery === "accepted_without_reply_link" ? includedKeys.length : 0,
    deferredItems: deferredCount,
    seededQuietly: quietOnlyKeys.length,
    delivery,
    text,
    errors,
  };
  saveLevelJson(o.root, OFFICIAL_NEWS_STATUS, status);
  return status;
}

import { politeFetch, PoliteRefusal } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { config, secret } from "../config";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { historyBars } from "./bars";
import { outboundIdentity } from "./outbound-identity";

// Insider filings and cross-company purchase discovery from SEC EDGAR: Form 4 transactions (with the 10b5-1 flag that
// marks pre-scheduled trading plans) and Form 144 notices of planned sales. EDGAR asks automated
// tools for a descriptive User-Agent and a declared contact. An approved public
// desk contact can be configured; a missing contact is never replaced by a fake one.
// Filings never change, so each is cached for good; ticker and filing lists are refreshed daily.

const UA = () => {
  const configured = secret("SEC_USER_AGENT");
  if (configured && !placeholderContact(configured)) {
    try { return outboundIdentity(configured, "SEC_USER_AGENT"); }
    catch { /* Unsafe private identification must never leave this process. */ }
  }
  return publicSecUserAgent(configured);
};
export const secIdentificationConfigured = () => {
  const configured = secret("SEC_USER_AGENT");
  // A name alone is no contact: the SEC wants an address it can write to.
  if (!configured || !/[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i.test(configured) || placeholderContact(configured)) return false;
  try { outboundIdentity(configured, "SEC_USER_AGENT"); return true; }
  catch { return false; }
};
const NO_PUBLIC_CONTACT = "no public contact configured";
const placeholderContact = (value: string) => /@(?:example\.(?:com|org|net)|[^\s@]+\.invalid)(?:\b|$)/i.test(value);

/** Whole-field collection never forwards private configured names or addresses.
 * The explicitly approved public role contact is the sole address exception. */
export function publicSecUserAgent(configured?: string): string {
  const version = configured?.match(/(?:^|\s)oml-desk\/(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)(?=\s|$)/)?.[1] ?? "0.1";
  const contacts = configured?.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+/gi) ?? [];
  const roleContact = config().sec?.contact?.trim();
  const contact = roleContact && /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+$/i.test(roleContact)
    && !placeholderContact(roleContact) && contacts.some(value => value.toLowerCase() === roleContact.toLowerCase())
    ? roleContact : NO_PUBLIC_CONTACT;
  return outboundIdentity(`oml-desk/${version} (private market research; ${contact})`, "public SEC User-Agent");
}

function cachePath(name: string): string {
  const dir = join(config().dataDir, "cache", "sec");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

/** SEC's 10 requests/second limit is shared across hosts and desk processes.
 * The common transport keeps the existing stricter 150ms interval and remembers refusals. */
export type SecRequestBounds = { signal: AbortSignal; deadline?: number; claim?: () => void; now?: () => number; publicIdentityOnly?: boolean };
export function secFetch(url: string, bounds?: SecRequestBounds): Promise<Response> {
  requireProviderAccess("SEC");
  // The SEC can block an address that sends requests without a contact, and that would stop a real
  // desk on the same machine too. A made-up desk has no contact of its own, so it asks nothing.
  if (process.env.DESK_DEMO === "1" && !secIdentificationConfigured()) throw new Error("SEC EDGAR: a made-up desk without a contact sends no requests.");
  // Every other desk stops here too. A request without a contact is answered with a refusal, and a refusal
  // pauses every SEC read for a day, so asking anyway would only make a missing setting harder to notice.
  if (!secIdentificationConfigured()) throw new Error("SEC EDGAR: no request was sent, because SEC_USER_AGENT holds no usable contact. Put a name and an email address on a domain of your own there, in the desk's private .env file, and the same address in sec.contact in desk.config.json. Everything that doesn't need SEC filings works without it.");
  const identity = bounds?.publicIdentityOnly ? publicSecUserAgent(UA()) : UA();
  if (identity.includes(NO_PUBLIC_CONTACT)) throw new Error("SEC EDGAR: no request was sent, because sec.contact in desk.config.json is missing or is not the address in SEC_USER_AGENT. Put the same address in both.");
  return politeFetch(url, {
    headers: { "User-Agent": outboundIdentity(identity, "SEC User-Agent"), Accept: "application/json, application/xml, text/xml, */*" },
    signal: bounds ? bounds.signal : AbortSignal.timeout(20_000),
  }, { ...(bounds ? { deadline: bounds.deadline, now: bounds.now, beforeRequest: bounds.claim } : {}) });
}

class SecCacheMiss extends Error {}
type DiscoveryRead = "cache" | SecRequestBounds;

async function secText(url: string, cacheName: string, maxAgeMs: number, validate?: (text: string) => void, read?: DiscoveryRead): Promise<string> {
  const file = cachePath(cacheName);
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8")) as { at: number; text: string };
    if (cachedDataOnly() || Date.now() - c.at < maxAgeMs) {
      try { validate?.(c.text); }
      catch (e) {
        // A previously cached HTTP-success block page must not remain immutable.
        // Cache-only readers still fail without changing files or accessing providers.
        if (!cachedDataOnly()) rmSync(file, { force: true });
        throw e;
      }
      return c.text;
    }
  }
  if (read === "cache") throw new SecCacheMiss();
  const res = await secFetch(url, read);
  if (!res.ok) throw new Error(`SEC EDGAR ${res.status} for ${url}`);
  const text = await res.text();
  validate?.(text);
  writeFileSync(file, JSON.stringify({ at: Date.now(), text }));
  return text;
}

/** Immutable filing documents share SEC access restrictions, cache and host-wide pacing. */
export async function secDocument(url: string) {
  const name = `document-${createHash("sha256").update(url).digest("hex")}.json`;
  const text = await secText(url, name, Number.POSITIVE_INFINITY, (body) => {
    // SEC/WAF refusal pages can be served with HTTP 200. Check page headings, not
    // quoted warning phrases in a legitimate filing's narrative or exhibit.
    for (const match of body.matchAll(/<(?:title|h1)\b[^>]*>([\s\S]*?)<\/(?:title|h1)\s*>/gi)) {
      const heading = match[1]!.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;|&#xA0;/gi, " ").replace(/\s+/g, " ").trim();
      if (/^(?:SEC\.gov\s*[|:–-]\s*)?(?:Request Rate Threshold Exceeded|Your Request Originates from an Undeclared Automated Tool|Access Denied|Forbidden|Service Unavailable)[.!]?$/i.test(heading))
        throw new Error(`SEC EDGAR refusal page for ${url}: ${/Rate Threshold/i.test(heading) ? "request rate limit reached" : "automated access was refused"}`);
    }
  });
  const cached = JSON.parse(readFileSync(cachePath(name), "utf8")) as { at: number };
  return { text, fetchedAt: new Date(cached.at).toISOString() };
}

const DAY = 864e5;

type Company = { cik_str: number; ticker: string; title: string };
let companyList: { file: string; fingerprint: string; at: number; rows: Company[] } | undefined;
async function companies(mode?: DiscoveryRead): Promise<Company[]> {
  const file = cachePath("company_tickers.json");
  const fingerprint = () => { const s = statSync(file); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; };
  const read = (anyAge = false) => {
    const stamp = fingerprint();
    if (companyList?.file === file && companyList.fingerprint === stamp
      && (anyAge || cachedDataOnly() || Date.now() - companyList.at < DAY)) return companyList.rows;
    const saved = JSON.parse(readFileSync(file, "utf8")) as { at: number; text: string };
    if (!(anyAge || cachedDataOnly() || Date.now() - saved.at < DAY)) return undefined;
    const rows = Object.values(JSON.parse(saved.text) as Record<string, Company>);
    companyList = { file, fingerprint: stamp, at: saved.at, rows };
    return rows;
  };
  // Parse a current disk list synchronously once, including concurrent name
  // lookups. Its original fetch time still controls provider refresh eligibility.
  if (existsSync(file)) { const rows = read(); if (rows) return rows; }
  let text: string;
  try { text = await secText("https://www.sec.gov/files/company_tickers.json", "company_tickers.json", DAY, undefined, mode); }
  catch (e) {
    // A list past its day still names companies and maps tickers to SEC numbers. A refresh that
    // fails (a process without SEC access, a refusal pause, the network) falls back to it, or the
    // site prints "Company name unavailable" for every holding until another job refreshes it.
    // A cache-only discovery read keeps its miss.
    if (e instanceof SecCacheMiss || !existsSync(file)) throw e;
    const stale = read(true);
    if (!stale) throw e;
    return stale;
  }
  return read() ?? Object.values(JSON.parse(text) as Record<string, Company>);
}

export async function companyFor(ticker: string): Promise<{ cik: string; name: string } | undefined> {
  const hit = (await companies()).find((c) => c.ticker.toUpperCase() === ticker.toUpperCase());
  return hit ? { cik: String(hit.cik_str).padStart(10, "0"), name: hit.title } : undefined;
}

/** Standard, entity-wide XBRL facts only; custom and dimensional facts are not in this API. */
export async function companyFacts(cik: string) {
  if (!/^\d{10}$/.test(cik)) throw new Error("Companyfacts requires a ten-digit SEC CIK");
  return JSON.parse(await secText(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, `companyfacts-${cik}.json`, DAY / 2));
}

export type InsiderTx = { date: string; code: string; shares: number; price?: number; acquired: boolean; security?: string; holdingsAfter?: number; ownership?: string };
export type ReportingOwner = { cik?: string; name: string; role: string };
export type Form4 = { owner: string; role: string; owners: ReportingOwner[]; planned10b5_1: boolean; transactions: InsiderTx[] };

const decodeXml = (value: string) => value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity) => {
  const named: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
  if (named[entity]) return named[entity]!;
  const n = entity.startsWith("&#x") ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
});
const tag = (xml: string, name: string) => {
  const value = xml.match(new RegExp(`<${name}>\\s*(?:<value>)?\\s*([^<]*)`))?.[1]?.trim();
  return value === undefined ? undefined : decodeXml(value);
};

/** All reporting owners/roles, filing-level 10b5-1 flag and non-derivative transactions. */
export function parseForm4(xml: string): Form4 {
  const yes = (name: string) => /^(1|true)$/i.test(tag(xml, name) ?? "");
  const owners = [...xml.matchAll(/<reportingOwner>([\s\S]*?)<\/reportingOwner>/g)].map((m): ReportingOwner => {
    const x = m[1]!;
    const flag = (name: string) => /^(1|true)$/i.test(tag(x, name) ?? "");
    const roles = [flag("isOfficer") ? tag(x, "officerTitle") || "Officer" : "", flag("isDirector") ? "Director" : "", flag("isTenPercentOwner") ? "10% owner" : ""].filter(Boolean);
    const cik = tag(x, "rptOwnerCik");
    return { ...(cik && /^\d+$/.test(cik) && Number(cik) > 0 ? { cik: String(Number(cik)) } : {}), name: tag(x, "rptOwnerName") ?? "", role: roles.join(", ") || "Other" };
  });
  const transactions = [...xml.matchAll(/<nonDerivativeTransaction>([\s\S]*?)<\/nonDerivativeTransaction>/g)].map((m) => {
    const t = m[1]!;
    const price = tag(t, "transactionPricePerShare");
    return {
      date: tag(t, "transactionDate") ?? "",
      code: tag(t, "transactionCode") ?? "",
      shares: Number(tag(t, "transactionShares") ?? 0),
      ...(price && Number.isFinite(Number(price)) && Number(price) > 0 ? { price: Number(price) } : {}),
      acquired: tag(t, "transactionAcquiredDisposedCode") === "A",
      ...(tag(t, "securityTitle") ? { security: tag(t, "securityTitle") } : {}),
      ...(tag(t, "sharesOwnedFollowingTransaction") !== undefined ? { holdingsAfter: Number(tag(t, "sharesOwnedFollowingTransaction")) } : {}),
      ...(tag(t, "directOrIndirectOwnership") ? { ownership: tag(t, "directOrIndirectOwnership") } : {}),
    };
  });
  return { owner: owners[0]?.name ?? "", role: owners[0]?.role ?? "Other", owners, planned10b5_1: yes("aff10b5One"), transactions };
}

export type FilingRef = { form: string; filed: string; accession: string; doc: string; originalFiled?: string; items?: string[] };
export type FundamentalFiling = FilingRef & { reportDate?: string };

/** Optional fundamentals context: one daily-cached submissions read, no archive
 * pagination or document fetches. Other filing readers keep their own freshness. */
export async function fundamentalFilings(cik: string): Promise<FundamentalFiling[]> {
  if (!/^\d{10}$/.test(cik)) throw new Error("Fundamentals filings require a ten-digit SEC CIK");
  const sub = JSON.parse(await secText(`https://data.sec.gov/submissions/CIK${cik}.json`, `submissions-${cik}.json`, DAY));
  const r = sub?.filings?.recent;
  if (sub?.cik !== undefined && Number(sub.cik) !== Number(cik)) throw new Error("SEC submissions CIK does not match issuer");
  if (!r || !["form", "filingDate", "accessionNumber", "primaryDocument"].every((key) => Array.isArray(r[key]) && r[key].length === r.form?.length))
    throw new Error("SEC submissions filing list is malformed");
  return r.form.flatMap((form: string, i: number) => {
    if (!/^(?:10-K|10-Q)(?:\/A)?$|^424B\d*$/.test(form)) return [];
    const filed = r.filingDate[i], accession = r.accessionNumber[i], doc = r.primaryDocument[i], reportDate = r.reportDate?.[i];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filed) || !/^\d{10}-\d{2}-\d{6}$/.test(accession) || typeof doc !== "string" || !doc)
      throw new Error("SEC submissions filing identity is malformed");
    return [{ form, filed, accession, doc, ...(typeof reportDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(reportDate) ? { reportDate } : {}) }];
  });
}

/** Items are SEC submissions metadata, not inference from a headline or exhibit. */
export function parse8kItems(items: string): string[] {
  return [...new Set(items.split(",").map((x) => x.trim()).filter((x) => /^[1-9]\.\d{2}$/.test(x)))];
}

export async function companyFilings(cik: string, sinceDate: string, forms: string[], refresh = false, read?: DiscoveryRead): Promise<FilingRef[]> {
  const sub = JSON.parse(await secText(`https://data.sec.gov/submissions/CIK${cik}.json`, `submissions-${cik}.json`, refresh ? 0 : DAY / 2, undefined, read)) as { filings: { recent: Record<string, string[]> } };
  const r = sub.filings.recent;
  const lists = [r];
  // Busy issuers can exhaust the recent array inside the requested window.
  for (const f of (sub.filings as typeof sub.filings & { files?: { name: string; filingFrom: string; filingTo: string }[] }).files ?? []) {
    if (f.filingTo >= sinceDate) lists.push(JSON.parse(await secText(`https://data.sec.gov/submissions/${f.name}`, f.name, DAY / 2, undefined, read)));
  }
  return lists.flatMap((r) => (r.form ?? [])
    .map((form, i) => ({ form, filed: r.filingDate![i]!, accession: r.accessionNumber![i]!, doc: r.primaryDocument![i]!, ...(r.items?.[i] ? { items: parse8kItems(r.items[i]!) } : {}) }))
    .filter((f) => f.filed >= sinceDate && forms.includes(f.form)))
    .filter((f, i, xs) => xs.findIndex((x) => x.accession === f.accession) === i);
}

export async function insiderFilings(cik: string, sinceDate: string): Promise<FilingRef[]> {
  return companyFilings(cik, sinceDate, ["4", "4/A", "144"]);
}

export function filingUrl(cik: string, f: FilingRef): string {
  if (f.doc === `${f.accession}.txt`) return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${f.doc}`;
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${f.accession.replace(/-/g, "")}/${f.doc.replace(/^xsl[^/]+\//, "")}`;
}

export async function form4(cik: string, f: FilingRef, read?: DiscoveryRead): Promise<Form4> {
  const xml = await secText(filingUrl(cik, f), `f4-${f.accession}.json`, Number.POSITIVE_INFINITY, undefined, read);
  if (!xml.includes("<ownershipDocument")) throw new Error(`Not a Form 4 XML: ${f.accession}`);
  return parseForm4(xml);
}

/** Full Form 4 submission is immutable; reuse the insiders parser/cache and SEC pacing. */
export async function newsForm4(cik: string, accession: string) {
  if (!/^\d{10}$/.test(cik) || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) throw new Error("Invalid SEC filing identity");
  const url = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, "")}/${accession}.txt`;
  const xml = await secText(url, `news-f4-${accession}.json`, Number.POSITIVE_INFINITY);
  if (!xml.includes("<ownershipDocument")) throw new Error("Not a Form 4 XML");
  const parsed = parseForm4(xml);
  return { owners: parsed.owners, planned10b5_1: parsed.planned10b5_1, transactions: parsed.transactions.filter(t => t.code === "P" && t.acquired && Number.isFinite(t.shares) && t.shares > 0) };
}

export type ParsedFiling = { ref: FilingRef; data: Form4 };
type Purchase = { owners: ReportingOwner[]; filed: string; accession: string; transaction: InsiderTx; filingMarked10b5_1: boolean };
type AmendmentEvidence = FilingRef & { owners: ReportingOwner[]; transactions: InsiderTx[]; filingMarked10b5_1: boolean };

/** Independent reporting groups, not joint signatories or repeated transactions. Code P also
 * includes private purchases under SEC's definition; significant footnotes need inspection. */
export function purchaseCluster(filings: ParsedFiling[], since: string, through: string) {
  const amendmentMissingIdentity = filings.some((f) => f.ref.form === "4/A" && (!f.data.owners.length || f.data.owners.some((o) => !o.cik)));
  const purchases: Purchase[] = [];
  const uncertainPurchases: (Purchase & { possibleAmendments: AmendmentEvidence[] })[] = [];
  const seen = new Set<string>();
  let excludedAmended = 0, missingIdentity = 0;
  for (const { ref, data } of filings) {
    if (ref.form !== "4") continue;
    for (const t of data.transactions) {
      if (t.code !== "P" || !t.acquired || !Number.isFinite(t.shares) || t.shares <= 0 || t.date < since || t.date > through) continue;
      // A 4/A can change or remove a purchase. Without a reliable original-accession reference,
      // do not assert an uncorrected purchase for an affected reporting owner in this window.
      const possible = filings.filter((f) => f.ref.form === "4/A" && f.ref.filed >= ref.filed &&
        (!f.ref.originalFiled || f.ref.originalFiled === ref.filed) &&
        (!f.data.owners.length || f.data.owners.some((a) => !a.cik || data.owners.some((o) => o.cik === a.cik))));
      if (possible.length) {
        excludedAmended++;
        const possibleAmendments = possible.map((f) => ({ ...f.ref, owners: f.data.owners, transactions: f.data.transactions, filingMarked10b5_1: f.data.planned10b5_1 }));
        uncertainPurchases.push({ owners: data.owners, filed: ref.filed, accession: ref.accession, transaction: t,
          filingMarked10b5_1: data.planned10b5_1, possibleAmendments });
        continue;
      }
      if (!data.owners.length || data.owners.some((o) => !o.cik || !o.name)) { missingIdentity++; continue; }
      const ids = data.owners.map((o) => o.cik!).sort();
      const key = JSON.stringify([ids, t]);
      if (seen.has(key)) continue;
      seen.add(key);
      purchases.push({ owners: data.owners, filed: ref.filed, accession: ref.accession, transaction: t, filingMarked10b5_1: data.planned10b5_1 });
    }
  }
  const groups: Set<string>[] = [];
  for (const p of purchases) {
    const group = new Set(p.owners.map((o) => o.cik!));
    for (let i = groups.length - 1; i >= 0; i--) {
      if ([...groups[i]!].some((id) => group.has(id))) { for (const id of groups[i]!) group.add(id); groups.splice(i, 1); }
    }
    groups.push(group);
  }
  const owners = [...new Map(purchases.flatMap((p) => p.owners).map((o) => [o.cik!, o])).values()];
  return { independentPurchaseGroups: groups.length, distinctReportingOwners: owners.length, owners, purchases, uncertainPurchases,
    excludedAmendedPurchases: excludedAmended, purchasesMissingIdentity: missingIdentity,
    amendments: filings.filter((f) => f.ref.form === "4/A").length, amendmentMissingIdentity };
}

const PURCHASE_DISCOVERY_BUDGET_MS = 10_000;

export async function discoverPurchases(symbols: string[], days = 30) {
  const universe = [...new Set(symbols.map((s) => s.toUpperCase()))].sort();
  const through = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
  const key = createHash("sha256").update(JSON.stringify([universe, days, through])).digest("hex").slice(0, 20);
  const file = cachePath(`clusters-${key}.json`);
  if (existsSync(file)) {
    const hit = JSON.parse(readFileSync(file, "utf8"));
    // Pre-amendment-evidence caches silently omitted affected issuers; rebuild those results.
    if (Array.isArray(hit.uncertainCandidates) && (cachedDataOnly() || Date.now() - Date.parse(hit.observedAt) < DAY / 2)) {
      const coverage = { complete: true, coveredSymbols: universe.filter((symbol) => !hit.notRegistered.includes(symbol)), pendingSymbols: [], continuation: null };
      return { ...hit, coverage, cached: true };
    }
  }
  const clusters: (Record<string, unknown> & { symbol: string })[] = [], uncertainCandidates: typeof clusters = [];
  const errors: { symbol: string; error: string }[] = [];
  const notRegistered: string[] = [];
  const covered = new Set<string>(), pending = new Set(universe);
  let byTicker: Map<string, Company> | undefined;
  let filingsRead = 0, amendments = 0, excludedAmendedPurchases = 0, purchasesMissingIdentity = 0;
  const scan = async (read: DiscoveryRead) => {
    const signal = read === "cache" ? undefined : read.signal;
    try {
      byTicker ??= new Map((await companies(read)).map((c) => [c.ticker.toUpperCase(), c]));
    } catch (e) {
      if (e instanceof SecCacheMiss || e instanceof PoliteRefusal || signal?.aborted && !/SEC EDGAR (403|429)/.test((e as Error).message)) return;
      throw e;
    }
    for (const symbol of pending) {
      if (signal?.aborted) break;
      const co = byTicker.get(symbol);
      if (!co) { notRegistered.push(symbol); pending.delete(symbol); continue; }
      const cik = String(co.cik_str).padStart(10, "0");
      try {
        const refs = await companyFilings(cik, since, ["4", "4/A"], false, read);
        const parsed: ParsedFiling[] = [];
        for (const ref of refs) parsed.push({ ref, data: await form4(cik, ref, read) });
        // Missing documents can include amendments, so only rank fully read issuers.
        const c = purchaseCluster(parsed, since, through);
        filingsRead += parsed.length;
        amendments += c.amendments; excludedAmendedPurchases += c.excludedAmendedPurchases; purchasesMissingIdentity += c.purchasesMissingIdentity;
        const evidence = { symbol, company: co.title, ...c,
          purchases: c.purchases.map((p) => ({ ...p, source: filingUrl(cik, refs.find((r) => r.accession === p.accession)!),
            ...(p.transaction.price !== undefined ? { valueUsd: p.transaction.shares * p.transaction.price } : {}),
            ...(p.transaction.holdingsAfter && p.transaction.holdingsAfter > 0 ? { sharesPctReportedHoldingsAfter: 100 * p.transaction.shares / p.transaction.holdingsAfter } : {}) })),
          uncertainPurchases: c.uncertainPurchases.map((p) => ({ ...p, source: filingUrl(cik, refs.find((r) => r.accession === p.accession)!),
            possibleAmendments: p.possibleAmendments.map((a) => ({ ...a, source: filingUrl(cik, a) })) })) };
        if (c.independentPurchaseGroups >= 2) clusters.push(evidence);
        else if (c.uncertainPurchases.length) uncertainCandidates.push(evidence);
        covered.add(symbol);
      } catch (e) {
        const error = (e as Error).message;
        // Access blocks must not turn into thousands of retries or a successful empty discovery.
        if (/SEC EDGAR (403|429)/.test(error)) throw e;
        if (e instanceof SecCacheMiss) continue;
        if (e instanceof PoliteRefusal || signal?.aborted) break;
        errors.push({ symbol, error });
      }
      pending.delete(symbol);
    }
  };
  await scan("cache");
  if (pending.size && !cachedDataOnly()) await scan({ signal: AbortSignal.timeout(PURCHASE_DISCOVERY_BUDGET_MS) });
  const inSymbolOrder = (a: { symbol: string }, b: { symbol: string }) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  const coverage = { complete: !pending.size && !errors.length, coveredSymbols: [...covered].sort(), pendingSymbols: [...pending],
    continuation: pending.size ? "Repeat the same scan to continue from cached filings." : null };
  const result = { observedAt: new Date().toISOString(), since, through, universeMembers: universe.length, scannedCompanies: covered.size, coverage,
    filingsRead, notRegistered, amendments, excludedAmendedPurchases, purchasesMissingIdentity, clusters, uncertainCandidates, errors,
    note: "SEC Form 4 non-derivative code P (open-market or private purchase), acquired shares, by transaction date. Joint/overlapping owners count as one independent reporting group. Original purchases affected by 4/A filings remain in uncertainPurchases with original and possible amendment links, excluded from confirmed group/owner counts. Issuers below two confirmed groups remain in uncertainCandidates. Owner matches (or missing amendment identities) do not establish which original filing was amended; inspect both documents. Filing-level 10b5-1 flags are not transaction-level intent; read footnotes. Companies with failed reads are absent, not zero purchases." };
  clusters.sort(inSymbolOrder);
  uncertainCandidates.sort(inSymbolOrder);
  errors.sort(inSymbolOrder);
  if (!cachedDataOnly() && coverage.complete) writeFileSync(file, JSON.stringify(result));
  return { ...result, cached: false };
}


/** Discovery presentation aggregates transactions without changing cluster confirmation.
 * Separate reporting groups/security classes are never added together as one owner/stake. */
export function purchaseDiscoveryView(result: Awaited<ReturnType<typeof discoverPurchases>>, args: { detail?: boolean; limit?: number; offset?: number } = {}) {
  const offset = args.offset ?? 0, limit = args.limit ?? 8;
  const rows = [...result.clusters.map((row: Record<string, unknown>) => ({ row, confirmed: true })), ...result.uncertainCandidates.map((row: Record<string, unknown>) => ({ row, confirmed: false }))];
  const summary = (ps: any[]) => {
    const groups = new Map<string, any[]>();
    for (const p of ps) {
      const key = JSON.stringify([p.owners.map((o: ReportingOwner) => o.cik ?? o.name).sort(), p.transaction.security ?? null]);
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    return [...groups.values()].map((xs) => {
      const value = (p: any) => p.transaction.price !== undefined ? p.transaction.shares * p.transaction.price : undefined;
      const priced = xs.filter((p) => value(p) !== undefined);
      const dates = [...new Set<string>(xs.map((p) => p.transaction.date))].sort();
      const filings = [...new Map(xs.map((p) => [p.accession, { accession: p.accession, filed: p.filed, source: p.source }])).values()];
      const amendments = [...new Map(xs.flatMap((p) => (p.possibleAmendments ?? []).map((a: any) => [a.accession, { accession: a.accession, form: a.form, filed: a.filed, source: a.source }]))).values()];
      return { owners: xs[0].owners, security: xs[0].transaction.security ?? null, transactions: xs.length,
        shares: xs.reduce((n, p) => n + p.transaction.shares, 0), valueUsd: priced.length ? priced.reduce((n, p) => n + value(p)!, 0) : null,
        sharesWithoutPrice: xs.filter((p) => value(p) === undefined).reduce((n, p) => n + p.transaction.shares, 0),
        firstDate: dates[0], lastDate: dates.at(-1), filingMarked10b5_1: xs.some((p) => p.filingMarked10b5_1), filings,
        ...(amendments.length ? { possibleAmendments: amendments } : {}) };
    });
  };
  const page = rows.slice(offset, offset + limit).map(({ row, confirmed }) => ({ confirmed, row: args.detail ? row : (() => {
    const { purchases, uncertainPurchases, ...base } = row;
    return { ...base, purchases: summary(purchases as any[]), uncertainPurchases: summary(uncertainPurchases as any[]) };
  })() }));
  return { ...result, clusters: page.filter((p) => p.confirmed).map((p) => p.row), uncertainCandidates: page.filter((p) => !p.confirmed).map((p) => p.row),
    presentation: { detail: args.detail ?? false, confirmedClusters: result.clusters.length, uncertainCandidates: result.uncertainCandidates.length,
      totalCandidates: rows.length, returnedCandidates: page.length, offset, limit, nextOffset: offset + page.length < rows.length ? offset + page.length : null,
      summarized: args.detail ? "None; complete transaction/amendment records for returned candidates." : "Purchases grouped by identical reporting owners and security class: shares, priced value, missing-price shares, first/last dates and unique original/amendment links. Flag means at least one filing marked 10b5-1, not all trades planned. Holdings context and individual dates/prices remain in detail.",
      request: "Use offset/limit for remaining candidates (confirmed first, then uncertain, in scan order); insiders({symbols:[ticker], days, detail:true}) for full transaction and amendment evidence. Raw counts above cover the whole scan, not just this page." } };
}

const EVENT_ITEMS: Record<string, string> = {
  "1.01": "Entry into a Material Definitive Agreement", "2.01": "Completion of Acquisition or Disposition of Assets",
  "2.02": "Results of Operations and Financial Condition", "5.02": "Departure/Election of Directors; Departure/Appointment of Officers; Compensation",
  "7.01": "Regulation FD Disclosure", "8.01": "Other Events",
};

/** A company's notice that its annual or quarterly report will be late, with amendments. The SEC
 * form names contain a space and the filings carry no item numbers. The news feed filter uses this list too. */
export const LATE_FILING_FORMS = ["NT 10-K", "NT 10-K/A", "NT 10-Q", "NT 10-Q/A", "NT 20-F", "NT 20-F/A"];
export function lateFilingDescription(form: string): string | undefined {
  if (!LATE_FILING_FORMS.includes(form)) return undefined;
  const report = form.slice(3).replace(/\/A$/, "");
  return `Notification of late filing: the company says its ${report === "10-Q" ? "quarterly" : "annual"} report (${report}) will be late${form.endsWith("/A") ? "; this amends an earlier notice" : ""}.`;
}

/** 8-K/A remains a separate, explicitly amended filing; it is not a second economic event. */
export async function companyEvents(symbols: string[], days = 7) {
  const universe = [...new Set(symbols.map((s) => s.trim().toUpperCase()))].sort();
  const through = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
  const all = await companies();
  const byTicker = new Map(all.map((c) => [c.ticker.toUpperCase(), c]));
  const filings: { symbol: string; symbols: string[]; company: string; form: string; amended: boolean; filed: string; accession: string; items: { item: string; description?: string }[]; description?: string; source?: string }[] = [];
  const notRegistered: string[] = [], errors: { symbol: string; error: string }[] = [];
  let scannedCompanies = 0;
  const seenCiks = new Set<string>();
  for (const symbol of universe) {
    const co = byTicker.get(symbol);
    if (!co) { notRegistered.push(symbol); continue; }
    const cik = String(co.cik_str).padStart(10, "0");
    if (seenCiks.has(cik)) continue;
    seenCiks.add(cik);
    const aliases = universe.filter((s) => byTicker.get(s)?.cik_str === co.cik_str);
    try {
      const refs = await companyFilings(cik, since, ["8-K", "8-K/A", "6-K", "6-K/A", ...LATE_FILING_FORMS]);
      scannedCompanies++;
      for (const r of refs.filter((r) => r.filed <= through)) {
        const description = lateFilingDescription(r.form);
        filings.push({ symbol, symbols: aliases, company: co.title, form: r.form,
          amended: r.form.endsWith("/A"), filed: r.filed, accession: r.accession,
          items: (r.items ?? []).map((item) => ({ item, ...(EVENT_ITEMS[item] ? { description: EVENT_ITEMS[item] } : {}) })),
          ...(description ? { description } : {}), ...(r.doc ? { source: filingUrl(cik, r) } : {}) });
      }
    } catch (e) {
      const error = (e as Error).message;
      if (/SEC EDGAR (403|429)/.test(error)) throw e;
      for (const alias of aliases) errors.push({ symbol: alias, error });
    }
  }
  filings.sort((a, b) => b.filed.localeCompare(a.filed) || a.symbol.localeCompare(b.symbol) || a.accession.localeCompare(b.accession));
  const byItem: Record<string, { description?: string; filings: number; amendments: number }> = {};
  for (const f of filings) for (const { item, description } of f.items) {
    const n = byItem[item] ??= { ...(description ? { description } : {}), filings: 0, amendments: 0 };
    n.filings++; if (f.amended) n.amendments++;
  }
  return { observedAt: new Date().toISOString(), since, through, universeMembers: universe.length, scannedCompanies, notRegistered, errors, byItem, filings,
    missingItems: filings.filter((f) => !f.items.length && !LATE_FILING_FORMS.includes(f.form)).length, missingDocumentLinks: filings.filter((f) => !f.source).length,
    note: "SEC submissions metadata for Form 8-K, 6-K, notifications of late filing (NT 10-K, NT 10-Q, NT 20-F) and their amendments, ordered by filing date (not event date). A late-filing notification has no item numbers and is not counted in missingItems; its description says which report is late. Submissions are cached for 12h; observedAt is the tool read time. Item 2.01 includes dispositions; 5.02 includes directors and compensation. Several items can belong to one filing. Form 6-K has no standardized 8-K item numbers. Amendments are labeled separately and counts are filings, not independent events. Missing items/links are explicit; use mode=filing with symbol and accession to read the document and its release exhibits." };
}

const STAKE_FORMS = ["SC 13D", "SC 13D/A", "SC 13G", "SC 13G/A", "SCHEDULE 13D", "SCHEDULE 13D/A", "SCHEDULE 13G", "SCHEDULE 13G/A"];
const xmlBlock = (xml: string, name: string) => xml.match(new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}\\s*>`))?.[1];
const xmlText = (xml: string, name: string) => {
  const value = xmlBlock(xml, name);
  return value === undefined ? undefined : decodeXml(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))
    .replace(/<br\b[^>]*>|<\/(?:p|div|tr)>/gi, "\n").replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&nbsp;|\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
};
const reportedNumber = (value: string | undefined, max = Infinity) => {
  if (!value || !/^\d+(?:\.\d+)?$/.test(value.replace(/,/g, ""))) return null;
  const n = Number(value.replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
};

/** Structured Schedule 13D/G cover pages. Joint reporting persons can share the same
 * securities: preserve their individual figures and disclaimers, never sum them. */
export function parseStakeFiling(xml: string) {
  xml = xml.replace(/<!--[\s\S]*?-->/g, "");
  if (!/<(?:[\w.-]+:)?edgarSubmission\b/.test(xml) || !xmlBlock(xml, "issuerInfo")) throw new Error("Structured Schedule 13D/G XML unavailable; inspect filing link");
  const issuer = xmlBlock(xml, "issuerInfo")!;
  const form = xmlText(xml, "submissionType") ?? "";
  if (!STAKE_FORMS.includes(form)) throw new Error("Not a Schedule 13D/G filing");
  const is13D = form.includes("13D"), personTag = is13D ? "reportingPersonInfo" : "coverPageHeaderReportingPersonDetails";
  const persons = [...xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${personTag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${personTag}\\s*>`, "g"))].map((m) => {
    const x = m[1]!;
    const stake = xmlText(x, is13D ? "percentOfClass" : "classPercent"), shares = xmlText(x, is13D ? "aggregateAmountOwned" : "reportingPersonBeneficiallyOwnedAggregateNumberOfShares");
    return { name: xmlText(x, "reportingPersonName") ?? null, cik: xmlText(x, "reportingPersonCIK") ?? null,
      stakePct: reportedNumber(stake, 100), stakeReported: stake ?? null,
      shares: reportedNumber(shares), sharesReported: shares ?? null,
      memberOfGroup: xmlText(x, "memberOfGroup") ?? null,
      types: [...x.matchAll(/<(?:[\w.-]+:)?typeOfReportingPerson\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?typeOfReportingPerson\s*>/g)].map((t) => decodeXml(t[1]!.trim())),
      excludesShares: xmlText(x, is13D ? "isAggregateExcludeShares" : "aggregateAmountExcludesCertainSharesFlag") ?? null, comment: xmlText(x, "commentContent") ?? null };
  });
  if (!persons.length) throw new Error("Schedule 13D/G reporting-person cover pages unavailable; inspect filing link");
  const issuerCik = xmlText(issuer, is13D ? "issuerCIK" : "issuerCik");
  if (!issuerCik || !/^\d+$/.test(issuerCik) || Number(issuerCik) <= 0) throw new Error("Schedule 13D/G issuer CIK unavailable; inspect filing link");
  const cik = xmlText(xmlBlock(xml, "filerCredentials") ?? "", "cik") ?? null;
  return { form, issuerCik, company: xmlText(issuer, "issuerName") ?? null,
    filer: { cik, name: persons.find((p) => p.cik && Number(p.cik) === Number(cik))?.name ?? null },
    eventDateReported: xmlText(xml, is13D ? "dateOfEvent" : "eventDateRequiresFilingThisStatement") ?? null, securityClass: xmlText(xml, "securitiesClassTitle") ?? null,
    amendmentNumber: xmlText(xml, "amendmentNo") ?? null, previousAccession: xmlText(xml, "previousAccessionNumber") ?? null,
    reportingPersons: persons, purpose: is13D ? xmlText(xmlBlock(xml, "item4") ?? "", "transactionPurpose") ?? null : null,
    ownershipAtOrBelow5PctReported: xmlText(xml, "classOwnership5PercentOrLess") ?? null };
}

/** Daily indexes can list both issuer and filer for one accession. Deduplicate only after
 * retaining the filing path; the index CIK is not necessarily the issuer's CIK. */
export function parseStakeIndex(text: string) {
  if (!/CIK\|Company Name\|Form Type\|Date Filed\|File ?Name/i.test(text)) throw new Error("Invalid SEC daily master index");
  return text.split(/\r?\n/).flatMap((line) => {
    const [cik, name, form, filed, path] = line.split("|");
    if (!form || !STAKE_FORMS.includes(form)) return [];
    const accession = path?.match(/\/(\d{10}-\d{2}-\d{6})\.txt$/)?.[1];
    const date = filed?.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    if (!accession || !/^edgar\/data\/\d+\/\d{10}-\d{2}-\d{6}\.txt$/.test(path!) || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || !/^\d+$/.test(cik ?? "")) throw new Error("Invalid Schedule 13D/G daily index row");
    return [{ cik: cik!, name: name!, form, filed: date!, accession, path: path! }];
  });
}

/** No symbols means the whole published daily index, including unlisted issuers and funds.
 * Symbol lookup uses issuer submissions, not the reporting fund's index CIK. */
export async function stakeFilings(symbols?: string[], days = 7) {
  const through = new Date().toISOString().slice(0, 10), since = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
  const all = await companies();
  const requested = symbols && [...new Set(symbols.map((s) => s.trim().toUpperCase()))].sort();
  const notRegistered: string[] = [], errors: { source: string; error: string }[] = [], indexes: string[] = [], unpublishedQuarters: string[] = [];
  const refs = new Map<string, { form: string; filed: string; accession: string; path: string }>();
  const recordError = (source: string, e: unknown) => {
    const error = (e as Error).message;
    if (/SEC EDGAR (403|429)/.test(error)) throw e;
    errors.push({ source, error });
  };
  if (requested) {
    const seen = new Set<number>();
    for (const symbol of requested) {
      const co = all.find((c) => c.ticker.toUpperCase() === symbol);
      if (!co) { notRegistered.push(symbol); continue; }
      if (seen.has(co.cik_str)) continue;
      seen.add(co.cik_str);
      try {
        for (const f of await companyFilings(String(co.cik_str).padStart(10, "0"), since, STAKE_FORMS)) if (f.filed <= through)
          refs.set(f.accession, { ...f, path: `edgar/data/${co.cik_str}/${f.accession}.txt` });
      } catch (e) { recordError(symbol, e); }
    }
  } else {
    const start = new Date(`${since}T00:00:00Z`), end = new Date(`${through}T00:00:00Z`);
    for (let q = new Date(Date.UTC(start.getUTCFullYear(), Math.floor(start.getUTCMonth() / 3) * 3, 1)); q <= end; q.setUTCMonth(q.getUTCMonth() + 3)) {
      const quarter = `${q.getUTCFullYear()}/QTR${Math.floor(q.getUTCMonth() / 3) + 1}`;
      const base = `https://www.sec.gov/Archives/edgar/daily-index/${quarter}`;
      try {
        const dir = JSON.parse(await secText(`${base}/index.json`, `stake-index-dir-${quarter.replace("/", "-")}.json`, DAY / 2));
        if (!Array.isArray(dir.directory?.item)) throw new Error("Invalid SEC daily index directory");
        for (const entry of dir.directory.item as { name: string }[]) {
          const stamp = entry.name.match(/^master\.(\d{4})(\d{2})(\d{2})\.idx$/);
          if (!stamp) continue;
          const date = `${stamp[1]}-${stamp[2]}-${stamp[3]}`;
          if (date < since || date > through) continue;
          const source = `${base}/${entry.name}`;
          try {
            for (const f of parseStakeIndex(await secText(source, `stake-${entry.name}.json`, Infinity)))
              if (f.filed >= since && f.filed <= through) refs.set(f.accession, f);
            indexes.push(source);
          } catch (e) { recordError(source, e); }
        }
      } catch (e) {
        // Only a directory 404 during the first three UTC calendar days qualifies:
        // a failed published daily file (or any older quarter) is still a failure.
        // A 403 is a refusal even when a new-quarter directory might be absent.
        const recentQuarter = end.getTime() - q.getTime() < 3 * DAY;
        const missingDirectory = (e as Error).message === `SEC EDGAR 404 for ${base}/index.json`;
        if (recentQuarter && missingDirectory) unpublishedQuarters.push(quarter);
        else recordError(base, e);
      }
    }
  }
  const filings = [];
  for (const ref of [...refs.values()].sort((a, b) => b.filed.localeCompare(a.filed) || a.accession.localeCompare(b.accession))) {
    const submission = `https://www.sec.gov/Archives/${ref.path}`;
    try {
      const text = await secText(submission, `stake-${ref.accession}.json`, Infinity);
      const documents = [...text.matchAll(/<DOCUMENT>([\s\S]*?)<\/DOCUMENT>/g)];
      const doc = documents.map((m) => m[1]!).find((x) => STAKE_FORMS.includes(x.match(/<TYPE>([^\r\n]+)/)?.[1]?.trim() ?? ""));
      const filename = doc?.match(/<FILENAME>([^\r\n]+)/)?.[1]?.trim();
      if (!doc || !filename || !/^[\w.\/-]+$/.test(filename) || filename.includes("..")) throw new Error("Schedule 13D/G primary document unavailable; inspect submission link");
      const data = parseStakeFiling(doc);
      if (data.form !== ref.form) throw new Error("Schedule 13D/G form disagrees with index/submissions metadata");
      const issuerAliases = all.filter((c) => Number(data.issuerCik) === c.cik_str).map((c) => c.ticker);
      const filedBy = [...text.matchAll(/FILED BY:([\s\S]*?)(?=FILED BY:|<\/SEC-HEADER>)/g)].map((m) => ({
        name: m[1]!.match(/COMPANY CONFORMED NAME:\s*([^\r\n]+)/)?.[1]?.trim(), cik: m[1]!.match(/CENTRAL INDEX KEY:\s*(\d+)/)?.[1],
      })).find((f) => f.cik && data.filer.cik && Number(f.cik) === Number(data.filer.cik))?.name;
      const source = filingUrl(ref.path.split("/")[2]!, { ...ref, doc: filename });
      filings.push({ ...data, filer: { ...data.filer, name: filedBy ?? data.filer.name }, issuerSymbols: issuerAliases,
        filed: ref.filed, accession: ref.accession, amended: ref.form.endsWith("/A"), source, submission });
    } catch (e) { recordError(submission, e); }
  }
  const indexedThrough = indexes.map((s) => s.match(/master\.(\d{4})(\d{2})(\d{2})/)!.slice(1).join("-")).sort().at(-1) ?? null;
  return { observedAt: new Date().toISOString(), since, through, scope: requested ? "symbols" : "market-wide", requestedSymbols: requested,
    notRegistered, indexes, unpublishedQuarters, indexedThrough,
    ...(unpublishedQuarters.length ? { indexCoverageNote: `${unpublishedQuarters.map((q) => `SEC has published no ${q.replace("/QTR", " Q")} daily index yet`).join("; ")}; results cover through ${indexedThrough ?? "no indexed date in the requested window"}.` } : {}),
    filingsFound: refs.size, filingsRead: filings.length, errors, filings,
    note: "SEC Schedule 13D/G and amendments, ordered by filing date. Market-wide coverage is the published daily indexes, usually through the previous business day; index directories/submissions refresh every 12h. Event dates, share classes, reporting persons and percentages are as filed. Ticker aliases identify the issuer, not necessarily the reported security class. Joint persons can report overlapping stakes: do not sum them. An amendment is not necessarily a purchase or stake increase; no prior-stake delta is inferred. 13D does not establish activist intent. Purpose may only amend or incorporate earlier filings; missing purpose stays null (13G has no Item 4 purpose). Inspect links and exhibits; errors name unparsed/unread filings." };
}


/** Verbatim excerpt, never an inferred activist label. Middle legal prose remains at source. */
export function stakeDiscoveryView(result: Awaited<ReturnType<typeof stakeFilings>>, args: { detail?: boolean; limit?: number; offset?: number } = {}) {
  const offset = args.offset ?? 0, limit = args.limit ?? 10;
  const excerpt = (text: string | null) => {
    if (text === null) return null;
    const paragraphs = text.split(/\n+/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
    return paragraphs.slice(0, 3).map((p) => p.length <= 360 ? p : `${p.slice(0, 360)} […]`).join("\n") + (paragraphs.length > 3 ? "\n[…]" : "");
  };
  const filings = result.filings.slice(offset, offset + limit).map((f) => {
    if (args.detail) return f;
    const { reportingPersons, purpose, submission, ...base } = f;
    return { ...base, reportingPersons: reportingPersons.map((p) => ({ name: p.name, stakePct: p.stakePct, shares: p.shares,
      ...(p.stakePct === null ? { stakeReported: p.stakeReported } : {}), ...(p.shares === null ? { sharesReported: p.sharesReported } : {}),
      excludesShares: p.excludesShares })), purpose: excerpt(purpose),
      purposeCharacters: purpose?.length ?? 0, ownershipComments: reportingPersons.filter((p) => p.comment).length };
  });
  return { ...result, filings, presentation: { detail: args.detail ?? false, totalFilings: result.filings.length, returnedFilings: filings.length, offset, limit,
    nextOffset: offset + filings.length < result.filings.length ? offset + filings.length : null,
    summarized: args.detail ? "None; complete parsed filings on this page." : "Reporting-person legal comments/identity fields omitted; purpose contains verbatim openings of the first three paragraphs (up to 360 characters each; […] marks omitted prose). Individual stakes are never summed.",
    request: "Use offset/limit for remaining filings in filing-date order; insiders({mode:'stakes', symbol:ticker, days, detail:true}) for full purpose, reporting-person comments/identity and submission links. FilingsFound/Read and errors cover the entire scan." } };
}

/** Primary filing candidates around a report, rather than an invented company IR URL. */
export async function earningsReleaseLinks(symbol: string, reportDate: string) {
  const co = await companyFor(symbol);
  if (!co) return [];
  const data = JSON.parse(await secText(`https://data.sec.gov/submissions/CIK${co.cik}.json`, `sub-${co.cik}.json`, DAY)) as { filings?: { recent?: { form?: string[]; filingDate?: string[]; accessionNumber?: string[]; primaryDocument?: string[]; items?: string[] } } };
  const r = data.filings?.recent;
  const to = new Date(Date.parse(`${reportDate}T12:00:00Z`) + 4 * DAY).toISOString().slice(0, 10);
  return (r?.form ?? []).flatMap((form, i) => {
    const date = r?.filingDate?.[i] ?? "";
    const accession = r?.accessionNumber?.[i];
    const doc = r?.primaryDocument?.[i];
    if (date < reportDate || date > to || !accession || !doc || (form !== "8-K" && form !== "6-K")) return [];
    if (form === "8-K" && !r?.items?.[i]?.split(",").map((x) => x.trim()).includes("2.02")) return [];
    return [{ filed: date, form, kind: form === "8-K" ? "Results of operations (Item 2.02); inspect filing/exhibits for release and guidance" : "6-K near report date; release relevance unverified",
      url: `https://www.sec.gov/Archives/edgar/data/${Number(co.cik)}/${accession.replace(/-/g, "")}/${doc}` }];
  });
}


// Historical Form 4 purchases. Binary sources use exactly the same shared SEC pacing/UA.
async function insiderSource(url: string, name: string, maxAgeMs = Infinity): Promise<Buffer> {
  const file = cachePath(name);
  if (existsSync(file) && (cachedDataOnly() || Date.now() - statSync(file).mtimeMs < maxAgeMs)) return readFileSync(file);
  const res = await secFetch(url);
  if (!res.ok) throw new Error(`SEC EDGAR ${res.status} for ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, bytes); renameSync(temp, file);
  return bytes;
}

/** Only selected members are expanded; quarter-at-a-time processing keeps memory bounded. */
export function insiderZipTable(bytes: Uint8Array, name: string): string {
  return zipMember(bytes, name, 250_000_000, "insider");
}

export function zipMember(bytes: Uint8Array, name: string, maxBytes: number, what: string): string {
  const b = Buffer.from(bytes); let end = b.length - 22;
  while (end >= Math.max(0, b.length - 65557) && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || end < b.length - 65557) throw new Error(`Invalid ${what} dataset ZIP`);
  let pos = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    if (pos + 46 > b.length || b.readUInt32LE(pos) !== 0x02014b50) throw new Error(`Invalid ${what} ZIP directory`);
    const method = b.readUInt16LE(pos + 10), size = b.readUInt32LE(pos + 20), expanded = b.readUInt32LE(pos + 24);
    const n = b.readUInt16LE(pos + 28), extra = b.readUInt16LE(pos + 30), comment = b.readUInt16LE(pos + 32), local = b.readUInt32LE(pos + 42);
    const filename = b.subarray(pos + 46, pos + 46 + n).toString();
    if (filename.toUpperCase() === name.toUpperCase()) {
      if (expanded > maxBytes || local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50) throw new Error(`Invalid or oversized ${what} table`);
      const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      if (from + size > b.length) throw new Error(`Invalid ${what} ZIP member`);
      const compressed = b.subarray(from, from + size);
      const content = method === 0 ? compressed : method === 8 ? inflateRawSync(compressed, { maxOutputLength: maxBytes }) : undefined;
      if (!content || content.length !== expanded) throw new Error(`Invalid ${what} ZIP member`);
      return content.toString("utf8");
    }
    pos += 46 + n + extra + comment;
  }
  throw new Error(`${what[0]!.toUpperCase()}${what.slice(1)} dataset missing ${name}`);
}

export async function insiderDatasetLinks() {
  const page = await secText("https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets", "insider-datasets.json", DAY / 2);
  const links = new Map<string, string>();
  for (const match of page.matchAll(/href=["']([^"']*?(\d{4})q([1-4])_form345\.zip)["']/gi)) {
    const url = new URL(decodeXml(match[1]!), "https://www.sec.gov");
    if (url.hostname !== "sec.gov" && !url.hostname.endsWith(".sec.gov")) throw new Error("Insider dataset linked to a non-SEC host");
    links.set(`${match[2]}-Q${match[3]}`, url.href);
  }
  if (!links.size) throw new Error("SEC insider dataset links missing");
  return links;
}

export async function insiderQuarterTables(quarter: string, source: string) {
  if (!/^\d{4}-Q[1-4]$/.test(quarter)) throw new Error("Invalid SEC quarter");
  const bytes = await insiderSource(source, `insider-${quarter}.zip`);
  // Caller can expand one table at a time instead of retaining all flattened tables.
  return { table: (name: string) => insiderZipTable(bytes, `${name}.tsv`) };
}

export type InsiderBarCoverage = { symbol: string; from: string; through: string; sessions: number };
export function insiderBarCoverage(symbols: string[]) {
  const coverage: InsiderBarCoverage[] = [], missingBars: string[] = [];
  for (const symbol of [...new Set(symbols.map((s) => s.trim().toUpperCase()))].sort()) {
    if (!/^[A-Z0-9][A-Z0-9 .^/\-]{0,31}$/.test(symbol)) throw new Error("Invalid insider-history symbol");
    const rows = historyBars(symbol).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && new Date(b.date).toISOString().slice(0, 10) === b.date);
    if (!rows.length) { missingBars.push(symbol); continue; }
    coverage.push({ symbol, from: rows[0]!.date, through: rows.at(-1)!.date, sessions: rows.length });
  }
  return { coverage, missingBars };
}

export function insiderHistoryQuarters(coverage: InsiderBarCoverage[]) {
  const quarters = new Set<string>();
  for (const c of coverage) {
    const first = new Date(c.from), last = new Date(c.through);
    for (let d = new Date(Date.UTC(first.getUTCFullYear(), Math.floor(first.getUTCMonth() / 3) * 3, 1)); d <= last; d.setUTCMonth(d.getUTCMonth() + 3))
      quarters.add(`${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`);
  }
  return [...quarters].sort();
}

export function parseInsiderIndex(text: string) {
  if (!/CIK\|Company Name\|Form Type\|Date Filed\|File ?Name/i.test(text)) throw new Error("Invalid SEC quarterly master index");
  const entries = new Map<string, { cik: string; path: string; ref: FilingRef }>();
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    const [cik, , form, filed, path] = line[0].split("|");
    if (form !== "4" && form !== "4/A") continue;
    const accession = path?.match(/^edgar\/data\/\d+\/(\d{10}-\d{2}-\d{6})\.txt$/)?.[1];
    if (!accession || !/^\d+$/.test(cik ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(filed ?? "")) throw new Error("Invalid Form 4 quarterly index row");
    // Retain issuer/filer aliases; the index CIK alone does not establish the issuer.
    entries.set(`${cik}:${accession}`, { cik: String(Number(cik)), path: path!, ref: { form, filed: filed!, accession, doc: `${accession}.txt` } });
  }
  return [...entries.values()];
}

function* insiderTSV(text: string, required: string[]) {
  const first = text.indexOf("\n"), headers = text.slice(0, first < 0 ? text.length : first).replace(/\r$/, "").split("\t");
  if (required.some((k) => !headers.includes(k))) throw new Error(`Insider table missing required columns: ${required.join(", ")}`);
  for (const line of text.slice(first + 1).matchAll(/[^\r\n]+/g)) {
    const cells = line[0].split("\t");
    if (cells.length !== headers.length) throw new Error("Malformed insider TSV row");
    yield Object.fromEntries(headers.map((h, i) => [h, cells[i]!]));
  }
}
function insiderDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = value.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  const candidate = m ? `${m[3]}-${String(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(m[2]!.toUpperCase()) + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}` : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate) || !Number.isFinite(Date.parse(candidate)) || new Date(candidate).toISOString().slice(0, 10) !== candidate) throw new Error("Invalid insider table date");
  return candidate;
}
const insiderNumber = (s: string | undefined) => s?.trim() && Number.isFinite(Number(s)) ? Number(s) : undefined;
export type InsiderHistoryTarget = InsiderBarCoverage & { cik: string; company: string };
export type InsiderHistoryFiling = ParsedFiling & {
  cik: string; symbols: string[]; company: string; reportedSymbol?: string; source: string;
  dataset?: string; planFlagReported?: boolean; remarks?: string; footnotes?: Record<string, string>;
};
type InsiderQuarter = { version: 1; quarter: string; indexSource: string; datasetSource?: string; observedAt: string; complete: boolean;
  targets: InsiderHistoryTarget[]; indexFilings: number; unresolved: number; filings: InsiderHistoryFiling[] };

/** Primary SEC flattened XML plus the quarterly index; no reconstructed or invented XML. */
export function parseInsiderQuarter(table: (name: string) => string, indexText: string, targets: InsiderHistoryTarget[], dataset: string) {
  const indexes = parseInsiderIndex(indexText), byAccession = new Map(indexes.map((i) => [i.ref.accession, i]));
  const byCik = new Map<string, InsiderHistoryTarget[]>();
  for (const t of targets) { const cik = String(Number(t.cik)); byCik.set(cik, [...byCik.get(cik) ?? [], t]); }
  const checked = new Set<string>(), candidates = new Map<string, InsiderHistoryFiling>();
  for (const row of insiderTSV(table("SUBMISSION"), ["ACCESSION_NUMBER", "FILING_DATE", "DOCUMENT_TYPE", "ISSUERCIK", "ISSUERNAME"])) {
    const member = byCik.get(String(Number(row.ISSUERCIK))), index = byAccession.get(row.ACCESSION_NUMBER!);
    if (!member || !index || !["4", "4/A"].includes(row.DOCUMENT_TYPE!)) continue;
    const date = insiderDate(row.FILING_DATE);
    // Cross-quarter corrections/timing differences exist in primary SEC data. They require
    // original XML verification, not a guessed filing date or a rejected whole quarter.
    if (date !== index.ref.filed || row.DOCUMENT_TYPE !== index.ref.form) continue;
    const relevant = member.filter((t) => date! >= t.from && date! <= t.through);
    if (!relevant.length) continue;
    checked.add(row.ACCESSION_NUMBER!);
    const originalFiled = insiderDate(row.DATE_OF_ORIG_SUB);
    candidates.set(row.ACCESSION_NUMBER!, { cik: String(Number(row.ISSUERCIK)), symbols: relevant.map((t) => t.symbol), company: row.ISSUERNAME!, reportedSymbol: row.ISSUERTRADINGSYMBOL,
      ref: { ...index.ref, ...(originalFiled ? { originalFiled } : {}) }, source: `https://www.sec.gov/Archives/${index.path}`, dataset,
      data: { owner: "", role: "Other", owners: [], planned10b5_1: /^(1|true)$/i.test(row.AFF10B5ONE ?? ""), transactions: [] },
      planFlagReported: !!row.AFF10B5ONE, ...(row.REMARKS ? { remarks: row.REMARKS } : {}) });
  }
  const footnoteIds = new Map<string, Set<string>>();
  for (const row of insiderTSV(table("NONDERIV_TRANS"), ["ACCESSION_NUMBER", "TRANS_DATE", "TRANS_CODE", "TRANS_SHARES", "TRANS_ACQUIRED_DISP_CD"])) {
    const f = candidates.get(row.ACCESSION_NUMBER!); if (!f) continue;
    if (f.ref.form === "4" && (row.TRANS_CODE !== "P" || row.TRANS_ACQUIRED_DISP_CD !== "A")) continue;
    const date = insiderDate(row.TRANS_DATE), shares = insiderNumber(row.TRANS_SHARES);
    if (!date || shares === undefined) { if (f.ref.form === "4") throw new Error("Purchase missing a numeric share count or date"); continue; }
    if (f.ref.form === "4" && (!targets.some((t) => f.symbols.includes(t.symbol) && date >= t.from && date <= t.through) || shares <= 0)) continue;
    const price = insiderNumber(row.TRANS_PRICEPERSHARE), holdingsAfter = insiderNumber(row.SHRS_OWND_FOLWNG_TRANS);
    f.data.transactions.push({ date, code: row.TRANS_CODE!, shares, acquired: row.TRANS_ACQUIRED_DISP_CD === "A",
      ...(price !== undefined && price > 0 ? { price } : {}), ...(row.SECURITY_TITLE ? { security: row.SECURITY_TITLE } : {}),
      ...(holdingsAfter !== undefined ? { holdingsAfter } : {}), ...(row.DIRECT_INDIRECT_OWNERSHIP ? { ownership: row.DIRECT_INDIRECT_OWNERSHIP } : {}) });
    const ids = footnoteIds.get(f.ref.accession) ?? new Set<string>();
    for (const [key, value] of Object.entries(row)) if (key.endsWith("_FN") && value) for (const id of value.split(/[,;\s]+/)) ids.add(id);
    footnoteIds.set(f.ref.accession, ids);
  }
  // Ordinary grants/exercises never enter the compact store; every 4/A remains as evidence.
  const retained = new Map([...candidates].filter(([, f]) => f.ref.form === "4/A" || f.data.transactions.length));
  for (const row of insiderTSV(table("REPORTINGOWNER"), ["ACCESSION_NUMBER", "RPTOWNERCIK", "RPTOWNERNAME", "RPTOWNER_RELATIONSHIP"])) {
    const f = retained.get(row.ACCESSION_NUMBER!); if (!f) continue;
    const roles = [ /OFFICER/i.test(row.RPTOWNER_RELATIONSHIP!) ? row.RPTOWNER_TITLE || "Officer" : "", /DIRECTOR/i.test(row.RPTOWNER_RELATIONSHIP!) ? "Director" : "", /TENPERCENTOWNER/i.test(row.RPTOWNER_RELATIONSHIP!) ? "10% owner" : "" ].filter(Boolean);
    const cik = /^\d+$/.test(row.RPTOWNERCIK!) && Number(row.RPTOWNERCIK) > 0 ? String(Number(row.RPTOWNERCIK)) : undefined;
    const owner = { ...(cik ? { cik } : {}), name: row.RPTOWNERNAME!, role: roles.join(", ") || "Other" };
    if (!f.data.owners.some((o) => o.cik === owner.cik && o.name === owner.name)) f.data.owners.push(owner);
    f.data.owner = f.data.owners[0]!.name; f.data.role = f.data.owners[0]!.role;
  }
  for (const row of insiderTSV(table("FOOTNOTES"), ["ACCESSION_NUMBER", "FOOTNOTE_ID", "FOOTNOTE_TXT"])) {
    const f = retained.get(row.ACCESSION_NUMBER!);
    if (f && footnoteIds.get(f.ref.accession)?.has(row.FOOTNOTE_ID!)) { f.footnotes ??= {}; f.footnotes[row.FOOTNOTE_ID!] = row.FOOTNOTE_TXT!; }
  }
  const unresolved = indexes.filter((i) => {
    const t = byCik.get(i.cik);
    return t?.some((s) => i.ref.filed >= s.from && i.ref.filed <= s.through) && !checked.has(i.ref.accession);
  });
  return { filings: [...retained.values()], checked: [...checked], unresolved };
}

const secDay = (time: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(time));
function finalizedInsiderIndex(quarter: string) {
  const file = cachePath(`insider-index-${quarter}.gz`);
  const through = quarterBounds(quarter).through;
  return through < secDay(Date.now()) && existsSync(file) && secDay(statSync(file).mtimeMs) > through;
}
export async function insiderQuarterIndex(quarter: string) {
  const match = quarter.match(/^(\d{4})-Q([1-4])$/); if (!match) throw new Error("Invalid SEC quarter");
  const source = `https://www.sec.gov/Archives/edgar/full-index/${match[1]}/QTR${match[2]}/master.gz`;
  const ongoing = quarterBounds(quarter).through >= secDay(Date.now());
  try { return { source, text: gunzipSync(await insiderSource(source, `insider-index-${quarter}.gz`, ongoing ? DAY / 2 : finalizedInsiderIndex(quarter) ? Infinity : 0)).toString("utf8") }; }
  catch (error) {
    const start = Date.UTC(Number(match[1]), (Number(match[2]) - 1) * 3, 1), age = Date.now() - start;
    if (age >= 0 && age <= 7 * DAY && /SEC EDGAR 404 for /.test(String(error))) return { source, unpublished: true as const };
    throw error;
  }
}

const insiderHistoryDir = () => join(config().dataDir, "insider-history");
const quarterFile = (quarter: string) => join(insiderHistoryDir(), `${quarter}.json`);
function quarterBounds(quarter: string) {
  const [year, q] = quarter.split("-Q").map(Number);
  return { from: new Date(Date.UTC(year!, (q! - 1) * 3, 1)).toISOString().slice(0, 10), through: new Date(Date.UTC(year!, q! * 3, 0)).toISOString().slice(0, 10) };
}
function saveInsiderQuarter(q: InsiderQuarter & { checked?: string[]; errors?: string[] }) {
  mkdirSync(insiderHistoryDir(), { recursive: true });
  const file = quarterFile(q.quarter), temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(q) + "\n"); renameSync(temp, file);
}
async function indexedInsiderFiling(index: ReturnType<typeof parseInsiderIndex>[number], targets: InsiderHistoryTarget[]): Promise<InsiderHistoryFiling | undefined> {
  const source = `https://www.sec.gov/Archives/${index.path}`;
  const existing = cachePath(`f4-${index.ref.accession}.json`);
  const text = existsSync(existing) ? (JSON.parse(readFileSync(existing, "utf8")) as { text: string }).text
    : await secText(source, `insider-submission-${index.ref.accession}.json`, Infinity);
  const xml = text.match(/<ownershipDocument\b[\s\S]*?<\/ownershipDocument>/)?.[0];
  if (!xml) throw new Error(`No ownership XML: ${index.ref.accession}`);
  const cik = tag(xml, "issuerCik");
  if (!cik || !/^\d+$/.test(cik)) throw new Error(`Missing issuer CIK: ${index.ref.accession}`);
  const member = targets.filter((t) => Number(t.cik) === Number(cik) && index.ref.filed >= t.from && index.ref.filed <= t.through);
  // Master rows can name reporting owners instead of the issuer; never attach those to that owner's stock.
  if (!member.length) return undefined;
  const data = parseForm4(xml);
  const headerForm = text.match(/CONFORMED SUBMISSION TYPE:\s*(4(?:\/A)?)\b/)?.[1] ?? tag(xml, "documentType") ?? index.ref.form;
  if (headerForm !== "4" && headerForm !== "4/A") throw new Error(`Unknown ownership form: ${index.ref.accession}`);
  const ref = { ...index.ref, form: headerForm };
  if (ref.form === "4") data.transactions = data.transactions.filter((t) => t.code === "P" && t.acquired && Number.isFinite(t.shares) && t.shares > 0 && member.some((m) => t.date >= m.from && t.date <= m.through));
  if (ref.form === "4" && !data.transactions.length) return undefined;
  const originalFiled = insiderDate(tag(xml, "dateOfOriginalSubmission"));
  const footnotes = Object.fromEntries([...xml.matchAll(/<footnote\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/footnote>/g)].map((m) => [m[1]!, decodeXml(m[2]!.replace(/<[^>]*>/g, ""))]));
  return { cik: String(Number(cik)), symbols: member.map((m) => m.symbol), company: tag(xml, "issuerName") ?? member[0]!.company, reportedSymbol: tag(xml, "issuerTradingSymbol"),
    ref: { ...ref, ...(originalFiled ? { originalFiled } : {}) }, data, source,
    planFlagReported: tag(xml, "aff10b5One") !== undefined, ...(Object.keys(footnotes).length ? { footnotes } : {}) };
}

/** Check actual full bar ranges before any filing fetch. Finished quarter coverage is immutable
 * unless the requested basket/range expands; its cached sources still never redownload. */
export async function backfillInsiders(symbols: string[], args: { dryRun?: boolean; quarters?: number; maxFilings?: number; onQuarter?: (result: Record<string, unknown>) => void } = {}) {
  if (!args.dryRun && cachedDataOnly()) throw new Error("Cached reads cannot backfill insiders");
  for (const n of [args.quarters, args.maxFilings]) if (n !== undefined && (!Number.isInteger(n) || n < 0)) throw new Error("Backfill limits must be nonnegative integers");
  const plan = insiderBarCoverage(symbols), quarters = insiderHistoryQuarters(plan.coverage);
  if (args.dryRun) return { dryRun: true, ...plan, quarters, note: "Actual authoritative local bar ranges. No SEC or broker requests. No holdings without usable bars are fetched." };
  if (!plan.coverage.length) return { ...plan, quarters: [], note: "No local daily bars; no filings fetched." };
  mkdirSync(insiderHistoryDir(), { recursive: true });
  const lock = join(insiderHistoryDir(), "backfill.lock");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    try { if (Number.isInteger(pid) && pid > 0) process.kill(pid, 0); else if (Date.now() - statSync(lock).mtimeMs > 5000) rmSync(lock); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(lock, { force: true }); else throw e; }
  }
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Insider backfill already running for this data directory"); throw e; }
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  try {
  const all = await companies(), byTicker = new Map(all.map((c) => [c.ticker.toUpperCase(), c]));
  const notRegistered: string[] = [];
  const targets: InsiderHistoryTarget[] = plan.coverage.flatMap((c) => {
    const co = byTicker.get(c.symbol); if (!co) { notRegistered.push(c.symbol); return []; }
    return [{ ...c, cik: String(co.cik_str), company: co.title }];
  });
  const results: Record<string, unknown>[] = []; let fetchedQuarters = 0, filingRequests = 0;
  let links: Awaited<ReturnType<typeof insiderDatasetLinks>> | undefined;
  for (const quarter of quarters) {
    const bounds = quarterBounds(quarter);
    // The index bounds filing dates. Purchases reported across a quarter boundary still
    // belong to the full local bar range, not just the filing quarter.
    const wanted = targets.filter((t) => t.from <= bounds.through && t.through >= bounds.from)
      .map((t) => ({ ...t, through: t.through < bounds.through ? t.through : bounds.through }));
    if (!wanted.length) continue;
    const old: (InsiderQuarter & { checked?: string[] }) | undefined = existsSync(quarterFile(quarter)) ? JSON.parse(readFileSync(quarterFile(quarter), "utf8")) : undefined;
    const covered = (t: InsiderHistoryTarget) => old?.targets.some((o) => o.symbol === t.symbol && o.cik === t.cik && o.from <= t.from && o.through >= t.through);
    if (old?.version === 1 && old.complete && wanted.every(covered) && finalizedInsiderIndex(quarter)) {
      const r = { quarter, status: "already complete", purchaseRows: old.filings.filter((f) => f.ref.form === "4").reduce((n, f) => n + f.data.transactions.length, 0) }; results.push(r); args.onQuarter?.(r); continue;
    }
    if (fetchedQuarters >= (args.quarters ?? Infinity)) break;
    const index = await insiderQuarterIndex(quarter);
    if (!index.text) { const r = { quarter, status: "SEC has published no quarterly index yet", indexSource: index.source }; results.push(r); args.onQuarter?.(r); continue; }
    fetchedQuarters++;
    links ??= await insiderDatasetLinks();
    const datasetSource = links.get(quarter), indexes = parseInsiderIndex(index.text);
    const wantedByCik = new Map<string, InsiderHistoryTarget[]>();
    for (const t of wanted) wantedByCik.set(t.cik, [...wantedByCik.get(t.cik) ?? [], t]);
    const issuerIndexes = indexes.filter((i) => wantedByCik.get(i.cik)?.some((t) => i.ref.filed >= t.from && i.ref.filed <= t.through));
    const unique = new Map(issuerIndexes.map((i) => [i.ref.accession, i]));
    const records = new Map((old?.filings ?? []).map((f) => [`${f.cik}:${f.ref.accession}`, f]));
    // A previously irrelevant raw filing can become relevant when scope expands.
    // Reparse cached originals, without downloading finished sources again.
    const checked = new Set(wanted.every(covered) ? old?.checked ?? [] : []), bulkChecked = new Set<string>();
    const retain = (f: InsiderHistoryFiling) => {
      const key = `${f.cik}:${f.ref.accession}`, prior = records.get(key);
      records.set(key, prior ? { ...f, symbols: [...new Set([...prior.symbols, ...f.symbols])] } : f);
    };
    if (datasetSource) {
      const tables = await insiderQuarterTables(quarter, datasetSource), parsed = parseInsiderQuarter(tables.table, index.text, wanted, datasetSource);
      for (const f of parsed.filings) retain(f);
      for (const accession of parsed.checked) bulkChecked.add(accession);
    }
    const candidates = [...unique.values()].filter((i) => !bulkChecked.has(i.ref.accession) && !checked.has(i.ref.accession));
    const cached = candidates.filter((i) => existsSync(cachePath(`f4-${i.ref.accession}.json`)) || existsSync(cachePath(`insider-submission-${i.ref.accession}.json`)));
    const cachedSet = new Set(cached.map((i) => i.ref.accession));
    const pending = candidates.filter((i) => !cachedSet.has(i.ref.accession));
    const storedTargets = [...(old?.targets ?? []).filter((o) => !wanted.some((t) => t.symbol === o.symbol && t.cik === o.cik)), ...wanted.map((t) => {
      const prior = old?.targets.find((o) => o.symbol === t.symbol && o.cik === t.cik);
      return prior ? { ...t, from: prior.from < t.from ? prior.from : t.from, through: prior.through > t.through ? prior.through : t.through } : t;
    })];
    const errors: string[] = [];
    const save = () => {
      const remaining = [...unique.keys()].filter((a) => !bulkChecked.has(a) && !checked.has(a)).length;
      const q: InsiderQuarter & { checked: string[]; errors: string[] } = { version: 1, quarter, indexSource: index.source, ...(datasetSource ? { datasetSource } : {}), observedAt: new Date().toISOString(),
        complete: remaining === 0 && errors.length === 0 && finalizedInsiderIndex(quarter), targets: storedTargets, indexFilings: unique.size, unresolved: remaining, filings: [...records.values()].sort((a, b) => a.ref.filed.localeCompare(b.ref.filed) || a.ref.accession.localeCompare(b.ref.accession)), checked: [...checked], errors };
      saveInsiderQuarter(q); return q;
    };
    // Reuse all already-cached original XML before a bounded network batch. Recent discoveries
    // must not vanish just because an older quarter is still being backfilled.
    for (const i of cached) {
      try { const f = await indexedInsiderFiling(i, wanted); if (f) retain(f); checked.add(i.ref.accession); }
      catch (e) { errors.push(`${i.ref.accession}: ${(e as Error).message}`); }
    }
    save(); // Persist bulk/cached purchases before any slow boundary/current-quarter XML work.
    for (const i of pending) {
      if (filingRequests >= (args.maxFilings ?? Infinity)) break;
      try {
        const f = await indexedInsiderFiling(i, wanted); filingRequests++;
        if (f) retain(f);
        checked.add(i.ref.accession);
      } catch (e) { filingRequests++; errors.push(`${i.ref.accession}: ${(e as Error).message}`); }
      if (filingRequests % 25 === 0) save();
    }
    const q = save();
    const r = { quarter, status: q.complete ? "complete" : "incomplete; rerun to resume", bulkPublished: !!datasetSource, indexFilings: q.indexFilings, unresolved: q.unresolved,
      purchaseRows: q.filings.filter((f) => f.ref.form === "4").reduce((n, f) => n + f.data.transactions.length, 0), amendments: q.filings.filter((f) => f.ref.form === "4/A").length, errors };
    results.push(r); args.onQuarter?.(r);
    if (filingRequests >= (args.maxFilings ?? Infinity)) break;
  }
  return { ...plan, notRegistered, plannedQuarters: quarters.length, fetchedQuarters, filingRequests, quarters: results,
    note: "SEC quarterly master indexes identify filings; official as-filed insider TSV datasets eliminate per-filing grant/exercise downloads where published. Unmatched rows and unpublished quarters use the original ownership XML. Counts and incomplete quarters are explicit. Raw sources are cached; complete coverage is skipped. Ongoing-quarter indexes refresh every 12h and are never marked complete before quarter end. Current issuer CIK mapping/current basket is not a point-in-time universe. Code P includes private purchases; inspect linked footnotes." };
  } finally { rmSync(lock, { force: true }); }
}

/** Read-only format contract for event studies. No providers, refreshes or synthetic XML. */
export function readInsiderHistory(symbols?: string[]) {
  const requested = symbols && new Set(symbols.map((s) => s.toUpperCase()));
  const dir = insiderHistoryDir(), filings = new Map<string, InsiderHistoryFiling>();
  const quarters: { quarter: string; complete: boolean; unresolved: number; indexFilings: number; observedAt: string; indexSource: string; datasetSource?: string }[] = [];
  for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-Q[1-4]\.json$/.test(f)).sort() : []) {
    const q = JSON.parse(readFileSync(join(dir, file), "utf8")) as InsiderQuarter;
    if (q.version !== 1) throw new Error("Unsupported insider history version");
    if (requested && !q.targets.some((t) => requested.has(t.symbol))) continue;
    const { quarter, complete, unresolved, indexFilings, observedAt, indexSource, datasetSource } = q;
    quarters.push({ quarter, complete, unresolved, indexFilings, observedAt, indexSource, datasetSource });
    for (const f of q.filings) if (!requested || f.symbols.some((s) => requested.has(s))) {
      const key = `${f.cik}:${f.ref.accession}`, prior = filings.get(key);
      filings.set(key, prior ? { ...f, symbols: [...new Set([...prior.symbols, ...f.symbols])] } : f);
    }
  }
  return { missing: !quarters.length, quarters, filings: [...filings.values()],
    purchaseRows: [...filings.values()].filter((f) => f.ref.form === "4").reduce((n, f) => n + f.data.transactions.length, 0),
    note: "Historical code-P acquired non-derivative rows plus every relevant 4/A. Partial coverage is explicit; no purchases is not evidence of no filings. SEC bulk extracts are not full filings; links, referenced footnotes and source datasets retained. Unknown old 10b5-1 flags remain labelled unreported." };
}

export function insiderHistoryClusters(symbols?: string[], days = 30) {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("History cluster days must be an integer from 1 to 365");
  const history = readInsiderHistory(symbols), requested = symbols && new Set(symbols.map((s) => s.toUpperCase()));
  const members = [...new Set(history.filings.flatMap((f) => f.symbols.filter((s) => !requested || requested.has(s)).map((symbol) => `${symbol}\t${f.cik}`)))];
  const events: { symbol: string; cik: string; date: string; independentPurchaseGroups: number; company: string; purchases: (Purchase & { source: string; planFlagReported?: boolean; footnotes?: Record<string, string>; remarks?: string; dataset?: string })[] }[] = [];
  for (const member of members) {
    const [symbol, cik] = member.split("\t") as [string, string];
    const parsed = history.filings.filter((f) => f.cik === cik && f.symbols.includes(symbol));
    for (const date of [...new Set(parsed.map((f) => f.ref.filed))].sort()) {
      const since = new Date(Date.parse(date) - days * DAY).toISOString().slice(0, 10), available = parsed.filter((f) => f.ref.filed <= date);
      const now = purchaseCluster(available, since, date), prior = purchaseCluster(available.filter((f) => f.ref.filed < date), since, date);
      if (now.independentPurchaseGroups >= 2 && prior.independentPurchaseGroups < 2) events.push({ symbol, cik, date, independentPurchaseGroups: now.independentPurchaseGroups, company: available.at(-1)!.company,
        purchases: now.purchases.map((p) => {
          const f = parsed.find((f) => f.ref.accession === p.accession)!;
          return { ...p, source: f.source, planFlagReported: f.planFlagReported, ...(f.footnotes ? { footnotes: f.footnotes } : {}), ...(f.remarks ? { remarks: f.remarks } : {}), ...(f.dataset ? { dataset: f.dataset } : {}) };
        }) });
    }
  }
  return { ...history, clusterDays: days, events: events.sort((a, b) => b.date.localeCompare(a.date) || a.symbol.localeCompare(b.symbol)),
    definition: "First public filing-date crossing to two independent reporting groups, with code-P purchase dates within the rolling calendar-day window. Amendments are considered only when already filed and only for possible original filings. Filing date is not the transaction date; forward price studies must start at the first close strictly after filing." };
}

export function insiderHistoryView(symbols: string[] | undefined, args: { days?: number; detail?: boolean; limit?: number; offset?: number } = {}) {
  const result = insiderHistoryClusters(symbols, args.days ?? 30), offset = args.offset ?? 0, limit = args.limit ?? 10;
  const rows = result.events.slice(offset, offset + limit).map((e) => args.detail ? e : { symbol: e.symbol, cik: e.cik, company: e.company, date: e.date, independentPurchaseGroups: e.independentPurchaseGroups,
    owners: [...new Map(e.purchases.flatMap((p) => p.owners).map((o) => [o.cik, o])).values()], purchaseRows: e.purchases.length,
    shares: e.purchases.reduce((n, p) => n + p.transaction.shares, 0), valueWherePriceReported: e.purchases.reduce((n, p) => n + p.transaction.shares * (p.transaction.price ?? 0), 0),
    rowsMissingPrice: e.purchases.filter((p) => p.transaction.price === undefined).length, sources: [...new Set(e.purchases.map((p) => p.source))] });
  const raw = args.detail && symbols?.length === 1 ? [...result.filings].sort((a, b) => b.ref.filed.localeCompare(a.ref.filed)) : undefined;
  return { missing: result.missing, quarters: result.quarters, purchaseRows: result.purchaseRows, storedFilings: result.filings.length,
    amendmentFilings: result.filings.filter((f) => f.ref.form === "4/A").length,
    purchaseRowsMissingIdentity: result.filings.filter((f) => f.ref.form === "4" && (!f.data.owners.length || f.data.owners.some((o) => !o.cik || !o.name))).reduce((n, f) => n + f.data.transactions.length, 0),
    ...(raw ? { filings: raw.slice(offset, offset + limit), filingPresentation: { returned: raw.slice(offset, offset + limit).length, total: raw.length, omitted: raw.length - raw.slice(offset, offset + limit).length,
      nextOffset: offset + limit < raw.length ? offset + limit : null } } : {}), clusterDays: result.clusterDays, clustersFound: result.events.length, events: rows,
    presentation: { returned: rows.length, omitted: result.events.length - rows.length, offset, nextOffset: offset + rows.length < result.events.length ? offset + rows.length : null,
      summarized: args.detail ? "Full transaction evidence for returned events." : "Per-event purchase rows summarized to people, share/known-value totals and filing links.",
      request: "Use insiders({mode:'history',symbol,detail:true,offset,limit}) for separately paged stored purchase/amendment filings, including unclustered or uncertain originals, plus full event evidence. readInsiderHistory(symbols) exports full ParsedFiling-compatible records plus scope and source evidence for event-study code." },
    definition: result.definition, note: result.note };
}

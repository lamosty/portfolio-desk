import { politeFetch, politeResponseRefusal, PoliteRefusal } from "./polite-http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deskTimeZone, config } from "../config";
import { cachedDataOnly, requireProviderAccess, withCachedData } from "./access";
import { companyFor, LATE_FILING_FORMS, lateFilingDescription, newsForm4, secFetch } from "./sec";

const TTL = 5 * 60_000;
const WIRE_TTL = 60 * 60_000;
// Reviewed public issuer feed, independent of any portfolio. See docs/news-sources.md.
const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, e => {
  const named: Record<string,string> = { "&amp;":"&", "&lt;":"<", "&gt;":">", "&quot;":'"', "&apos;":"'" };
  const n = e.startsWith("&#x") ? parseInt(e.slice(3,-1),16) : Number(e.slice(2,-1));
  return named[e] ?? (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : e);
});
const tag = (s: string, name: string) => decode(s.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"))?.[1] ?? "").trim();
const plain = (s: string) => s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
const attr = (s: string, name: string) => decode(s.match(new RegExp(`\\b${name}=["']([^"']*)["']`, "i"))?.[1] ?? "");
const companyName = (s: string) => s.toLowerCase().replace(/\/[^/]*\/$/g, "").replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/(?:\s+(?:inc|incorporated|corp|corporation|co|company|ltd|limited|plc))+$/g, "");
const urlKey = (s: string) => { const u = new URL(s); u.hash = ""; for (const k of [...u.searchParams.keys()]) if (/^utm_|^feedref$/i.test(k)) u.searchParams.delete(k); return u.toString(); };

export type FeedEntry = { headline: string; link: string; publishedAt: string | null; issuer: string; tickers: string[]; form?: string; accession?: string; items: string[] };
/** Dates without a time zone stay absent; no local-midnight or filing-date substitution. */
export function parseNewsFeed(xml: string): { entries: FeedEntry[]; undated: number } {
  if (!/<(?:\w+:)?(?:feed|rss|RDF)\b/i.test(xml) || !/<\/(?:\w+:)?(?:feed|rss|RDF)>\s*$/i.test(xml)) throw new Error("Not a complete RSS/Atom feed");
  const entries: FeedEntry[] = [];
  for (const m of xml.matchAll(/<(?:\w+:)?(entry|item)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1>/gi)) {
    const s = m[2]!, form = tag(s,"filing-type") || attr(s.match(/<category\b[^>]*label=["']form type["'][^>]*\/?\s*>/i)?.[0] ?? "", "term");
    const links = [...s.matchAll(/<(?:\w+:)?link\b[^>]*\/?\s*>/gi)].map(m=>m[0]);
    const link = tag(s,"filing-href") || links.filter(l=>!attr(l,"rel") || attr(l,"rel")==="alternate").map(l=>attr(l,"href")).find(Boolean) || tag(s,"link");
    if (!link || !/^https?:\/\//i.test(link)) continue;
    try { new URL(link); } catch { continue; }
    const rawDate = tag(s,"published") || tag(s,"pubDate") || tag(s,"dc:date") || tag(s,"updated");
    const time = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|EST|EDT))$/i.test(rawDate) ? Date.parse(rawDate) : NaN;
    entries.push({ headline: plain(tag(s,"title")), link, publishedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
      issuer: tag(s,"dc:contributor") || tag(s,"author"), tickers: [...s.matchAll(/<category\b[^>]*domain=["'][^"']*\/rss\/stock["'][^>]*>([\s\S]*?)<\/category>/gi)].map(m=>decode(m[1]!).trim().split(":").at(-1)!.toUpperCase()),
      ...(form ? { form, accession: tag(s,"accession-number") } : {}), items: [...new Set((tag(s,"items-desc").match(/[1-9]\.\d{2}/g) ?? []))] });
  }
  return { entries, undated: entries.filter(e=>!e.publishedAt).length };
}

export function newsEastern(utc: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone:"America/New_York", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23", timeZoneName:"short" }).formatToParts(new Date(utc)).map(p=>[p.type,p.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`;
}
export type NewsItem = { headline: string; source: string; publishedAt: string; publishedET: string; link: string; symbols: string[]; symbolMatch: "issuer" | "SEC CIK"; form?: string; accession?: string; items: string[]; description?: string; purchases?: Awaited<ReturnType<typeof newsForm4>>; alsoSeenAt?: { source: string; link: string; publishedAt: string }[] };
/** Filing identity wins over generic titles; cross-source headline matching is only for releases. */
export function deduplicateNews(items: NewsItem[]): NewsItem[] {
  const out: NewsItem[] = [];
  for (const item of [...items].sort((a,b)=>b.publishedAt.localeCompare(a.publishedAt))) {
    const old = out.find(x=>{
      if (x.form || item.form) return x.accession && item.accession ? x.accession===item.accession : x.form===item.form && urlKey(x.link)===urlKey(item.link);
      return urlKey(x.link)===urlKey(item.link) || x.source!==item.source && x.headline.normalize("NFKC").toLowerCase()===item.headline.normalize("NFKC").toLowerCase() && x.publishedAt.slice(0,10)===item.publishedAt.slice(0,10) && x.symbols.some(s=>item.symbols.includes(s));
    });
    if (!old) { out.push({...item,symbols:[...item.symbols]}); continue; }
    old.symbols = [...new Set([...old.symbols,...item.symbols])].sort();
    if (item.link !== old.link || item.source !== old.source) (old.alsoSeenAt ??= []).push({source:item.source,link:item.link,publishedAt:item.publishedAt});
  }
  return out.sort((a,b)=>b.publishedAt.localeCompare(a.publishedAt) || a.link.localeCompare(b.link));
}

const hostFailure = (status: number) => status===0 || status===403 || status===429 || status>=500;
type FeedPause = { refusedAt?: number; retryAt?: number; note: string };
type CachedFeed = { at: number; xml?: string; error?: string; hostUnavailable?: boolean; pause?: FeedPause };
export function localTime(at: number) {
  const options = { timeZone: deskTimeZone() };
  const time = new Intl.DateTimeFormat("en-GB", { ...options, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  const date = new Intl.DateTimeFormat("en-GB", { ...options, day: "numeric", month: "short", year: "numeric" }).format(at);
  return `${time} on ${date} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")} time`;
}
function sourcePause(source: string, e: PoliteRefusal): FeedPause {
  const happened = e.reason === "block page" ? `${source} blocked the desk with an access-check page`
    : `${source} refused ${e.reason === "refused earlier in this run" ? "an earlier request" : "the request"}${e.status ? ` (HTTP ${e.status})` : ""}`;
  const note = `${happened}${Number.isFinite(e.refusedAt) ? ` at ${localTime(e.refusedAt!)}` : ""}; ${Number.isFinite(e.retryAt)
    ? `the desk retries after ${localTime(e.retryAt!)}.` : "the desk is waiting for the source cooldown before retrying."}${source === "GlobeNewswire" ? " SEC filings are unaffected by this pause." : " Other sources are unaffected by this pause."}`;
  return { refusedAt: e.refusedAt, retryAt: e.retryAt, note };
}
async function feed(url: string, sec: boolean, source: string, unavailableHosts: Map<string, FeedPause | undefined>): Promise<CachedFeed & {cached:boolean}> {
  const host = new URL(url).hostname;
  const dir = join(config().dataDir,"cache","news"), file = join(dir,createHash("sha256").update(url).digest("hex")+".json");
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file,"utf8")) as CachedFeed;
    const ttl = source === "GlobeNewswire" ? WIRE_TTL : TTL;
    // A short rate-limit pause may end before the feed lifetime; let the gate
    // decide the next attempt then rather than extending its cooldown in cache.
    if (cachedDataOnly() || Date.now()-c.at<ttl && !(c.pause?.retryAt !== undefined && c.pause.retryAt <= Date.now())) {
      if (c.hostUnavailable && (!unavailableHosts.has(host) || c.pause)) unavailableHosts.set(host,c.pause);
      return {...c,cached:true};
    }
  }
  // A down host must not consume another timeout for every holding. Usable caches above
  // still return, and other hosts are independent. Retry next invocation, not in a loop.
  if (unavailableHosts.has(host)) {
    const pause = unavailableHosts.get(host);
    return {at:Date.now(),error:pause?.note ?? "Refresh skipped after source outage in this call",pause,cached:false};
  }
  requireProviderAccess(sec?"SEC":"News RSS"); mkdirSync(dir,{recursive:true});
  const fetchedAt = Date.now();
  let result: CachedFeed, status = 0;
  try {
    // All RSS reads share the machine's honest host gate.
    const r = sec ? await secFetch(url) : await politeFetch(url,{headers:{Accept:"application/rss+xml, application/atom+xml, application/xml, text/xml"},signal:AbortSignal.timeout(30_000)});
    status = r.status;
    const refusal = politeResponseRefusal(r);
    if (refusal) throw refusal;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const xml=await r.text();parseNewsFeed(xml);result={at:fetchedAt,xml};
  } catch(e) {
    const pause = e instanceof PoliteRefusal ? sourcePause(source,e) : undefined;
    result={at:Date.now(),error:pause?.note ?? (e instanceof Error && /^HTTP \d+$/.test(e.message) ? e.message : "Feed unavailable or invalid"),hostUnavailable:!!pause || hostFailure(status) || e instanceof Error && ["TimeoutError","AbortError"].includes(e.name),...(pause ? {pause} : {})};
  }
  if (result.hostUnavailable) unavailableHosts.set(host,result.pause);
  writeFileSync(file,JSON.stringify(result)); return {...result,cached:false};
}

/** Which issuer feeds `news` reads for the wanted symbols: the installation's reviewed
 * `resultsIr` RSS feeds; an HTML listing there is read only by the results watch. Funds and bitcoin publish no company
 * releases, so they are left out of "not reviewed" rather than reported as missing a review. */
export function issuerCoverage(wanted: string[], reviewed: Record<string,{format:string}>, isFund: (symbol: string) => boolean) {
  return {
    rss: wanted.filter(s => reviewed[s]?.format === "rss"),
    listingOnly: wanted.filter(s => reviewed[s] && reviewed[s].format !== "rss"),
    unreviewed: wanted.filter(s => !reviewed[s] && !isFund(s) && !/^(?:BTC|ETH)(?:-?USD)?$/.test(s)),
  };
}

export async function newsFeed(symbols: string[], since: string, limit = 50) {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(since) || !Number.isFinite(Date.parse(since))) throw new Error("since must be an ISO time with a time zone");
  since = new Date(since).toISOString();
  const observedAt = new Date().toISOString(), wanted=[...new Set(symbols.map(s=>s.trim().toUpperCase()).filter(Boolean))];
  const items: NewsItem[] = [], coverage: { source:string; symbols:string[]; status:string; url?:string; observedAt?:string; cached?:boolean; entries?:number; undated?:number; oldestAvailable?:string|null; windowTruncated?:boolean; error?:string }[] = [];
  const issuers = new Map<string,{name:string;symbols:string[]}>(), unavailableHosts = new Map<string, FeedPause | undefined>();
  const sourcePauses = new Map<string,{source:string;until:string|null;note:string}>();
  let lookupUnavailable = false;
  for (const symbol of wanted) {
    if (lookupUnavailable) { coverage.push({source:"SEC EDGAR",symbols:[symbol],status:"error",error:"Issuer lookup unavailable"});continue; }
    try {
      const co=await companyFor(symbol);
      if (co) { const row=issuers.get(co.cik);if(row)row.symbols.push(symbol);else issuers.set(co.cik,{name:co.name,symbols:[symbol]}); }
      else coverage.push({source:"SEC EDGAR",symbols:[symbol],status:"not_registered"});
    } catch { lookupUnavailable = true; coverage.push({source:"SEC EDGAR",symbols:[symbol],status:"error",error:"Issuer lookup unavailable"}); }
  }
  async function read(url:string, source:string, aliases:string[], cik?:string, issuer?:string) {
    let c;
    try { c=await feed(url,!!cik,source,unavailableHosts); } catch { coverage.push({source,symbols:aliases,url,status:"error",error:"No cached feed; refresh unavailable"}); return; }
    if (c.pause && (c.pause.retryAt === undefined || c.pause.retryAt > Date.now())) sourcePauses.set(source,{source,until:c.pause.retryAt === undefined ? null : new Date(c.pause.retryAt).toISOString(),note:c.pause.note});
    if (!c.xml) { coverage.push({source,symbols:aliases,url,status:"error",observedAt:new Date(c.at).toISOString(),cached:c.cached,error:c.error});return; }
    let parsed;
    try { parsed=parseNewsFeed(c.xml); } catch { coverage.push({source,symbols:aliases,url,status:"error",error:"Cached feed invalid"});return; }
    const dates=parsed.entries.flatMap(e=>e.publishedAt?[e.publishedAt]:[]).sort();
    coverage.push({source,symbols:aliases,url,status:"ok",observedAt:new Date(c.at).toISOString(),cached:c.cached,entries:parsed.entries.length,undated:parsed.undated,oldestAvailable:dates[0]??null,windowTruncated:parsed.entries.length>=(cik?100:20) && (dates[0]??observedAt)>since});
    for (const e of parsed.entries) {
      if (!e.publishedAt || e.publishedAt<since || e.publishedAt>observedAt || !e.headline) continue;
      if (cik && !/^(8-K|6-K|4)(\/A)?$/.test(e.form??"") && !LATE_FILING_FORMS.includes(e.form??"")) continue;
      const late = cik && e.form ? lateFilingDescription(e.form) : undefined;
      if (!cik && source==="GlobeNewswire" && (!e.issuer || companyName(e.issuer)!==companyName(issuer!))) continue;
      const row: NewsItem = {headline:e.headline,source,publishedAt:e.publishedAt,publishedET:newsEastern(e.publishedAt),link:e.link,symbols:aliases,symbolMatch:cik?"SEC CIK":"issuer",items:e.items,...(e.form?{form:e.form,accession:e.accession}:{}),...(late?{description:late}:{})};
      if (cik && /^4(?:\/A)?$/.test(e.form!)) {
        try {
          const getPurchase=()=>newsForm4(cik,e.accession!);
          const purchases=await (unavailableHosts.has("www.sec.gov") ? withCachedData(getPurchase) : getPurchase());
          if(!purchases.transactions.length)continue;row.purchases=purchases;
        } catch (error) {
          const status = error instanceof Error ? error.message.match(/^SEC EDGAR (\d{3}) for /)?.[1] : undefined;
          if (status ? hostFailure(Number(status)) : error instanceof Error && ["TimeoutError","AbortError","TypeError"].includes(error.name)) unavailableHosts.set("www.sec.gov",undefined);
          coverage.push({source:"SEC Form 4",symbols:aliases,status:"error",url:e.link,error:"Purchase XML unavailable"});continue;
        }
      }
      items.push(row);
    }
  }
  for (const [cik,co] of issuers) {
    await read(`https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&owner=include&count=100&output=atom`,"SEC EDGAR",co.symbols,cik);
    await read(`https://www.globenewswire.com/RssFeed/keyword/${encodeURIComponent(companyName(co.name))}/feedTitle/news`,"GlobeNewswire",co.symbols,undefined,co.name);
  }
  // The installation's reviewed issuer feeds (desk.config.json resultsIr, shared with the results watch). Loaded
  // lazily: results-ir imports this module's feed parser. An HTML listing is read only by the results watch.
  const { resultsIrSources } = await import("../results-ir"), { knownFund } = await import("../grade");
  let reviewed: Record<string,{url:string;format:string}> = {};
  try { reviewed = resultsIrSources(); } catch (e) { coverage.push({source:"Issuer IR",symbols:wanted,status:"error",error:e instanceof Error?e.message:"resultsIr invalid"}); }
  const plan = issuerCoverage(wanted, reviewed, s => knownFund(s));
  for (const symbol of plan.rss) await read(reviewed[symbol]!.url,`${symbol} issuer RSS`,[symbol]);
  for (const symbol of plan.listingOnly) coverage.push({source:"Issuer IR",symbols:[symbol],url:reviewed[symbol]!.url,status:"results_watch_only"});
  const unreviewed=plan.unreviewed;
  if (unreviewed.length) coverage.push({source:"Issuer IR",symbols:unreviewed,status:"not_reviewed"});
  const all=deduplicateNews(items), cap=Math.max(1,Math.min(200,Math.trunc(limit)));
  return {observedAt,since,symbols:wanted,items:all.slice(0,cap),totalItems:all.length,limit:cap,truncated:all.length>cap,duplicatesRemoved:items.length-all.length,coverage,sourcePauses:[...sourcePauses.values()],creditsUsed:0,windowNotStarted:since>observedAt,
    note:"Raw primary-source metadata only. SEC newest 100 issuer filings, 8-K/6-K, notifications of late filing (NT 10-K/10-Q/20-F, described in plain words) and amendments; Form 4 non-derivative acquired code-P transactions as filed, including amendments, not inferred independent purchases. GlobeNewswire issuer contributor must match the SEC issuer name; mere ticker mentions/law-firm releases are excluded. Feeds are bounded snapshots, not archives; oldestAvailable/windowTruncated, undated entries and failed or unreviewed coverage remain explicit. Other company IR feeds and excluded wires still need web research. See docs/news-sources.md for reviewed terms."};
}

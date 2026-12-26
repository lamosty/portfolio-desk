import { existsSync } from "node:fs";
import { join } from "node:path";
import { saveLevelJson } from "../level-watch";
import { ownedText } from "../idea-journal";

export type Source = { id: string; kind: "aws" | "google" | "statuspage" | "status-rss" | "cisa" | "fred" | "qqq" | "bitcoin" | "news" | "x" | "funding" | "stablecoins" | "halts" | "broad-news" | "jpx"; url?: string; enabled: boolean; reason?: string; withdrawalOnly?: boolean; partial?: string };
export const defaults = {
  version: 1 as const, provisional: true, deliverTo: "lead" as "lead" | "owner", severity: "strict" as "strict" | "broad",
  interrupt: { startMinute: 420, endMinute: 1380 },
  hysteresis: { vix: 2, term: 0.5, qqq: 0.5, spread: 0.1, bitcoin: 2, depeg: 0.005 },
  stressSteps: { vix:[25,30,40,50], qqq:[3,4,7,10], spread:[0.5,0.75,1.5,2], bitcoin:[10,15,20] },
  // Retained 2019/2020 diagnostics cross these; the tested quarter ends alone do not.
  funding: { sofrAdminGap: 0.75, dispersion: 1.5, repoUsdBillions: 100, repoBaselineRatio: 3, repoConsecutiveDays: 2 },
  stablecoins: { deviation: 0.01, durationMinutes: 30, maxObservationGapMinutes: 15, assets: ["USDT", "USDC"], coinbase: "https://api.exchange.coinbase.com/products", kraken: "https://api.kraken.com/0/public", bitstamp:"https://www.bitstamp.net/api/v2/order_book/usdcusd/?group=1" },
  haltCodes: ["MWC1", "MWC2", "MWC3"],
  severityMap: { google: ["high", "SERVICE_DISRUPTION"], statuspage: ["major", "critical"], awsDisruptionStatus: [] as number[] },
  dailyStarts: 4, outageHours: 2, failureHours: 6,
  thresholds: { cashPct: 10, normal: { vix: 30, qqqDrop: 4, spreadRise: 0.75 }, tight: { vix: 25, qqqDrop: 3, spreadRise: 0.5 }, bitcoinDrop: 10 },
  words: {
    incident: ["outage", "cyberattack", "ransomware", "hack", "hacked", "halted", "halt"],
    institution: ["bank", "exchange", "clearing", "payment", "Visa", "Mastercard", "SWIFT", "Fedwire", "AWS", "Azure", "Cloudflare", "Coinbase", "Kraken", "Nasdaq", "NYSE", "JPX"],
    core: ["compute", "EC2", "virtual machine", "storage", "S3", "EBS", "network", "networking", "DNS", "identity", "IAM", "payment", "trading", "exchange", "Fedwire", "FedACH", "FedNow", "multiple services", "cloud", "connectivity"],
    severe: ["major", "critical", "service disruption", "service unavailable", "service interruption"],
    resolved: ["resolved", "restored", "mitigated", "operating normally"],
    nasdaqRoutine: ["listing", "IPO", "security addition", "security deletion", "symbol change", "name change"],
    nasdaqProblem: ["halt", "halted", "trading suspended", "outage", "system issue", "system problem", "degraded", "delayed", "unable to", "connectivity"],
    finance: ["finance", "financial", "bank", "payment", "cloud", "exchange"],
    exploitation: ["active exploitation", "actively exploited", "actively exploiting", "exploited in the wild"],
    joint: ["joint", "coauthored", "co-authored"],
    withdrawal: ["withdrawal", "withdrawals", "cash out", "sending funds"],
    confirmedDisruption: ["shipping stopped", "shipping halted", "shipping suspended", "blockade imposed", "blockade enforced", "fab shut down", "fab shutdown", "production halted", "production suspended"],
    geopolitical: ["Hormuz", "Taiwan", "semiconductor", "chip", "TSMC"],
    namedInstitutions: ["Silicon Valley Bank", "Signature Bank", "First Republic", "Credit Suisse", "JPMorgan", "Bank of America", "Goldman Sachs", "Citigroup", "Deutsche Bank", "UBS", "Coinbase", "Kraken", "Binance", "Visa", "Mastercard", "SWIFT", "Fedwire", "AWS", "Azure", "Google Cloud", "Cloudflare", "Nasdaq", "NYSE", "Cboe", "JPX", "TSMC", "Taiwan", "Hormuz"],
    marketHalt: ["market-wide circuit breaker", "market wide circuit breaker", "market-wide trading halt", "market wide trading halt", "all markets halted"],
  },
  sources: [
    { id: "aws", kind: "aws", url: "https://health.aws.amazon.com/public/currentevents", enabled: true },
    { id: "azure", kind: "status-rss", url: "https://azure.status.microsoft/en-us/status/feed/", enabled: true },
    { id: "google", kind: "google", url: "https://status.cloud.google.com/incidents.json", enabled: true },
    { id: "cloudflare", kind: "statuspage", url: "https://www.cloudflarestatus.com/api/v2/incidents.json", enabled: true },
    { id: "coinbase-status", kind: "statuspage", url: "https://status.coinbase.com/api/v2/incidents.json", enabled: true, withdrawalOnly: true },
    { id: "kraken-status", kind: "statuspage", url: "https://status.kraken.com/api/v2/incidents.json", enabled: true, withdrawalOnly: true },
    { id: "nasdaq", kind: "status-rss", url: "https://www.nasdaqtrader.com/rss.aspx?feed=systemstatus", enabled: true },
    { id: "nasdaq-halts", kind: "halts", url: "https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts", enabled: true },
    { id: "jpx", kind: "jpx", url: "https://www.jpx.co.jp/english/rss/markets_news.xml", enabled: true, partial: "English market-news feed; not all Japanese-only notices or Asian venues." },
    ...["ibkr", "nyse", "cboe", "fedwire-fedach-fednow"].map(id => ({ id, kind: "status-rss", enabled: false, reason: "No verified free machine-readable status endpoint; HTML is excluded." })),
    { id: "cisa-advisories", kind: "cisa", url: "https://www.cisa.gov/cybersecurity-advisories/all.xml", enabled: true },
    { id: "cisa-news", kind: "cisa", url: "https://www.cisa.gov/news.xml", enabled: true },
    { id: "cisa-directives", kind: "cisa", enabled: false, reason: "No dedicated free directives feed verified; news feed provides partial directive coverage only." },
    { id: "fred", kind: "fred", url: "https://api.stlouisfed.org/fred/series/observations", enabled: true, partial: "Daily delayed data. Requires a FRED key. Spread history is limited." },
    { id: "nyfed", kind: "funding", url: "https://markets.newyorkfed.org/api", enabled: true, partial: "Daily delayed diagnostics; revisions are not publication-time archives. Post-July-2021 daily Repo accepted amounts measure SRF usage; the srf security-type cross-check currently returns empty." },
    { id: "stablecoins", kind: "stablecoins", enabled: true, partial: "USDT: Coinbase and Kraken. USDC: Bitstamp and Kraken; no Coinbase USDC/USD book. Ten-minute samples are not continuous ticks." },
    { id: "qqq", kind: "qqq", enabled: true },
    { id: "bitcoin", kind: "bitcoin", url: "https://api.exchange.coinbase.com/products/BTC-USD", enabled: true },
    { id: "gdelt", kind: "broad-news", url: "https://api.gdeltproject.org/api/v2/doc/doc", enabled: false, reason: "Enable after tests and a successful live source poll.", partial: "GDELT Project: one query per poll rotates institution incidents, market halts and confirmed disruption. Each branch is checked every 30 minutes over a 40-minute window, capped at 250 results per query. Headline matching is English only. First-seen times are not publication times; headlines are leads requiring confirmation, not confirmed incidents. No complete breaking-news coverage." },
    { id: "desk-news", kind: "news", enabled: true, partial: "Stored issuer/SEC headlines only; stale collection remains unavailable." }, { id: "local-x", kind: "x", enabled: true, partial: "Stored posts only; not continuous X surveillance." },
    { id: "european-venues", kind: "status-rss", enabled: false, reason: "European trading/clearing status endpoints have not been verified." },
  ] as Source[],
};
export type WatchConfig = typeof defaults;
export function readConfig(root: string): WatchConfig {
  const file = join(root, "config.json");
  if (!existsSync(file)) saveLevelJson(root, "config.json", defaults);
  const c = JSON.parse(ownedText(file)) as WatchConfig;
  if (Object.hasOwn(c, "ownerLead") || Object.hasOwn(c, "healthLead")) throw new Error("Black-swan leads now live in desk.config.json lead/buildLead; remove ownerLead and healthLead from black-swan/config.json.");
  // Existing installations predate the Nasdaq filter. Supply only its new lists
  // in memory; keep private policy on disk and validation of older fields intact.
  for (const k of ["nasdaqRoutine", "nasdaqProblem"] as const) {
    if (c.words && c.words[k] === undefined) c.words[k] = [...defaults.words[k]];
  }
  if (c.version !== 1 || !["lead", "owner"].includes(c.deliverTo) || !["strict", "broad"].includes(c.severity)
    || !Number.isInteger(c.dailyStarts) || c.dailyStarts < 1 || c.dailyStarts > 4 || !Number.isFinite(c.outageHours) || c.outageHours < 0
    || !Number.isFinite(c.failureHours) || c.failureHours < 6 || !Array.isArray(c.sources) || new Set(c.sources.map(s=>s.id)).size !== c.sources.length
    || c.sources.some(s=>!/^[a-z0-9][a-z0-9-]{0,60}$/.test(s.id) || typeof s.enabled !== "boolean" || !["aws","google","statuspage","status-rss","cisa","fred","qqq","bitcoin","news","x","funding","stablecoins","halts","broad-news","jpx"].includes(s.kind)
      || s.url !== undefined && (new URL(s.url).protocol !== "https:" || new URL(s.url).username || new URL(s.url).password))
    || Object.values(c.words).some(a=>!Array.isArray(a) || a.some(w=>typeof w !== "string" || !w.trim()))
    || Object.keys(defaults.words).some(k=>!Array.isArray(c.words[k as keyof typeof c.words]))
    || [c.thresholds?.cashPct, c.thresholds?.bitcoinDrop, ...Object.values(c.thresholds?.normal ?? {}), ...Object.values(c.thresholds?.tight ?? {})].some(n=>typeof n !== "number" || !Number.isFinite(n) || n <= 0)
    || ["vix","qqqDrop","spreadRise"].some(k=>!Number.isFinite(c.thresholds?.normal?.[k as "vix"]) || !Number.isFinite(c.thresholds?.tight?.[k as "vix"]))
    || [c.interrupt?.startMinute,c.interrupt?.endMinute].some(n=>!Number.isInteger(n)||n<0||n>1439)||c.interrupt.startMinute>c.interrupt.endMinute
    || Object.keys(defaults.hysteresis).some(k=>!Number.isFinite(c.hysteresis?.[k as "vix"])||c.hysteresis[k as "vix"]<=0)
    || Object.keys(defaults.funding).some(k=>!Number.isFinite(c.funding?.[k as "dispersion"])||c.funding[k as "dispersion"]<=0)
    || Object.keys(defaults.stressSteps).some(k=>!Array.isArray(c.stressSteps?.[k as "vix"])||c.stressSteps[k as "vix"].some(n=>!Number.isFinite(n)||n<=0))
    || !Array.isArray(c.haltCodes)||!Array.isArray(c.severityMap?.google)||!Array.isArray(c.severityMap?.statuspage)||!Array.isArray(c.severityMap?.awsDisruptionStatus)
    || [c.stablecoins?.deviation,c.stablecoins?.durationMinutes,c.stablecoins?.maxObservationGapMinutes].some(n=>!Number.isFinite(n)||n<=0)) throw new Error("Invalid black-swan private config.");
  return c;
}

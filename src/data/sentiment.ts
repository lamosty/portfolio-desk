import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { politeFetch, PoliteRefusal } from "./polite-http";

export const CRYPTO_SENTIMENT_URL = "https://api.alternative.me/fng/?limit=0&format=json";
const reviewedAt = "2026-10-30";
export const FRED_SENTIMENT_GAUGES = [
  { id: "vix", name: "VIX", series: ["VIXCLS"], units: "index", scope: "S&P 500 option-implied 30-day volatility, not a retail survey." },
  { id: "vix-term-ratio", name: "VIX / three-month VIX", series: ["VIXCLS", "VXVCLS"], units: "ratio", scope: "Same-date VIX / VIX3M; above 1 means near-term implied volatility exceeds three-month volatility." },
  { id: "high-yield-spread", name: "US high-yield spread", series: ["BAMLH0A0HYM2"], units: "percentage points", scope: "ICE BofA US high-yield option-adjusted spread; credit risk pricing, not retail flows." },
];
/** Permission to retrieve is separate from an HTTP 200. Disabled sources are never probed by the collector. */
export const SENTIMENT_SOURCES = [
  { id: "crypto-fear-greed", name: "Crypto Fear & Greed", source: "https://alternative.me/crypto/fear-and-greed-index/", terms: "https://alternative.me/crypto/fear-and-greed-index/#api", enabled: true,
    reason: "Published free API permits use with prominent attribution beside the data; explicit API access is offered. Data from Alternative.me.", scope: "Crypto sentiment, primarily bitcoin; not a survey of stock investors.", units: "index, 0–100", staleAfterDays: 2 },
  ...FRED_SENTIMENT_GAUGES.map(g => ({ ...g, source: `https://fred.stlouisfed.org/series/${g.series[0]}`,
    sourceLinks: g.series.map(id => `https://fred.stlouisfed.org/series/${id}`), terms: "https://fred.stlouisfed.org/docs/api/terms_of_use.html", enabled: false,
    reason: "FRED observations are unavailable in stored-only reads.", staleAfterDays: 4 })),
  ...["bullish", "neutral", "bearish"].map(kind => ({ id: `aaii-${kind}`, name: `AAII ${kind}`, source: "https://www.aaii.com/sentimentsurvey/sent_results", terms: "https://www.aaii.com/privacy/tos", enabled: false,
    reason: "One HTML probe returned 200 and a historical XLS link, but free automated archive use was not established. No XLS requested; unavailable pending permission review.", scope: "Weekly individual-investor expectations.", units: "%", staleAfterDays: 10 })),
  { id: "cboe-put-call", name: "CBOE put/call ratio", source: "https://www.cboe.com/us/options/market_statistics/daily/", terms: "https://www.cboe.com/terms", enabled: false,
    reason: "One terms probe returned 404; no data requested or alternate route tried. Free automated storage permission was not established.", scope: "Options activity includes institutions and hedges, not retail flows alone.", units: "ratio", staleAfterDays: 4 },
  { id: "finra-margin", name: "FINRA margin debt", source: "https://www.finra.org/rules-guidance/key-topics/margin-accounts/margin-statistics", terms: "https://www.finra.org/terms-of-use", enabled: false,
    reason: "Terms Restrictions (e) prohibit data mining, scraping and similar extraction tools. No data requested.", scope: "Monthly aggregate borrowing, not retail dip buying in real time.", units: "USD millions", staleAfterDays: 65 },
  ...["TQQQ", "SQQQ"].map(symbol => ({ id: `proshares-${symbol.toLowerCase()}`, name: `ProShares ${symbol} shares outstanding`, source: "https://www.proshares.com/resources/data-downloads", terms: "https://www.proshares.com/legal/terms-and-conditions", enabled: false,
    reason: "One terms probe returned 404; indexed issuer Copyright and Licenses terms require advance written permission to copy. No daily files requested.", scope: "Shares outstanding are not dollar flows; splits and creations/redemptions matter.", units: "shares", staleAfterDays: 4 })),
  { id: "cnn-fear-greed", name: "CNN Fear & Greed", source: "https://www.cnn.com/markets/fear-and-greed", terms: "https://www.cnn.com/terms", enabled: false,
    reason: "Previously refused scripted requests. Not probed again.", scope: "US stock sentiment composite.", units: "index", staleAfterDays: 2 },
].map(s => ({ ...s, reviewedAt }));
const readingSchema = z.object({ gauge: z.string(), date: z.iso.date(), value: z.number().finite(), source: z.url(), collectedAt: z.iso.datetime(), availableDate: z.iso.date(), components: z.array(z.object({ id: z.string(), date: z.iso.date(), value: z.number().finite(), source: z.url() })).optional() });
export type SentimentReading = z.infer<typeof readingSchema>;
export const sentimentRoot = (dataDir = config().dataDir) => join(dataDir, "sentiment");
function gaugeDir(root: string, gauge: string) {
  if (!SENTIMENT_SOURCES.some(s => s.id === gauge)) throw new Error("Unknown sentiment gauge.");
  return join(root, "readings", gauge);
}
export function readSentimentHistory(root: string, gauge: string): SentimentReading[] {
  if (FRED_SENTIMENT_GAUGES.some(g => g.id === gauge)) return [];
  const dir = gaugeDir(root, gauge);
  let files: string[];
  try { files = readdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error("Sentiment history cannot be read."); }
  return files.filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().map(file => {
    const r = readingSchema.parse(JSON.parse(readFileSync(join(dir, file), "utf8")));
    if (r.gauge !== gauge || file !== `${r.date}.json`) throw new Error("Sentiment history identity mismatch.");
    return r;
  });
}
/** Publish a complete file without replacing an existing observation, even with concurrent writers. */
export function saveImmutableSentiment(file: string, value: unknown) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    linkSync(temp, file);
  } finally { try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } }
}
/** First saved observation wins. Later issuer revisions are counted, never silently rewritten. */
export function appendSentiment(root: string, rows: SentimentReading[]) {
  let added = 0, revised = 0;
  for (const input of rows) {
    const row = readingSchema.parse(input), dir = gaugeDir(root, row.gauge);
    if (FRED_SENTIMENT_GAUGES.some(g => g.id === row.gauge)) throw new Error("FRED readings cannot be stored.");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${row.date}.json`);
    try { saveImmutableSentiment(file, row); added++; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const old = readingSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      if (old.value !== row.value || old.source !== row.source || old.availableDate !== row.availableDate) revised++;
    }
  }
  return { added, revised };
}
export function parseCryptoSentiment(body: unknown, collectedAt: string): SentimentReading[] {
  const parsed = z.object({ data: z.array(z.object({ value: z.string().regex(/^\d+$/), timestamp: z.string().regex(/^\d+$/) })).min(1), metadata: z.object({ error: z.unknown().optional() }).optional() }).parse(body);
  if (parsed.metadata?.error) throw new Error("Crypto sentiment provider returned an error.");
  const seen = new Set<string>();
  return parsed.data.map(item => {
    const value = Number(item.value), time = Number(item.timestamp) * 1000;
    if (value > 100 || !Number.isSafeInteger(time) || time < Date.UTC(2010, 0, 1) || time > Date.parse(collectedAt)) throw new Error("Invalid crypto sentiment reading.");
    const date = new Date(time).toISOString().slice(0, 10);
    if (seen.has(date)) throw new Error("Duplicate crypto sentiment date.");
    seen.add(date);
    return readingSchema.parse({ gauge: "crypto-fear-greed", date, value, availableDate: date, collectedAt, source: CRYPTO_SENTIMENT_URL });
  }).sort((a, b) => a.date.localeCompare(b.date));
}
export async function collectSentiment(root = sentimentRoot(), http: typeof politeFetch = politeFetch, now = new Date().toISOString()) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let result: { at: string; status: string; added?: number; revised?: number; reason?: string };
  try {
    const r = await http(CRYPTO_SENTIMENT_URL, { signal: AbortSignal.timeout(45_000) });
    if (!r.ok) { void r.body?.cancel(); result = { at: now, status: "unavailable", reason: `HTTP ${r.status}; no retry.` }; }
    else {
      // Bound the body even if a provider accidentally sends an endless stream.
      const reader = r.body?.getReader(); if (!reader) throw new Error("Empty response.");
      const chunks: Uint8Array[] = []; let length = 0;
      try { for (;;) { const x = await reader.read(); if (x.done) break; length += x.value.length; if (length > 5_000_000) throw new Error("Oversized response."); chunks.push(x.value); } }
      finally { void reader.cancel().catch(() => {}); }
      const rows = parseCryptoSentiment(JSON.parse(Buffer.concat(chunks).toString("utf8")), now);
      result = { at: now, status: "ok", ...appendSentiment(root, rows) };
    }
  } catch (e) { result = { at: now, status: "unavailable", reason: e instanceof PoliteRefusal ? "Source refused or is cooling down; no retry." : "Request, response or storage unavailable; no retry." }; }
  // Immutable run evidence, including revisions and failures; no raw transport messages.
  mkdirSync(join(root, "runs"), { recursive: true, mode: 0o700 });
  saveImmutableSentiment(join(root, "runs", `${now.replace(/[:.]/g, "-")}-${crypto.randomUUID()}.json`), result);
  return result;
}
/** Midrank ECDF: ties are not assigned arbitrarily to the fear/greed tails. */
export function sentimentPercentile(values: number[], value: number) {
  if (!values.length) return null;
  return 100 * (values.filter(v => v < value).length + .5 * values.filter(v => v === value).length) / values.length;
}

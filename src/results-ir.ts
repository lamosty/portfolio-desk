import { politeFetch, politeResponseRefusal } from "./data/polite-http";
import { parseNewsFeed, type FeedEntry } from "./data/news";
import type { WatchName } from "./results-watch";
import { config } from "./config";

// Reviewed issuer-owned metadata only. No wire mirrors, guessed URLs, browser
// impersonation or release-body requests. See docs/news-sources.md.
// The installation lists its reviewed issuers in desk.config.json `resultsIr`; absent means no IR reads.
export type ResultsIrSource = { url: string; format: "html" | "rss"; releasePath: string };
export function resultsIrSources(settings: Record<string, ResultsIrSource> | undefined = config().resultsIr): Record<string, ResultsIrSource> {
  const sources: Record<string, ResultsIrSource> = {};
  for (const [symbol, s] of Object.entries(settings ?? {})) {
    let ok = /^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(symbol) && (s?.format === "html" || s?.format === "rss") && typeof s.releasePath === "string" && s.releasePath.startsWith("/");
    try { ok &&= new URL(s.url).protocol === "https:"; } catch { ok = false; }
    if (!ok) throw new Error(`Results IR source for ${symbol} is invalid in desk.config.json resultsIr; no IR reads.`);
    sources[symbol] = { url: s.url, format: s.format, releasePath: s.releasePath };
  }
  return sources;
}

export function resultsIrWindow(name: WatchName, clock: { date: string; minute: number; active: boolean }) {
  if (!clock.active || name.date !== clock.date) return false;
  if (/before.*(?:open|market)/i.test(name.timing)) return clock.minute < 570;
  if (/after.*(?:close|market)/i.test(name.timing)) return clock.minute >= 960;
  if (/during.*market/i.test(name.timing)) return clock.minute >= 570 && clock.minute < 960;
  return true;
}

const plain = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
export function resultsIrLink(symbol: string, link: string, sources = resultsIrSources()) {
  const source = sources[symbol];
  if (!source) return false;
  try {
    const url = new URL(link), expected = new URL(source.url);
    return url.origin === expected.origin && url.pathname.startsWith(source.releasePath) && !url.username && !url.password;
  } catch { return false; }
}
/** Every release in a reviewed listing whose link is on the issuer's release path; the results watch narrows it
 * to results announcements, the news tool and the company-event scan read it whole. */
export function issuerReleases(symbol: string, body: string, sources = resultsIrSources()): FeedEntry[] {
  const source = sources[symbol];
  if (!source) return [];
  let entries: FeedEntry[];
  if (source.format === "rss") entries = parseNewsFeed(body).entries;
  else {
    if (!/<article\b/i.test(body)) throw new Error("IR listing format unavailable.");
    entries = [...body.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].flatMap(m => {
      const a = m[1]!.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
      const date = plain(m[1]!.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i)?.[1] ?? "");
      // Some listings' datetime omits its zone; use the printed EST/EDT instead.
      const time = /\b(?:EST|EDT|UTC|GMT)$/.test(date) ? Date.parse(date) : NaN;
      return a ? [{ headline: plain(a[2]!), link: new URL(a[1]!.replace(/&amp;/g, "&"), source.url).href,
        publishedAt: Number.isFinite(time) ? new Date(time).toISOString() : null, issuer: symbol, tickers: [symbol], items: [] }] : [];
    });
  }
  // Some issuer feeds print their own release links as http on the same host; the release itself is served over https.
  const host = new URL(source.url).host;
  return entries.map(e => /^http:\/\//i.test(e.link) && (() => { try { return new URL(e.link).host === host; } catch { return false; } })()
    ? { ...e, link: "https://" + e.link.slice(7) } : e).filter(e => resultsIrLink(symbol, e.link, sources));
}
export function resultsIrEntries(symbol: string, body: string, sources = resultsIrSources()): FeedEntry[] {
  return issuerReleases(symbol, body, sources).filter(e => {
    return /\b(?:reports|announces)\b/i.test(e.headline) && /\bresults\b/i.test(e.headline) && /\b(?:quarter|year|financial)\b/i.test(e.headline)
      && !/\b(?:to report|will report|conference call|date|schedule)\b/i.test(e.headline);
  });
}

export async function resultsIrText(url: string, signal: AbortSignal) {
  const response = await politeFetch(url, { headers: { Accept: "text/html, application/rss+xml, application/xml" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, { deadline: Date.now() + 20_000 });
  const refusal = politeResponseRefusal(response);
  if (refusal) throw refusal;
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error("IR listing unavailable."); }
  return response.text();
}

/** A reviewed holding's release headlines for the company-event scan, dated by New York day; none when no feed is
 * reviewed for it. A listing that can't be read throws, so the scan names it. */
export async function issuerHeadlines(symbol: string, signal: AbortSignal, sources = resultsIrSources(),
  read: (url: string, signal: AbortSignal) => Promise<string> = resultsIrText): Promise<{ title: string; date: string; url: string }[]> {
  const source = sources[symbol];
  if (!source) return [];
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
  return issuerReleases(symbol, await read(source.url, signal), sources)
    .flatMap(e => e.publishedAt ? [{ title: e.headline, date: day.format(new Date(e.publishedAt)), url: e.link }] : []);
}

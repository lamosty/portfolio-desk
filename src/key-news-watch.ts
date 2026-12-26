import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeskConfig } from "./config";
import { politeFetch } from "./data/polite-http";
import { feedEntries } from "./black-swan/sources";
import { SourceHttpError } from "./black-swan/failure";
import { notifyKeyRecoveryLead } from "./level-notify";
import { stressClock } from "./stress-watch";
import { queueStressWake, takeStressWake, validStressWake, type StressWakeState } from "./stress-wake";

const MINUTE = 60_000, HOUR = 3_600_000;
export const KEY_NEWS_SUBJECT = "key news";
export const KEY_NEWS_URGENT_SUBJECT = "key news urgent";
// Bitcoin Core publishes releases, security advisories and statements directly.
export const KEY_NEWS_CORE_FEED = { name: "Bitcoin Core", url: "https://bitcoincore.org/en/rss.xml" } as const;
export type KeyNewsFeed = { name: string; url: string; titlePrefix?: string };
export const KEY_NEWS_DEFAULT_MINUTES = 10;
export const KEY_NEWS_SEEN_LIMIT = 2000;
export const KEY_NEWS_STORY_LIMIT = 100;
export const KEY_NEWS_MESSAGE_LINES = 8;
const STORY_WINDOW = 12 * HOUR, FAILURE_AFTER = 30 * MINUTE;

// A title matches when it holds one word from each list; keep the matching vocabulary together here.
// The specific words come first, so "Elliptic Curve Cryptography" counts as elliptic curve.
export const KEY_NEWS_CRYPTO_WORDS = ["secp256k1", "ECDSA", "elliptic curve", "ECC", "RSA", "Diffie-Hellman", "post-quantum",
  "cryptography", "cryptographic", "encryption"] as const;
// The first word found is the one a line names and a search result folds by, so the actors come last: "Anthropic finds ECDSA flaw"
// and "ECDSA flaw found" are one story, ECDSA + flaw, and an actor names the pair only when no event word is there.
export const KEY_NEWS_EVENT_WORDS = ["disclosure", "disclosures", "advisory", "break", "breaks", "breaking", "broken", "cracked",
  "compromise", "compromised", "attack", "attacks", "flaw", "flaws", "vulnerability", "vulnerabilities", "discovery", "found",
  "NSA", "CISA", "NCSC", "OpenAI", "Anthropic"] as const;
// These are acronyms: "rsa" or "nsa" in lower case is not the agency or the algorithm.
export const KEY_NEWS_CAPITALS_ONLY: ReadonlySet<string> = new Set(["RSA", "ECC", "NSA", "CISA", "NCSC"]);

// A matching headline is marked urgent, and no wake limit holds it, when it also names one of the four urgency categories below.
// A bare curve word (elliptic curve, ECC, ECDSA) is not enough. Each term counts as a whole word, like the lists above.
// An attack's money figure: one of these words, or a figure with a currency (KEY_NEWS_URGENT_MONEY).
export const KEY_NEWS_URGENT_AMOUNT_WORDS = ["billion", "billions", "million", "millions", "trillion", "trillions"] as const;
// A money figure such as "$4bn", "€ 2 million" or "300 million USD": a currency sign before a digit, or a number before a currency code.
export const KEY_NEWS_URGENT_MONEY = /[$€£]\s?\d|\d\s?(?:USD|EUR|dollars?)(?![A-Za-z])/i;
// Bitcoin's own curve, by name.
export const KEY_NEWS_URGENT_BITCOIN_CURVE_WORDS = ["secp256k1", "bitcoin's curve", "bitcoin’s curve", "bitcoin curve"] as const;
// A Bitcoin Core emergency or security release: "Bitcoin Core", one of the first words and one of the release words, anywhere
// in the headline.
export const KEY_NEWS_URGENT_BITCOIN_CORE = "Bitcoin Core";
export const KEY_NEWS_URGENT_EMERGENCY_WORDS = ["emergency", "security"] as const;
export const KEY_NEWS_URGENT_RELEASE_WORDS = ["release", "releases", "patch", "patches", "update", "updates", "fix", "fixes",
  "upgrade", "upgrades", "fork", "forks"] as const;
// A key recovered or a signature forged.
export const KEY_NEWS_URGENT_RECOVERED_WORDS = ["key recovered", "keys recovered", "recovered private key", "recovered private keys",
  "recovers private key", "recovers private keys", "forged signature", "forged signatures", "signature forged", "signatures forged"] as const;
// An attack shown to work, in any of these words.
export const KEY_NEWS_URGENT_SHOWN_WORDS = [...KEY_NEWS_URGENT_RECOVERED_WORDS, "demonstrated", "broken"] as const;
// A denial just before one of those words takes it back: "is not broken", "hasn't yet been broken", "no private keys recovered".
// Only these few words and a quotation mark may stand between, so "not only broken" and "no warning before RSA broken" still count.
export const KEY_NEWS_DENIED = /(?:^|[^A-Za-z])(?:not|never|no|cannot|[a-z]+n['’]t)\s+(?:(?:yet|been|be|being|actually|really|fully|completely|easily|private)\s+){0,3}["'“‘]?$/i;
// Two kinds of headline are not urgent without evidence: a vendor's press release, which needs a CVE or a paper, and one that
// reports what somebody says, which needs a CVE, a paper, a named curve, or a key recovered or signature forged.
export const KEY_NEWS_PRESS_RELEASE_PUBLISHERS: ReadonlySet<string> = new Set(["pr newswire", "business wire", "globenewswire", "accesswire",
  "access newswire", "ein presswire", "newsfile", "prweb"]);
export const KEY_NEWS_EVIDENCE = /\bCVE-\d{4}-\d{4,}\b|(?<!\bwhite[\s-])\bpapers?\b|\bpreprints?\b|\barxiv\b|\beprint\b/i;
export const KEY_NEWS_SAYS = /\b(?:say|says|said|claim|claims|claimed|according to)\b/i;
export const KEY_NEWS_CURVE_WORDS = ["elliptic curve", "ECC", "ECDSA", "P-256", "Ed25519", ...KEY_NEWS_URGENT_BITCOIN_CURVE_WORDS] as const;

const wordPattern = (word: string) => new RegExp(`(?<![A-Za-z0-9])${word.split(/[\s-]+/).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]+")}(?![A-Za-z0-9])`,
  KEY_NEWS_CAPITALS_ONLY.has(word) ? "" : "i");
const CRYPTO = KEY_NEWS_CRYPTO_WORDS.map(word => ({ word, pattern: wordPattern(word) }));
const EVENT = KEY_NEWS_EVENT_WORDS.map(word => ({ word, pattern: wordPattern(word) }));
export function keyNewsMatch(title: string): { crypto: string; event: string } | undefined {
  const crypto = CRYPTO.find(w => w.pattern.test(title))?.word, event = EVENT.find(w => w.pattern.test(title))?.word;
  return crypto && event ? { crypto, event } : undefined;
}
const anyWord = (words: readonly string[]) => { const patterns = words.map(wordPattern); return (t: string) => patterns.some(p => p.test(t)); };
const AMOUNT = anyWord(KEY_NEWS_URGENT_AMOUNT_WORDS), BITCOIN_CURVE = anyWord(KEY_NEWS_URGENT_BITCOIN_CURVE_WORDS),
  BITCOIN_CORE = anyWord([KEY_NEWS_URGENT_BITCOIN_CORE]), EMERGENCY = anyWord(KEY_NEWS_URGENT_EMERGENCY_WORDS),
  RELEASE = anyWord(KEY_NEWS_URGENT_RELEASE_WORDS), CURVE = anyWord(KEY_NEWS_CURVE_WORDS);
const shownWord = (words: readonly string[]) => {
  const patterns = words.map(wordPattern).map(p => new RegExp(p.source, `${p.flags}g`));
  return (title: string) => patterns.some(p => [...title.matchAll(p)].some(m => !KEY_NEWS_DENIED.test(title.slice(0, m.index))));
};
const RECOVERED = shownWord(KEY_NEWS_URGENT_RECOVERED_WORDS), SHOWN = shownWord(KEY_NEWS_URGENT_SHOWN_WORDS);
/** Each reads after "names" in an urgent line. */
export type KeyNewsUrgency = "an attack cost" | "bitcoin's curve" | "a Bitcoin Core security release" | "a demonstrated attack";
/** What makes a headline urgent, checked in this order; only a headline keyNewsMatch already matches can be urgent.
 * A headline turned away here is still sent to triage, as an ordinary line. */
export function keyNewsUrgent(title: string, publisher?: string): KeyNewsUrgency | undefined {
  if (!keyNewsMatch(title)) return undefined;
  if (!KEY_NEWS_EVIDENCE.test(title)) {
    if (publisher && KEY_NEWS_PRESS_RELEASE_PUBLISHERS.has(publisher.toLowerCase())) return undefined;
    if (KEY_NEWS_SAYS.test(title) && !CURVE(title) && !RECOVERED(title)) return undefined;
  }
  if (AMOUNT(title) || KEY_NEWS_URGENT_MONEY.test(title)) return "an attack cost";
  if (BITCOIN_CURVE(title)) return "bitcoin's curve";
  if (BITCOIN_CORE(title) && EMERGENCY(title) && RELEASE(title)) return "a Bitcoin Core security release";
  if (SHOWN(title)) return "a demonstrated attack";
}
// The search feed folds equivalent terms by kind so reworded headlines do not become separate stories
// (elliptic curve + attack, ECC + break, cryptography + broken...). Each group folds as its first word.
const FOLD_GROUPS: readonly (readonly string[])[] = [["elliptic curve", "ECC", "ECDSA", "secp256k1"],
  ["cryptography", "cryptographic", "encryption", "RSA", "Diffie-Hellman"],
  ["break", "breaks", "breaking", "broken", "cracked", "compromise", "compromised"], ["attack", "attacks"],
  ["flaw", "flaws", "vulnerability", "vulnerabilities"], ["disclosure", "disclosures", "advisory"], ["discovery", "found"]];
const FOLD_AS = new Map(FOLD_GROUPS.flatMap(group => group.map(word => [word, group[0]!] as const)));
export const keyNewsPair = (match: { crypto: string; event: string }): string =>
  `${FOLD_AS.get(match.crypto) ?? match.crypto} + ${FOLD_AS.get(match.event) ?? match.event}`;

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "not", "are", "was", "were", "has", "have", "had", "will", "its",
  "into", "over", "after", "says", "said", "say", "but", "than", "about", "amid", "per", "via", "did", "does", "who", "what", "new"]);
export function keyNewsWords(title: string): Set<string> {
  return new Set((title.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => w.length >= 3 && !STOP.has(w)));
}
/** Same story: at least three shared words that make up at least 60% of the shorter title's words. */
export function keyNewsSameStory(a: string, b: string): boolean {
  const x = keyNewsWords(a), y = keyNewsWords(b), shared = [...x].filter(w => y.has(w)).length;
  return shared >= 3 && shared >= 0.6 * Math.min(x.size, y.size);
}

const instant = z.number().int().nonnegative();
// pair, manager and search are later optional additions: a file saved before them still parses as version 1.
// manager is true once an urgent line of the story has gone (or been queued). It keeps the name from when those lines went to
// the manager, so saved files and older releases still read it.
const storySchema = z.object({ title: z.string().max(200), link: z.string(), at: instant, count: z.number().int().positive(),
  pair: z.string().max(100).optional(), manager: z.boolean().optional() });
const seenSchema = z.array(z.string().min(1)).max(KEY_NEWS_SEEN_LIMIT).refine(s => new Set(s).size === s.length);
// The search feed keeps its own seen list so fast-moving headlines cannot crowd it out.
const searchSchema = z.object({ lastCheckAt: instant.nullable(), lastSuccessAt: instant.nullable(), failedSince: instant.nullable(),
  failureQueued: z.boolean(), seen: seenSchema });
// Bitcoin Core's feed is 600 KB, so it is asked with the validators of the last full copy and mostly answers "not modified".
// notesFailedSince: since when a release's notes page could not be read; the release waits, unseen, up to 30 minutes.
const coreSchema = searchSchema.extend({ etag: z.string().max(200).optional(), modified: z.string().max(100).optional(),
  notesFailedSince: instant.optional() });
const stateSchema = z.object({ version: z.literal(1), lastCheckAt: instant.nullable(), lastSuccessAt: instant.nullable(),
  failedSince: instant.nullable(), failureQueued: z.boolean(),
  seen: seenSchema, stories: z.array(storySchema).max(KEY_NEWS_STORY_LIMIT),
  limiter: z.custom<StressWakeState>(validStressWake), search: searchSchema.optional(), core: coreSchema.optional() });
export type KeyNewsState = z.infer<typeof stateSchema>;
/** The headline feed's progress stays at the top level. Search and Bitcoin Core have separate tracks. */
export type KeyNewsTrack = Pick<KeyNewsState, "lastSuccessAt" | "failedSince" | "failureQueued" | "seen"> & { lastCheckAt: number | null };
export type KeyNewsCoreTrack = NonNullable<KeyNewsState["core"]>;
const emptyTrack = (): NonNullable<KeyNewsState["search"]> => ({ lastCheckAt: null, lastSuccessAt: null, failedSince: null, failureQueued: false, seen: [] });
export function emptyKeyNewsState(): KeyNewsState {
  return { version: 1, lastCheckAt: null, lastSuccessAt: null, failedSince: null, failureQueued: false, seen: [], stories: [], limiter: {} };
}
export function parseKeyNewsState(text: string): KeyNewsState {
  try { return stateSchema.parse(JSON.parse(text)); }
  catch { throw new Error("Invalid saved key-news-watch state; retained file was not reset."); }
}
export function readKeyNewsState(root: string): KeyNewsState {
  const file = join(root, "key-news-watch.json");
  return existsSync(file) ? parseKeyNewsState(readFileSync(file, "utf8")) : emptyKeyNewsState();
}
export function writeKeyNewsState(root: string, state: KeyNewsState): void {
  const file = join(root, "key-news-watch.json"), temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file);
}

/** summary is kept only for Bitcoin Core's items: an older release or an advisory says what it fixes there. */
export type KeyNewsItem = { id: string; title: string; link: string; at: number; source: KeyNewsFeed["name"]; publisher?: string; summary?: string };
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
function safeLink(value: string): string | undefined {
  try { const u = new URL(value); if (["https:", "http:"].includes(u.protocol) && !u.username && !u.password) return u.href; } catch { /* Invalid public link. */ }
}
export function keyNewsItems(raw: string, feed: KeyNewsFeed): KeyNewsItem[] {
  return feedEntries(raw, feed.url).map(e => {
    let title = oneLine(e.title);
    if (feed.titlePrefix && title.startsWith(feed.titlePrefix)) title = title.slice(feed.titlePrefix.length).trim();
    // RSS source is metadata for press-release filtering, not a title format.
    const guid = oneLine(e.fields?.guid ?? ""), publisher = oneLine(e.fields?.source ?? "");
    // feedEntries puts the feed's own address on an item without a link; that is no identity for the item.
    const link = e.fields?.link?.trim() ? safeLink(e.link) : undefined;
    const id = guid ? `guid:${guid}` : link ? `link:${link}` : `title:${title.toLowerCase()}`;
    const summary = feed === KEY_NEWS_CORE_FEED ? oneLine(e.summary).slice(0, 1000) : "";
    return { id, title, link: link ?? "", at: Date.parse(e.time), source: feed.name, ...(publisher ? { publisher } : {}), ...(summary ? { summary } : {}) };
  });
}
export async function fetchKeyNewsFeed(signal: AbortSignal, feed: KeyNewsFeed): Promise<string> {
  // No cache: a cached copy would hide new headlines. No retry inside a run.
  const r = await politeFetch(feed.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    headers: { Accept: "application/rss+xml, text/xml" } }, { deadline: Date.now() + 90_000 });
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new SourceHttpError(r.status); }
  const text = await r.text();
  if (text.length > 4 * 1024 * 1024) throw new Error("Source too large");
  return text;
}

export function keyNewsLine(item: KeyNewsItem, match: { crypto: string; event: string }, now: number, urgent?: KeyNewsUrgency, rewording?: boolean): string {
  const late = Math.max(0, Math.round((now - item.at) / MINUTE));
  const why = urgent ? `; urgent, names ${urgent}${rewording ? "; a rewording of a story already sent" : ""}` : "";
  return `${stressClock(item.at)}: ${item.source}: ${item.title.slice(0, 200)}${item.link ? ` — ${item.link}` : ""} (matched ${match.crypto} + ${match.event}; seen ${late} min after the feed's time${why}).`;
}

/** Marks every new headline seen and returns the lines of new stories; a reworded copy only raises its story's count.
 * Urgent lines come back apart, because no wake limit holds them: a new urgent story, or the first urgent rewording of one. */
export function updateKeyNews(state: KeyNewsState, items: KeyNewsItem[], now: number, track: KeyNewsTrack = state): { lines: string[]; urgent: string[]; folded: string[]; fresh: number } {
  const first = track.lastSuccessAt === null, seen = new Set(track.seen), lines: string[] = [], urgent: string[] = [], folded: string[] = [];
  state.stories = state.stories.filter(s => s.at > now - STORY_WINDOW && s.at <= now);
  const fresh = items.filter(i => !seen.has(i.id) && seen.add(i.id)).sort((a, b) => a.at - b.at || (a.id > b.id ? 1 : a.id < b.id ? -1 : 0));
  for (const item of fresh) {
    const match = first ? undefined : keyNewsMatch(item.title);
    if (!match) continue;
    const pair = keyNewsPair(match);
    // The search feed carries many outlets' rewordings of one running story, so its headlines also fold by the matched pair.
    const story = state.stories.find(s => keyNewsSameStory(s.title, item.title) || (track === state.search && s.pair === pair));
    const why = keyNewsUrgent(item.title, item.publisher);
    if (story) {
      story.count++;
      // A story first sent as an ordinary line can turn urgent in another outlet's wording; that goes out once.
      if (why && !story.manager) { story.manager = true; urgent.push(keyNewsLine(item, match, now, why, true)); }
      else folded.push(item.title);
      continue;
    }
    state.stories.push({ title: item.title.slice(0, 200), link: item.link, at: now, count: 1, pair, ...(why ? { manager: true } : {}) });
    (why ? urgent : lines).push(keyNewsLine(item, match, now, why));
  }
  track.seen = [...track.seen, ...fresh.map(i => i.id)].slice(-KEY_NEWS_SEEN_LIMIT);
  state.stories = state.stories.slice(-KEY_NEWS_STORY_LIMIT);
  return { lines, urgent, folded, fresh: fresh.length };
}

// Bitcoin Core's feed carries three kinds of item. Every new one goes to triage, and an advisory, or a release whose notes
// name a security, consensus or signature fix, goes there marked urgent. A release may use plain wording for a fix
// until a separate advisory is published, so a release alone need not qualify as urgent. Read its notes as well as its feed text.
const CORE_RELEASE = /^Bitcoin Core (\d+(?:\.\d+)+(?:rc\d+)?) released\b/i;
const CORE_CVE = /\bCVE-\d{4}-\d{4,}\b/i;
// A bare "bug" is not enough: the 2016 essay "Segregated Witness Costs and Risks" opens with "Risk of introducing bugs".
const CORE_ADVISORY = /\b(?:vulnerab\w*|disclos\w*|exploit\w*|attackers?|malicious|loss of funds|we have become aware|a fix is forthcoming)\b|\bconsidered (?:low|medium|high|critical) severity\b/i;
// A notes line is a security fix when it names a CVE, or a fix together with security, consensus, signatures or a vulnerability.
const CORE_FIX = /\b(?:fix|fixes|fixed|fixing|patch|patches|patched)\b/i;
const CORE_TOPIC = /\b(?:security|consensus|signatures?|vulnerabilit(?:y|ies))\b/i;
// Every release's notes carry these: the mailing-list line, and the security policy's notice of disclosures to come for older
// versions ("Medium and high severity vulnerabilities fixed in 29.0"). Those disclosures arrive later as advisories.
const CORE_BOILERPLATE = /security policy|severity vulnerabilities fixed in|security and update notifications/i;
const CORE_SEVERITY = /considered (low|medium|high|critical) severity/i;
const CORE_NOTES_PER_RUN = 3, CORE_NOTES_WAIT = 30 * MINUTE;
export type KeyNewsCoreKind = { kind: "release"; version: string } | { kind: "advisory" } | { kind: "post" };
export function keyNewsCoreKind(item: Pick<KeyNewsItem, "title" | "link" | "summary">): KeyNewsCoreKind {
  const release = item.title.match(CORE_RELEASE);
  if (release) return { kind: "release", version: release[1]! };
  const slug = item.link.replace(/\/+$/, "").split("/").at(-1) ?? "", text = `${item.title} ${(item.summary ?? "").slice(0, 400)}`;
  return CORE_CVE.test(text) || /^disclos/i.test(slug) || CORE_ADVISORY.test(text) ? { kind: "advisory" } : { kind: "post" };
}
export const keyNewsCoreNotesUrl = (version: string) => `https://bitcoincore.org/en/releases/${encodeURIComponent(version)}/`;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
/** The notes page's article as text, one block (paragraph, list item, heading) per line. */
export function keyNewsCoreNotesText(html: string): string {
  const body = html.match(/<article\b[\s\S]*?<\/article>/i)?.[0] ?? html;
  return body.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|li|ul|ol|h[1-6]|div|br|tr|td|th|pre|table|article|section|blockquote)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => e[0] === "#"
      ? String.fromCodePoint(Number.parseInt(e.slice(e[1] === "x" || e[1] === "X" ? 2 : 1), e[1] === "x" || e[1] === "X" ? 16 : 10) || 32)
      : ENTITIES[e.toLowerCase()] ?? all);
}
/** The first line naming a security, consensus or signature fix, or a CVE, as the notice will quote it. */
export function keyNewsCoreFix(text: string): string | undefined {
  // Sentence by sentence: a feed summary is one long line, and "bug fixes" in one sentence must not pair with "consensus" in the next.
  for (const raw of text.split(/\n|(?<=[.!?])\s+(?=[A-Z])/)) {
    const line = oneLine(raw);
    if (line && !CORE_BOILERPLATE.test(line) && (CORE_CVE.test(line) || (CORE_FIX.test(line) && CORE_TOPIC.test(line)))) return line.slice(0, 160);
  }
}
type CoreJudgement = { kind: "advisory"; severity?: string } | { kind: "release"; fix?: string; unread?: boolean } | { kind: "post" };
export function keyNewsCoreLine(item: KeyNewsItem, now: number, judged: CoreJudgement): string {
  const dated = new Date(item.at).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
  const what = judged.kind === "advisory" ? `security advisory on bitcoincore.org, dated ${dated}${judged.severity ? `, rated ${judged.severity} severity` : ""}; urgent`
    : judged.kind === "post" ? `post on bitcoincore.org, dated ${dated}`
    : `release on bitcoincore.org, dated ${dated}; ${judged.fix ? `urgent, its notes name a fix: "${judged.fix}"`
      : judged.unread ? "its notes could not be read for 30 minutes, so it was not judged" : "its notes name no security, consensus or signature fix"}`;
  return `${stressClock(now)}: Bitcoin Core: ${item.title.slice(0, 200)}${item.link ? ` — ${item.link}` : ""} (${what}).`;
}
/** Marks Bitcoin Core's new items seen and returns their lines. A release whose notes can't be read yet stays unseen, so the
 * next run reads the feed whole and tries again; after 30 minutes it goes to triage unjudged. pending counts those left. */
export async function updateKeyNewsCore(track: KeyNewsCoreTrack, items: KeyNewsItem[], now: number,
  notes: (url: string) => Promise<string>): Promise<{ lines: string[]; urgent: string[]; fresh: number; pending: number }> {
  const first = track.lastSuccessAt === null, seen = new Set(track.seen), lines: string[] = [], urgent: string[] = [], taken: string[] = [];
  const fresh = items.filter(i => !seen.has(i.id) && seen.add(i.id)).sort((a, b) => a.at - b.at || (a.id > b.id ? 1 : a.id < b.id ? -1 : 0));
  let pending = 0, reads = 0;
  for (const item of fresh) {
    const kind = first ? undefined : keyNewsCoreKind(item);
    if (kind?.kind === "advisory") urgent.push(keyNewsCoreLine(item, now, { kind: "advisory", severity: item.summary?.match(CORE_SEVERITY)?.[1]?.toLowerCase() }));
    else if (kind?.kind === "post") lines.push(keyNewsCoreLine(item, now, kind));
    else if (kind?.kind === "release") {
      // An older release's feed text says what it fixes ("released with a security fix"); a current one only links its notes.
      let fix = keyNewsCoreFix(`${item.title}\n${item.summary ?? ""}`), unread = false;
      if (!fix) {
        if (reads >= CORE_NOTES_PER_RUN) { pending++; continue; }
        reads++;
        try { fix = keyNewsCoreFix(keyNewsCoreNotesText(await notes(keyNewsCoreNotesUrl(kind.version)))); }
        catch {
          track.notesFailedSince ??= now;
          if (now - track.notesFailedSince < CORE_NOTES_WAIT) { pending++; continue; }
          unread = true;
        }
      }
      (fix ? urgent : lines).push(keyNewsCoreLine(item, now, { kind: "release", fix, unread }));
    }
    taken.push(item.id);
  }
  // The wait belongs to the releases still waiting; once none is, the next failure starts its own 30 minutes.
  if (!pending) delete track.notesFailedSince;
  track.seen = [...track.seen, ...taken].slice(-KEY_NEWS_SEEN_LIMIT);
  return { lines, urgent, fresh: taken.length, pending };
}
export type KeyNewsCoreRead = { unchanged: true } | { unchanged?: false; text: string; etag?: string; modified?: string };
/** How the watch reads Bitcoin Core's site; tests pass their own. */
export type KeyNewsCoreReader = { feed: (signal: AbortSignal, prior: { etag?: string; modified?: string }) => Promise<KeyNewsCoreRead>;
  notes: (signal: AbortSignal, url: string) => Promise<string> };
async function coreText(url: string, signal: AbortSignal, headers: Record<string, string>, ms: number): Promise<{ r: Response; text?: string }> {
  const r = await politeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]), headers }, { deadline: Date.now() + ms });
  if (r.status === 304) { await r.body?.cancel().catch(() => {}); return { r }; }
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new SourceHttpError(r.status); }
  const text = await r.text();
  if (text.length > 4 * 1024 * 1024) throw new Error("Source too large");
  return { r, text };
}
export const keyNewsCoreReader: KeyNewsCoreReader = {
  async feed(signal, prior) {
    const headers: Record<string, string> = { Accept: "application/rss+xml, text/xml" };
    if (prior.etag) headers["If-None-Match"] = prior.etag;
    if (prior.modified) headers["If-Modified-Since"] = prior.modified;
    const { r, text } = await coreText(KEY_NEWS_CORE_FEED.url, signal, headers, 60_000);
    if (text === undefined) return { unchanged: true };
    const etag = r.headers.get("etag") ?? "", modified = r.headers.get("last-modified") ?? "";
    return { text, ...(etag && etag.length <= 200 ? { etag } : {}), ...(modified && modified.length <= 100 ? { modified } : {}) };
  },
  async notes(signal, url) {
    const { text } = await coreText(url, signal, { Accept: "text/html" }, 30_000);
    if (text === undefined) throw new Error("Notes page answered not modified to a plain request");
    return text;
  },
};

export function capKeyNewsMessage(message: string): string {
  const lines = message.split("\n");
  return lines.length <= KEY_NEWS_MESSAGE_LINES ? message
    : [...lines.slice(0, KEY_NEWS_MESSAGE_LINES), `and ${lines.length - KEY_NEWS_MESSAGE_LINES} more.`].join("\n");
}

export type KeyNewsOptions = { root: string; now: () => number; signal: AbortSignal; dryRun?: boolean;
  keyNews?: DeskConfig["keyNews"];
  load?: () => KeyNewsState; save?: (s: KeyNewsState) => void; fetch?: (signal: AbortSignal, feed: KeyNewsFeed) => Promise<string>;
  /** Ordinary hits: the triage conversation, under the wake limiter. */
  lead?: KeyNewsTransport;
  /** Urgent hits: the same conversation in the same run, under a header that asks for a verdict at once. No wake limit holds them. */
  urgent?: KeyNewsTransport;
  /** A test fetch never contacts Bitcoin Core unless the test supplies a reader. */
  core?: KeyNewsCoreReader };
type KeyNewsTransport = (text: string, signal: AbortSignal) => Promise<"accepted" | "failed" | "uncertain">;
/** One source's part of a run; asked is false when the source is absent or not due.
 * unchanged: Bitcoin Core answered that its feed has not changed. pending: its releases still waiting for their notes. */
export type KeyNewsSourceResult = { name: KeyNewsFeed["name"]; asked: boolean; first: boolean; headlines: number; fresh: number; error?: string;
  unchanged?: boolean; pending?: number };
export type KeyNewsResult = { first: boolean; headlines: number; fresh: number; matching: string[]; lines: string[]; urgent: string[]; folded: string[];
  wouldSend: string[]; wouldSendUrgent: string[]; error?: string; delivery?: string; urgentDelivery?: string; search: KeyNewsSourceResult;
  core: KeyNewsSourceResult; state: KeyNewsState };
export async function runKeyNewsWatch(options: KeyNewsOptions): Promise<KeyNewsResult> {
  const now = options.now(), state = structuredClone((options.load ?? (() => readKeyNewsState(options.root)))());
  const { headlines, search } = options.keyNews ?? {};
  const lines: string[] = [], urgent: string[] = [], matching: string[] = [], folded: string[] = [];
  const searchTrack = state.search ?? emptyTrack(), coreReader = options.core ?? (options.fetch ? undefined : keyNewsCoreReader);
  if (search) state.search = searchTrack;
  const core: KeyNewsCoreTrack = state.core ?? emptyTrack();
  if (coreReader) state.core = core;
  // Allow a minute of scheduler jitter so a slightly early run doesn't skip a whole interval.
  const due = (at: number | null, minutes = KEY_NEWS_DEFAULT_MINUTES) => at === null || at > now || now - at >= (minutes - 1) * MINUTE;
  const searchAsked = !!search && due(searchTrack.lastCheckAt, search.everyMinutes), coreAsked = !!coreReader && due(core.lastCheckAt);
  const read = options.fetch ?? fetchKeyNewsFeed;
  // The requests go out together so a slow source can't push another past the script's time limit; each may fail alone.
  const [headlineRead, searchRead, bc] = await Promise.allSettled([
    headlines ? read(options.signal, headlines) : undefined,
    searchAsked ? read(options.signal, search) : undefined,
    coreAsked ? coreReader.feed(options.signal, core.lastSuccessAt === null ? {} : { etag: core.etag, modified: core.modified }) : undefined]);
  const failing = (feed: KeyNewsFeed, track: KeyNewsTrack, part: KeyNewsSourceResult) => {
    part.error = `${feed.name} feed failed.`;
    track.failedSince ??= now;
    if (!track.failureQueued && now - track.failedSince >= FAILURE_AFTER) {
      lines.push(`Key-news watch: ${feed.name} feed failing since ${stressClock(track.failedSince)}.`); track.failureQueued = true;
    }
  };
  const succeeded = (track: KeyNewsTrack) => { track.lastSuccessAt = now; track.failedSince = null; track.failureQueued = false; };
  const apply = (feed: KeyNewsFeed | undefined, track: KeyNewsTrack, outcome: PromiseSettledResult<string | undefined>, asked: boolean): KeyNewsSourceResult => {
    const part: KeyNewsSourceResult = { name: feed?.name ?? "", asked, first: !!feed && track.lastSuccessAt === null, headlines: 0, fresh: 0 };
    if (!feed || !asked) return part;
    track.lastCheckAt = now;
    try {
      if (outcome.status === "rejected" || outcome.value === undefined) throw new Error("feed failed");
      const items = keyNewsItems(outcome.value, feed);
      const found = updateKeyNews(state, items, now, track);
      part.headlines = items.length; part.fresh = found.fresh; folded.push(...found.folded); lines.push(...found.lines); urgent.push(...found.urgent);
      matching.push(...items.filter(i => keyNewsMatch(i.title)).map(i => i.title));
      succeeded(track);
    } catch { failing(feed, track, part); }
    return part;
  };
  const main = apply(headlines, state, headlineRead, !!headlines), searchPart = apply(search, searchTrack, searchRead, searchAsked);
  const corePart: KeyNewsSourceResult = { name: KEY_NEWS_CORE_FEED.name, asked: coreAsked, first: core.lastSuccessAt === null, headlines: 0, fresh: 0 };
  if (coreAsked) {
    core.lastCheckAt = now;
    try {
      if (bc.status === "rejected" || bc.value === undefined) throw new Error("feed failed");
      const got = bc.value;
      if (got.unchanged) corePart.unchanged = true;
      else {
        const items = keyNewsItems(got.text, KEY_NEWS_CORE_FEED);
        const found = await updateKeyNewsCore(core, items, now, url => coreReader.notes(options.signal, url));
        corePart.headlines = items.length; corePart.fresh = found.fresh; corePart.pending = found.pending;
        lines.push(...found.lines); urgent.push(...found.urgent);
        // A release still waiting for its notes keeps the old validators, so the next ask gets the whole feed again.
        if (!found.pending) { delete core.etag; delete core.modified; Object.assign(core, got.etag ? { etag: got.etag } : {}, got.modified ? { modified: got.modified } : {}); }
      }
      succeeded(core);
    } catch { failing(KEY_NEWS_CORE_FEED, core, corePart); }
  }
  state.limiter = queueStressWake(queueStressWake(state.limiter, KEY_NEWS_SUBJECT, lines), KEY_NEWS_URGENT_SUBJECT, urgent);
  const queued = structuredClone(state.limiter);
  // As in the key-recovery watch, cancellation keeps the complete queue and an uncertain dispatch consumes its wake slot.
  const taken = options.signal.aborted ? { state: state.limiter } : takeStressWake(state.limiter, KEY_NEWS_SUBJECT, now);
  state.limiter = taken.state;
  // Urgent lines wait in their own queue only between a failed send and the next run. All of them go as takeStressWake's
  // urgent lines, which no wake limit holds, so a retry isn't held either.
  const pending = state.limiter[KEY_NEWS_URGENT_SUBJECT]!;
  const takenUrgent = options.signal.aborted ? { state: state.limiter }
    : takeStressWake({ ...state.limiter, [KEY_NEWS_URGENT_SUBJECT]: { ...pending, queued: [] } }, KEY_NEWS_URGENT_SUBJECT, now, pending.queued);
  state.limiter = takenUrgent.state;
  const message = taken.message ? capKeyNewsMessage(taken.message) : undefined;
  const urgentMessage = takenUrgent.message ? capKeyNewsMessage(takenUrgent.message) : undefined;
  const save = () => { if (!options.dryRun) (options.save ?? (s => writeKeyNewsState(options.root, s)))(state); };
  save();
  const send = async (text: string | undefined, transport: KeyNewsTransport | undefined, subject: string) => {
    if (!text || options.dryRun) return undefined;
    let outcome: string;
    try { outcome = transport ? await transport(text, options.signal) : "failed"; } catch { outcome = "uncertain"; }
    // A refused send puts back only its own subject's queue; the other send stands.
    if (outcome === "failed") state.limiter = { ...state.limiter, [subject]: queued[subject]! };
    return outcome;
  };
  const urgentDelivery = await send(urgentMessage, options.urgent, KEY_NEWS_URGENT_SUBJECT);
  const delivery = await send(message, options.lead, KEY_NEWS_SUBJECT);
  if (delivery || urgentDelivery) save();
  return { first: main.first, headlines: main.headlines, fresh: main.fresh, matching, lines, urgent, folded, wouldSend: message ? [message] : [],
    wouldSendUrgent: urgentMessage ? [urgentMessage] : [], ...(main.error ? { error: main.error } : {}), ...(delivery ? { delivery } : {}),
    ...(urgentDelivery ? { urgentDelivery } : {}), search: searchPart, core: corePart, state };
}

// Urgent lines name what the lead conversation needs, because most of them change nothing and belong in the triage log.
export const KEY_NEWS_URGENT_HEADER = "Key-recovery watch, urgent. Information only; no order is authorized. Judge each item now, against its source. The lead conversation needs to hear only what could touch an agreed trigger: a key recovered, a practical attack cost, a theft, or Satoshi's coins moving. Log everything else; do not send a phone notification.";
export const keyNewsLeadTransport = (link: string) => (text: string, signal: AbortSignal) =>
  notifyKeyRecoveryLead(link, text, signal, undefined, undefined, true);
export const keyNewsUrgentTransport = (link: string) => (text: string, signal: AbortSignal) =>
  notifyKeyRecoveryLead(link, text, signal, undefined, KEY_NEWS_URGENT_HEADER);

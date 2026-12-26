import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { feedEntries, publicText, type Entry } from "./black-swan/sources";
import { GDELT_ATTRIBUTION } from "./black-swan/gdelt";
import { XFeedStore, XSnapshotBusyError, XSnapshotChangedError } from "./data/x-feed-store";
import { xTextPostsFromRecords } from "./data/x-feed";
import { notifyKeyRecoveryLead } from "./level-notify";
import { stressClock } from "./stress-watch";
import { queueStressWake, takeStressWake, validStressWake, type StressWakeState } from "./stress-wake";
import { collectForum, emptyForumState, forumStateSchema, type ForumState } from "./key-recovery-sources";
import { emptyPanicState, panicStateSchema, updatePanic } from "./key-recovery-panic";

const MINUTE = 60_000, DAY = 86_400_000;
export const KEY_RECOVERY_SEEN_LIMIT = 5000;
export const KEY_RECOVERY_SUBJECT = "key recovery";
export const KEY_RECOVERY_SOURCES = [
  { id: "gdelt", name: "GDELT news", url: "https://api.gdeltproject.org/api/v2/doc/doc", titleOnly: true, bitcoinOnly: false },
  { id: "eprint", name: "IACR ePrint", url: "https://eprint.iacr.org/rss/rss.xml", titleOnly: true, bitcoinOnly: false },
  { id: "quant-ph", name: "arXiv quant-ph", url: "https://rss.arxiv.org/rss/quant-ph", titleOnly: true, bitcoinOnly: false },
  { id: "cs-cr", name: "arXiv cs.CR", url: "https://rss.arxiv.org/rss/cs.CR", titleOnly: true, bitcoinOnly: false },
  { id: "filippo", name: "Filippo", url: "https://words.filippo.io/rss/", titleOnly: false, bitcoinOnly: false },
  { id: "delving", name: "Delving Bitcoin", url: "https://delvingbitcoin.org/posts.rss", titleOnly: false, bitcoinOnly: true },
  { id: "bitcoin-dev", name: "bitcoin-dev", url: "https://gnusha.org/pi/bitcoindev/new.atom", titleOnly: false, bitcoinOnly: true },
  { id: "x", name: "Stored X posts", url: "", titleOnly: false, bitcoinOnly: false },
  { id: "bitcointalk-dev", name: "Bitcointalk Development & Technical Discussion", url: "https://bitcointalk.org/index.php?board=6.0;sort=first_post;desc", titleOnly: false, bitcoinOnly: false },
  { id: "bitcointalk-discussion", name: "Bitcointalk Bitcoin Discussion", url: "https://bitcointalk.org/index.php?board=1.0;sort=first_post;desc", titleOnly: false, bitcoinOnly: false },
  { id: "biz", name: "4chan /biz/", url: "https://a.4cdn.org/biz/catalog.json", titleOnly: false, bitcoinOnly: false },
] as const;
export type KeyRecoverySource = typeof KEY_RECOVERY_SOURCES[number];
// GDELT is excluded from active sources because rate-limit refusals make it unreliable for this watch.
// Its code stays tested; enable it only after confirming that live requests succeed.
export const KEY_RECOVERY_ACTIVE_SOURCES: readonly KeyRecoverySource[] = KEY_RECOVERY_SOURCES.filter(s => s.id !== "gdelt");
export type KeySourceId = KeyRecoverySource["id"];
const instant = z.number().int().nonnegative();
const itemSchema = z.object({ source: z.enum(KEY_RECOVERY_SOURCES.map(s => s.id)), title: z.string(), text: z.string(), link: z.string(), at: instant });
export type KeyRecoveryItem = z.infer<typeof itemSchema>;
const seenSchema = z.object({ key: z.string().min(1), seenAt: instant, latest: itemSchema, term: z.string(),
  reportedAt: instant.nullable(), handledItemLink: z.string().nullable(),
  pendingWake: z.object({ item: itemSchema, term: z.string() }).optional() });
export type KeyRecoverySeen = z.infer<typeof seenSchema>;
const quietSchema = z.object({ key: z.string(), time: instant, source: z.string(), title: z.string(), link: z.string(), term: z.string() });
const sourceStateSchema = z.object({ initializedEpisode: instant.nullable(), lastSuccessAt: instant.nullable(), failedSince: instant.nullable(), failureQueued: z.boolean() });
const stateSchema = z.object({ version: z.literal(1), episodeStartedAt: instant.nullable(), lastCheckAt: instant.nullable(),
  quiet: z.array(quietSchema).max(50).default([]),
  forums: forumStateSchema.default(emptyForumState), panic: panicStateSchema.default(emptyPanicState),
  panicSources: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  seen: z.array(seenSchema).max(KEY_RECOVERY_SEEN_LIMIT), sources: z.record(z.string(), sourceStateSchema), limiter: z.custom<StressWakeState>(validStressWake) })
  .refine(s => new Set(s.seen.map(e => e.key)).size === s.seen.length && new Set(s.quiet.map(e => e.key)).size === s.quiet.length
    && Object.keys(s.sources).every(id => KEY_RECOVERY_SOURCES.some(source => source.id === id)));
export type KeyRecoveryState = z.infer<typeof stateSchema>;
export function emptyKeyRecoveryState(): KeyRecoveryState { return { version: 1, episodeStartedAt: null, lastCheckAt: null, seen: [], quiet: [], sources: {}, limiter: {},
  forums: emptyForumState(), panic: emptyPanicState(), panicSources: [] }; }
export function parseKeyRecoveryState(text: string): KeyRecoveryState {
  try { return stateSchema.parse(JSON.parse(text)); }
  catch { throw new Error("Invalid saved key-recovery-watch state; retained file was not reset."); }
}
export function readKeyRecoveryState(root: string): KeyRecoveryState {
  const file = join(root, "key-recovery-watch.json");
  return existsSync(file) ? parseKeyRecoveryState(readFileSync(file, "utf8")) : emptyKeyRecoveryState();
}
export function writeKeyRecoveryState(root: string, state: KeyRecoveryState): void {
  const file = join(root, "key-recovery-watch.json"), temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file);
}

/** This watcher has no authority to repair or renew the market watch's state. */
export function keyRecoveryArming(root: string, now: number): { startedAt: number; until: number } | null {
  try {
    const episode = z.object({ startedAt: instant, until: instant, closed: z.boolean().optional() }).nullable();
    const s = z.union([z.object({ version: z.literal(1), episode }),
      z.object({ version: z.literal(2), subjects: z.object({ BTC: z.object({ episode }).optional() }) })])
      .parse(JSON.parse(readFileSync(join(root, "stress-watch.json"), "utf8")));
    const e = s.version === 1 ? s.episode : s.subjects.BTC?.episode;
    return e && !e.closed && e.startedAt <= now && e.until > now && e.until > e.startedAt ? { startedAt: e.startedAt, until: e.until } : null;
  } catch { return null; }
}

export function keyRecoveryGdeltUrl(): string {
  const url = new URL(KEY_RECOVERY_SOURCES[0].url);
  // GDELT rejects nested OR groups. The full-text query does not replace title-only matching below.
  url.search = new URLSearchParams({ query: 'bitcoin ("quantum" OR "shor" OR "secp256k1" OR "ecdsa" OR "key recovery" OR "BIP-360")',
    mode: "artlist", format: "json", timespan: "30min", maxrecords: "250", sort: "datedesc" }).toString();
  return url.href;
}
function safeLink(value: string): string | undefined {
  try { const u = new URL(value); if (["https:", "http:"].includes(u.protocol) && !u.username && !u.password) return u.href; } catch { /* Invalid public link. */ }
}
export function keyRecoveryGdeltItems(raw: string, now: number): KeyRecoveryItem[] {
  const body = JSON.parse(raw);
  if (!body || !Array.isArray(body.articles)) throw new Error("Invalid GDELT article list.");
  const items: KeyRecoveryItem[] = [], seen = new Set<string>();
  for (const article of body.articles) {
    if (!article || typeof article.title !== "string" || !article.title.trim() || typeof article.url !== "string" || typeof article.seendate !== "string") continue;
    const link = safeLink(article.url), at = Date.parse(article.seendate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    // As in gdeltSignals, this is GDELT's first-seen clock, not a publication or confirmation time.
    if (!link || seen.has(link) || !Number.isFinite(at) || at > now) continue;
    seen.add(link); items.push({ source: "gdelt", title: article.title, text: "", link, at });
  }
  return items;
}
export function keyRecoveryFeedItems(source: KeyRecoverySource, raw: string): KeyRecoveryItem[] {
  return feedEntries(raw, source.url).flatMap((e: Entry) => {
    const link = safeLink(e.link);
    return link ? [{ source: source.id, title: e.title, text: e.summary, link, at: Date.parse(e.time) }] : [];
  });
}
const CHECKABLE_HOSTS = ["arxiv.org", "eprint.iacr.org", "doi.org", "github.com", "gitlab.com", "groups.google.com", "gnusha.org",
  "lists.linuxfoundation.org", "delvingbitcoin.org", "bitcoincore.org", "bitcoinops.org", "nist.gov", "europa.eu"];
const HEDGED = /\b(?:will|would|could|can|cannot|can't|might|may|should|if|when|once|until|unless|going\s+to|gonna|imagine|suppose)\b/i;
const CLAIM = (() => {
  const what = "\\b(?:private\\s+keys?|seed\\s+phrase|wallets?|coins|funds|btc|bitcoins?|sats|puzzle)\\b";
  const done = "\\b(?:stolen|stole|drained|swept|emptied|hacked|recovered|cracked|extracted|derived|solved|compromised|leaked)\\b";
  return new RegExp(`${what}[\\s\\S]{0,60}${done}|${done}[\\s\\S]{0,60}${what}`, "i");
})();
/** What in a forum post can be checked; a bare keyword match is not. No link is ever requested. */
export function keyRecoveryCheckable(words: string): string | undefined {
  if (/\b[0-9a-f]{64}\b/i.test(words)) return "a transaction id or hash";
  if (/\b[13][1-9A-HJ-NP-Za-km-z]{25,34}\b/.test(words) || /\bbc1[02-9ac-hj-np-z]{11,71}\b/i.test(words)) return "a bitcoin address";
  for (const raw of words.match(/https?:\/\/[^\s<>"']+/gi) ?? []) {
    try {
      const url = new URL(raw.replace(/[.,;:!?)\]]+$/, "")), host = url.hostname.toLowerCase();
      if (CHECKABLE_HOSTS.some(h => host === h || host.endsWith(`.${h}`)) || /\.(?:gov|mil|edu)$/.test(host) || /\.(?:gov|ac)\.[a-z]{2}$/.test(host)
        || /\.pdf$/i.test(url.pathname)) return "a link to a paper, code or an official statement";
    } catch { /* An unparsable link counts as nothing. */ }
  }
  // Only a sentence stated as fact: questions and hedged or hypothetical sentences stay in the daily read.
  for (const sentence of words.match(/[^.!?\n]+[.!?]*/g) ?? [])
    if (!sentence.trim().endsWith("?") && !HEDGED.test(sentence) && CLAIM.test(sentence)) return "a claimed theft or recovered key";
}
export function keyRecoveryMatch(source: KeyRecoverySource, title: string, text: string): { term: string; wake: boolean } | undefined {
  const words = source.titleOnly ? title : `${title} ${text}`;
  const bitcoin = source.bitcoinOnly || /\b(?:bitcoin|btc|satoshi)\b/i.test(words);
  const near = (a: string, b: string) => new RegExp(`(?:${a})[\\s\\S]{0,60}(?:${b})|(?:${b})[\\s\\S]{0,60}(?:${a})`, "i").test(words);
  // A forum post wakes only when it carries something checkable; a bare keyword match stays in the daily read.
  const forum = source.id === "biz" || source.id.startsWith("bitcointalk-"), checkable = forum ? keyRecoveryCheckable(words) : undefined;
  const waking = (term: string) => !forum ? { term, wake: true } : checkable ? { term: `${term}, with ${checkable}`, wake: true } : { term, wake: false };
  if (/\bkey(?:\s+|-)recovery\b/i.test(words) && (bitcoin || /\b(?:secp256k1|ECDSA|elliptic\s+curve)\b/i.test(words)))
    return waking("key recovery with bitcoin or elliptic curve");
  if (near("\\b(?:secp256k1|ECDSA)\\b", "\\b(?:broken|break|breaks|breaking|crack|cracked|solved)\\b"))
    return waking("secp256k1 or ECDSA break");
  if (bitcoin && /\bshor\b/i.test(words)) return waking(source.bitcoinOnly ? "Shor" : "Shor with bitcoin");
  if (near("\\bprivate\\s+keys?\\b", "\\b(?:recover|recovered|recovering|recovery|extracted|derived|cracked)\\b"))
    return waking("private key recovery");
  for (const [pattern, term] of [[/\bsecp256k1\b/i, "secp256k1"], [/\bECDSA\b/i, "ECDSA"], [/\bkey(?:\s+|-)recovery\b/i, "key recovery"],
    [/\bBIP(?:-|\s+)360\b/i, "BIP-360"], [/\bP2QRH\b/i, "P2QRH"]] as const) if (pattern.test(words)) return { term, wake: false };
  if (bitcoin && /\bquantum\b/i.test(words)) return { term: source.bitcoinOnly ? "quantum" : "quantum with bitcoin", wake: false };
}
export function keyRecoveryTerm(source: KeyRecoverySource, title: string, text: string): string | undefined {
  return keyRecoveryMatch(source, title, text)?.term;
}
export function bitcoinDevThread(title: string): string {
  let subject = title.replace(/\s+/g, " ").trim();
  // List tags and repeated reply prefixes are decorations, not new subjects.
  while (/^(?:re\s*:|\[[^\]]+\])/i.test(subject)) subject = subject.replace(/^(?:re\s*:\s*|\[[^\]]+\]\s*)/i, "").trim();
  return subject.toLowerCase();
}
export function keyRecoveryKey(item: KeyRecoveryItem): string {
  if (item.source === "delving") {
    const u = new URL(item.link), topic = u.pathname.match(/^\/t\/[^/]+\/\d+(?=\/|$)/)?.[0];
    if (topic) return `delving:${u.origin}${topic}`;
  }
  if (item.source === "bitcoin-dev") return `bitcoin-dev:${bitcoinDevThread(item.title) || item.link}`;
  return `link:${item.link}`;
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
export function keyRecoveryLine(item: KeyRecoveryItem, term: string, now: number): string {
  const source = KEY_RECOVERY_SOURCES.find(s => s.id === item.source)!;
  return `${stressClock(now)}: ${source.name}: ${(oneLine(item.title) || oneLine(item.text)).slice(0, 200)} — ${item.link} (matched ${term}).`;
}

/** A committed suffix projection only: no collector lock, journal recovery, paid call or media read. */
export async function keyRecoveryXItems(root: string, since: number, signal: AbortSignal): Promise<KeyRecoveryItem[]> {
  if (!existsSync(join(root, "x-feed", "records"))) throw new Error("No local X archive.");
  const end = Date.now() + 45_000;
  while (true) {
    signal.throwIfAborted();
    const store = new XFeedStore(root, true);
    try {
      return xTextPostsFromRecords(store.readSnapshotSuffix(since, () => signal.throwIfAborted())).map(p =>
        ({ source: "x", title: "", text: p.text, link: `https://x.com/i/status/${p.id}`, at: Date.parse(p.created_at) }));
    } catch (e) { if (!(e instanceof XSnapshotBusyError || e instanceof XSnapshotChangedError)) throw e; }
    finally { await store.close(); }
    if (Date.now() >= end) throw new Error("X archive busy.");
    await pause(1000, undefined, { signal });
  }
}

export async function collectKeyRecoverySource(source: KeyRecoverySource, root: string, since: number, now: number, signal: AbortSignal,
  options: { text?: typeof publicText; x?: typeof keyRecoveryXItems; forums?: ForumState } = {}): Promise<KeyRecoveryItem[]> {
  if (source.id === "x") return (options.x ?? keyRecoveryXItems)(root, since, signal);
  if (source.id === "biz" || source.id.startsWith("bitcointalk-")) return collectForum(source, options.forums ?? emptyForumState(), now, signal);
  const raw = await (options.text ?? publicText)(source.id === "gdelt" ? keyRecoveryGdeltUrl() : source.url, signal);
  return source.id === "gdelt" ? keyRecoveryGdeltItems(raw, now) : keyRecoveryFeedItems(source, raw);
}

export function updateKeyRecoverySeen(state: KeyRecoveryState, source: KeyRecoverySource, items: KeyRecoveryItem[], now: number,
  first: boolean, since: number): string[] {
  const seen = new Map(state.seen.map(e => [e.key, structuredClone(e)]));
  const quiet = new Map(state.quiet.filter(e => e.time >= now - DAY && e.time <= now).map(e => [e.key, e]));
  const matches: { item: KeyRecoveryItem; term: string; wake: boolean }[] = [];
  // Old states may contain a newer post held by the daily cooldown. Reclassify it without changing its report record.
  for (const e of seen.values()) if (e.latest.source === source.id && e.handledItemLink !== e.latest.link && !e.pendingWake) {
    const match = keyRecoveryMatch(source, e.latest.title, e.latest.text);
    if (match?.wake) e.pendingWake = { item: e.latest, term: match.term };
  }
  for (const raw of items) {
    const item = itemSchema.parse(raw), link = safeLink(item.link);
    if (item.source !== source.id || !link || item.at > now) continue;
    item.link = link;
    const match = keyRecoveryMatch(source, item.title, item.text);
    if (match) matches.push({ item, ...match });
  }
  const lines: string[] = [];
  for (const { item, term, wake } of matches.sort((a, b) => a.item.at - b.item.at || (a.item.link > b.item.link ? 1 : a.item.link < b.item.link ? -1 : 0))) {
    const key = keyRecoveryKey(item);
    const grouped = key.startsWith("delving:") || key.startsWith("bitcoin-dev:"), old = seen.get(key);
    const stored = { ...item, title: oneLine(item.title).slice(0, 200), text: oneLine(item.text).slice(0, 200) };
    const entry: KeyRecoverySeen = old ?? { key, seenAt: now, latest: stored, term, reportedAt: null, handledItemLink: null };
    if (old && !grouped) continue;
    const newer = !old || item.at > old.latest.at || item.at === old.latest.at && item.link > old.latest.link;
    if (!newer) continue;
    entry.latest = stored; entry.term = term; entry.seenAt = now;
    // Initial feed backlogs are seeded without waking. Stored X posts also obey their publication cutoff after startup.
    if (first && item.at < now - DAY || source.id === "x" && item.at < since) {
      entry.handledItemLink = item.link;
    } else if (wake && entry.handledItemLink !== item.link) {
      // Quiet replies must not displace a waking post waiting for the topic's daily cooldown.
      entry.pendingWake = { item: stored, term };
    } else if (!wake && item.at >= now - DAY) {
      // Time is when this post was first seen, not the latest poll of an unchanged feed entry.
      quiet.delete(key); quiet.set(key, { key, time: now, source: source.name, title: stored.title || stored.text, link: item.link, term });
    }
    seen.delete(key); seen.set(key, entry);
  }
  for (const e of seen.values()) {
    const pending = e.pendingWake;
    if (e.latest.source !== source.id || !pending) continue;
    if (first && pending.item.at < now - DAY || source.id === "x" && pending.item.at < since) {
      e.handledItemLink = pending.item.link; delete e.pendingWake; continue;
    }
    if (e.reportedAt !== null && now - e.reportedAt < DAY) continue;
    lines.push(keyRecoveryLine(pending.item, pending.term, now));
    e.reportedAt = now; e.handledItemLink = pending.item.link; delete e.pendingWake; quiet.delete(e.key);
  }
  // Map insertion order keeps the most recently encountered new items and topic updates when the oldest entries are evicted.
  state.seen = [...seen.values()].slice(-KEY_RECOVERY_SEEN_LIMIT);
  state.quiet = [...quiet.values()].sort((a, b) => a.time - b.time).slice(-50);
  return lines;
}

export type KeyRecoveryOptions = { root: string; now: () => number; signal: AbortSignal; dryRun?: boolean; sources?: readonly KeyRecoverySource[];
  load?: () => KeyRecoveryState; save?: (s: KeyRecoveryState) => void; arming?: () => { startedAt: number; until: number } | null;
  collect?: (source: KeyRecoverySource, since: number, now: number, signal: AbortSignal) => Promise<KeyRecoveryItem[]>;
  lead?: (text: string, signal: AbortSignal) => Promise<"accepted" | "failed" | "uncertain"> };
export async function runKeyRecoveryWatch(options: KeyRecoveryOptions): Promise<{ skipped?: "unarmed" | "spacing"; hits: number; lines: string[]; wouldSend: string[]; errors: string[]; delivery?: string }> {
  const now = options.now(), state = structuredClone((options.load ?? (() => readKeyRecoveryState(options.root)))());
  const arming = (options.arming ?? (() => keyRecoveryArming(options.root, now)))();
  const empty = { hits: 0, lines: [], wouldSend: [], errors: [] };
  if (!options.dryRun && !arming) return { ...empty, skipped: "unarmed" };
  if (!options.dryRun && state.lastCheckAt !== null && now - state.lastCheckAt < 10 * MINUTE) return { ...empty, skipped: "spacing" };
  state.quiet = state.quiet.filter(e => e.time >= now - DAY && e.time <= now);
  const episode = arming?.startedAt ?? state.episodeStartedAt ?? now;
  if (state.episodeStartedAt !== episode) {
    state.episodeStartedAt = episode;
    // Monitoring gaps between episodes are not evidence of a continuous source outage.
    for (const s of Object.values(state.sources)) { s.failedSince = null; s.failureQueued = false; }
  }
  state.lastCheckAt = now;
  const save = () => { if (!options.dryRun) (options.save ?? (s => writeKeyRecoveryState(options.root, s)))(state); };
  // Commit the attempt clock before waiting, but advance each source's successful cursor only after its data is processed.
  save();
  const first = (s: KeyRecoverySource) => state.sources[s.id]?.initializedEpisode !== episode;
  const since = (s: KeyRecoverySource) => first(s) ? Math.max(0, now - 26 * 3_600_000) : state.sources[s.id]!.lastSuccessAt ?? now - DAY;
  const sources = options.sources ?? KEY_RECOVERY_ACTIVE_SOURCES;
  state.panicSources = sources.map(({ id, name }) => ({ id, name }));
  // A failed thread read must not advance any cursor past posts the watch never processed.
  const forumDrafts = sources.map(() => structuredClone(state.forums));
  const results = await Promise.allSettled(sources.map(async source =>
    (options.collect ?? ((s, from, at, signal) => collectKeyRecoverySource(s, options.root, from, at, signal,
      { forums: forumDrafts[sources.indexOf(source)] })))(source, since(source), now, options.signal)));
  const lines: string[] = [], errors: string[] = [];
  let hits = 0;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i]!, result = results[i]!;
    const status = state.sources[source.id] ??= { initializedEpisode: null, lastSuccessAt: null, failedSince: null, failureQueued: false };
    let failed = result.status === "rejected";
    if (result.status === "fulfilled") {
      try {
        const found = updateKeyRecoverySeen(state, source, result.value, now, first(source), source.id === "x" && !first(source) ? since(source) : 0);
        updatePanic(state.panic, source.id, result.value, now);
        const draft = forumDrafts[i]!;
        if (source.id === "biz") { state.forums.catalog = draft.catalog; state.forums.threads = draft.threads; }
        else if (source.id.startsWith("bitcointalk-") && draft.boards[source.id] !== undefined) state.forums.boards[source.id] = draft.boards[source.id]!;
        lines.push(...found); hits += found.length;
        status.initializedEpisode = episode; status.lastSuccessAt = now; status.failedSince = null; status.failureQueued = false;
      } catch { failed = true; }
    }
    if (failed) {
      errors.push(`${source.name}: source failed.`);
      status.failedSince ??= now;
      if (!status.failureQueued && now - status.failedSince >= 30 * MINUTE) {
        lines.push(`Key-recovery watch: ${source.name} failing since ${stressClock(status.failedSince)}`); status.failureQueued = true;
      }
    }
  }
  state.limiter = queueStressWake(state.limiter, KEY_RECOVERY_SUBJECT, lines);
  const queued = structuredClone(state.limiter);
  // As in stress-watch, cancellation keeps the complete queue and an uncertain dispatch consumes its wake slot.
  const taken = options.signal.aborted ? { state: state.limiter } : takeStressWake(state.limiter, KEY_RECOVERY_SUBJECT, now);
  state.limiter = taken.state;
  const message = taken.message ? `${taken.message}${taken.message.includes("GDELT news:") ? `\n\n${GDELT_ATTRIBUTION}` : ""}` : undefined;
  save();
  let delivery: string | undefined;
  if (message && !options.dryRun) {
    try { delivery = options.lead ? await options.lead(message, options.signal) : "failed"; } catch { delivery = "uncertain"; }
    if (delivery === "failed") state.limiter = queued;
    save();
  }
  return { hits, lines, wouldSend: message ? [message] : [], errors, ...(delivery ? { delivery } : {}) };
}

export const keyRecoveryLeadTransport = (link: string) => (text: string, signal: AbortSignal) =>
  notifyKeyRecoveryLead(link, text, signal, undefined, undefined, true);

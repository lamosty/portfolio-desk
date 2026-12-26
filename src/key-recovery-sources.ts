import { z } from "zod";
import { politeFetch } from "./data/polite-http";
import { SourceHttpError } from "./black-swan/failure";
import type { KeyRecoveryItem, KeyRecoverySource } from "./key-recovery-watch";

const instant = z.number().int().nonnegative();
const threadSchema = z.object({ after: instant, modified: z.string().nullable(), checkedAt: instant });
export const forumStateSchema = z.object({
  boards: z.record(z.string(), instant).default({}),
  catalog: z.object({ modified: z.string().nullable(), checkedAt: instant,
    threads: z.array(instant).max(1000) }).optional(),
  threads: z.record(z.string(), threadSchema).refine(v => Object.keys(v).length <= 1000).default({}),
});
export type ForumState = z.infer<typeof forumStateSchema>;
export const emptyForumState = (): ForumState => ({ boards: {}, threads: {} });
export function forumPlainText(html: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  // 4chan inserts <wbr> inside long words; a space there would split links and transaction ids.
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<\s*wbr\s*\/?\s*>/gi, "").replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (all, key: string) => {
      if (!key.startsWith("#")) return named[key.toLowerCase()] ?? all;
      const code = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : " ";
    }).replace(/\s+/g, " ").trim();
}
export function bitcointalkListing(source: KeyRecoverySource, raw: string, previous: number | undefined, now: number) {
  const rows = [...raw.matchAll(/<span\b[^>]*id=["']msg_(\d+)["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  if (!rows.length) throw new Error("Invalid Bitcointalk board listing.");
  let latest = previous ?? 0;
  const items: KeyRecoveryItem[] = [];
  for (const row of rows) {
    const id = Number(row[1]), url = new URL(forumPlainText(row[2]!), source.url);
    if (url.origin !== "https://bitcointalk.org" || !/^\?topic=\d+\.0$/.test(url.search)) continue;
    latest = Math.max(latest, id);
    if (previous !== undefined && id <= previous) continue;
    // Listings have no creation clock. Seed the first page quietly, then count newly observed topics.
    items.push({ source: source.id, title: forumPlainText(row[3]!), text: "", link: url.href, at: previous === undefined ? 0 : now });
  }
  return { latest, items };
}
const postSchema = z.object({ no: z.number().int().positive(), time: instant, sub: z.string().optional(), com: z.string().optional() });
export function bizCatalog(raw: string): number[] {
  const pages = z.array(z.object({ threads: z.array(postSchema) })).parse(JSON.parse(raw));
  return [...new Set(pages.flatMap(p => p.threads).filter(p => /\b(?:bitcoin|btc|quantum|private\s+keys?|P2PK|satoshi|ECDSA)\b/i
    .test(forumPlainText(`${p.sub ?? ""} ${p.com ?? ""}`))).map(p => p.no))];
}
export function bizThread(raw: string, thread: number, after: number, now: number): KeyRecoveryItem[] {
  const posts = z.object({ posts: z.array(postSchema) }).parse(JSON.parse(raw)).posts;
  if (posts[0]?.no !== thread) throw new Error("Invalid board thread.");
  return posts.filter(p => p.no > after && p.time * 1000 <= now).map(p => ({ source: "biz", title: forumPlainText(p.sub ?? ""),
    text: forumPlainText(p.com ?? ""), link: `https://boards.4chan.org/biz/thread/${thread}#p${p.no}`, at: p.time * 1000 }));
}
export type ForumRead = (url: string, signal: AbortSignal, modified?: string | null) => Promise<{ status: number; text: string; modified: string | null }>;
export const readForum: ForumRead = async (url, signal, modified) => {
  const r = await politeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    headers: { Accept: "application/json, text/html", ...(modified ? { "If-Modified-Since": modified } : {}) } });
  if (r.status === 304 || r.status === 404) return { status: r.status, text: "", modified: r.headers.get("last-modified") };
  if (!r.ok) throw new SourceHttpError(r.status);
  if (!r.body) throw new Error("Public source unavailable");
  const reader = r.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const q = await reader.read(); if (q.done) break; size += q.value.length;
    if (size > 8 * 1024 * 1024) throw new Error("Source too large"); chunks.push(q.value); } }
  finally { await reader.cancel().catch(() => {}); }
  const charset = /charset=([^;\s]+)/i.exec(r.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
  return { status: r.status, text: new TextDecoder(charset, { fatal: true }).decode(Buffer.concat(chunks)), modified: r.headers.get("last-modified") };
};
export async function collectForum(source: KeyRecoverySource, state: ForumState, now: number, signal: AbortSignal, read: ForumRead = readForum): Promise<KeyRecoveryItem[]> {
  if (source.id !== "biz") {
    const response = await read(source.url, signal);
    if (response.status !== 200) throw new SourceHttpError(response.status);
    const parsed = bitcointalkListing(source, response.text, state.boards[source.id], now);
    state.boards[source.id] = parsed.latest;
    return parsed.items;
  }
  if (!state.catalog || now - state.catalog.checkedAt >= 10_000) {
    const r = await read(source.url, signal, state.catalog?.modified);
    if (r.status !== 200 && r.status !== 304) throw new SourceHttpError(r.status);
    state.catalog = { modified: r.modified ?? state.catalog?.modified ?? null, checkedAt: now,
      threads: r.status === 304 ? state.catalog?.threads ?? [] : bizCatalog(r.text) };
    const current = new Set(state.catalog.threads.map(String));
    for (const id of Object.keys(state.threads)) if (!current.has(id)) delete state.threads[id];
  }
  const items: KeyRecoveryItem[] = [];
  for (const thread of state.catalog.threads) {
    const old = state.threads[thread];
    if (old && now - old.checkedAt < 10_000) continue;
    const r = await read(`https://a.4cdn.org/biz/thread/${thread}.json`, signal, old?.modified);
    if (r.status === 404) { state.threads[thread] = { after: old?.after ?? 0, modified: null, checkedAt: now }; continue; }
    if (r.status !== 200 && r.status !== 304) throw new SourceHttpError(r.status);
    const found = r.status === 304 ? [] : bizThread(r.text, thread, old?.after ?? 0, now);
    items.push(...found);
    // The cursor is committed with the caller's processed posts, never before them.
    state.threads[thread] = { after: Math.max(old?.after ?? 0, ...found.map(p => Number(p.link.split("#p")[1]))),
      modified: r.modified ?? old?.modified ?? null, checkedAt: now };
  }
  return items;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const HOUR = 3_600_000, WEEK = 168 * HOUR, time = z.number().int().nonnegative();
export const PANIC_WORDS = /\b(?:theft|stolen|hacked|drained|quantum|private\s+keys?|P2PK|Satoshi\s+coins\s+moving)\b/i;
export const panicStateSchema = z.object({ posts: z.array(z.object({ key: z.string(), source: z.string(), at: time })).max(5000),
  hours: z.array(z.object({ source: z.string(), at: time, count: time })).max(2000),
  checked: z.record(z.string(), time) });
export type PanicState = z.infer<typeof panicStateSchema>;
export const emptyPanicState = (): PanicState => ({ posts: [], hours: [], checked: {} });
export function updatePanic(state: PanicState, source: string, items: { link: string; title: string; text: string; at: number }[], now: number) {
  state.posts = state.posts.filter(p => p.at > now - WEEK && p.at <= now);
  state.hours = state.hours.filter(h => h.at >= now - WEEK && h.at <= now);
  const keys = new Set(state.posts.map(p => p.key)), hour = Math.floor(now / HOUR) * HOUR;
  if (!state.hours.some(h => h.source === source && h.at === hour)) state.hours.push({ source, at: hour, count: 0 });
  for (const p of items) {
    const key = `${source}:${p.link}`;
    if (p.at <= now - WEEK || p.at > now || keys.has(key) || !PANIC_WORDS.test(`${p.title} ${p.text}`)) continue;
    keys.add(key); state.posts.push({ key, source, at: p.at });
    const bucket = state.hours.find(h => h.source === source && h.at === Math.floor(p.at / HOUR) * HOUR);
    if (bucket) bucket.count++;
  }
  state.posts = state.posts.sort((a, b) => a.at - b.at).slice(-5000);
  state.checked[source] = now;
}
export const panicViewSchema = z.object({ source: z.string(), count: time, median: z.number().nonnegative().nullable(), hours: time, checkedAt: time.nullable() });
export type PanicView = z.infer<typeof panicViewSchema>;
export function panicViews(state: PanicState, sources: { id: string; name: string }[], now: number): PanicView[] {
  const hour = Math.floor(now / HOUR) * HOUR;
  return sources.map(s => {
    const counts = state.hours.filter(h => h.source === s.id && h.at >= hour - WEEK && h.at < hour).map(h => h.count).sort((a, b) => a - b);
    const mid = Math.floor(counts.length / 2);
    return { source: s.name, count: state.posts.filter(p => p.source === s.id && p.at > now - HOUR && p.at <= now).length,
      median: counts.length ? counts.length % 2 ? counts[mid]! : (counts[mid - 1]! + counts[mid]!) / 2 : null,
      hours: counts.length, checkedAt: state.checked[s.id] ?? null };
  });
}
export function readPanicViews(root: string, now: number): PanicView[] {
  try { const saved = z.object({ panic: panicStateSchema, panicSources: z.array(z.object({ id: z.string(), name: z.string() })) })
    .parse(JSON.parse(readFileSync(join(root, "key-recovery-watch.json"), "utf8")));
    return panicViews(saved.panic, saved.panicSources, now);
  } catch { return []; }
}
export function formatPanic(p: PanicView, now: number): string {
  return `Crowd panic, ${p.source}: ${p.count} observed posts in the last hour; 7-day hourly median ${p.median ?? "unavailable"} (${p.hours} observed hours)${p.checkedAt === null || now - p.checkedAt > 20 * 60_000 ? "; stale or unavailable" : ""}. Context only; no tested edge.`;
}

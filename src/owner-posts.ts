import { closeSync, constants, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { config } from "./config";
import { ownedText, safeRoot, withJournalLock } from "./idea-journal";
import type { OriginRow } from "./grade";

export const OWNER_POSTS_FILE = "owner-posts.jsonl";
export const postKinds = ["x-post", "screenshot", "article", "other"] as const;
export const posterHandle = z.string().trim().regex(/^@?[a-z0-9_]{1,30}$/i).transform(s => "@" + s.replace(/^@/, "").toLowerCase());
export const posterOutlet = z.string().trim().regex(/^[\p{L}\p{N}][\p{L}\p{N} ._'’&:-]{0,59}$/u);
export const postTicker = z.string().trim().regex(/^[a-z0-9][a-z0-9.\-/]{0,11}$/i).transform(s => s.toUpperCase());
export const postTimestamp = z.iso.datetime({ offset: true }).transform(s => new Date(s).toISOString());
export const postSourcePrice = z.number().positive().nullable();
export const postExtractionNote = z.enum(["The extracted posting date was invalid.", "The extracted source price was invalid."]);
const conversationSchema = z.url({ protocol: /^https?$/ }).refine(s => {
  const url = new URL(s);
  return !url.username && !url.password && !url.search && !url.hash
    && (/^\/hosts\/[\w-]+\/(claude|codex|opencode|shell)\/[\w%-]+$/.test(url.pathname) || /^\/chat\/[1-9]\d{0,8}$/.test(url.pathname));
}, "Use a Coplora conversation or chat link.");
export const ownerPostFields = {
  handle: posterHandle.optional(),
  replies: z.array(posterHandle).max(40).optional(),
  outlet: posterOutlet.optional(),
  postedOn: z.iso.date().nullish(),
  pastedAt: postTimestamp,
  conversation: conversationSchema,
  claim: z.string().trim().min(1).max(300),
  tickers: z.array(postTicker).max(20),
  kind: z.enum(postKinds),
  excerpt: z.string().trim().max(500),
  ideaId: z.string().regex(/^[\w-]{1,80}$/).optional(),
  ideaIds: z.array(z.string().regex(/^[\w-]{1,80}$/)).min(1).max(20).optional(),
  messageId: z.string().min(1).max(160).optional(),
  itemIndex: z.number().int().nonnegative().optional(),
};
const postInput = z.object(ownerPostFields);
const storedPostInput = postInput.extend({
  price: postSourcePrice.optional(),
  extractionNotes: z.array(postExtractionNote).max(2).optional(),
});
const postRow = storedPostInput.extend({ id: z.uuid(), channel: z.literal("telegram").optional() });
export type OwnerPostInput = z.input<typeof storedPostInput>;
export type OwnerPost = z.output<typeof postRow>;

export function ownerPostsText(root: string) {
  try {
    return ownedText(join(safeRoot(root), OWNER_POSTS_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new Error("The private owner post record is unreadable.");
  }
}

export function parseOwnerPosts(text: string): OwnerPost[] {
  try {
    if (text && !text.endsWith("\n")) throw new Error();
    const rows = text.split("\n").filter(Boolean).map(line => postRow.parse(JSON.parse(line)));
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error();
    return rows;
  } catch { throw new Error("The private owner post record is unreadable."); }
}

export const readOwnerPosts = (root: string) => parseOwnerPosts(ownerPostsText(root));

export function writeSweepFile(path: string, contents: string, durable = false) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600, flag: "wx", flush: durable });
  renameSync(temporary, path);
  if (durable) {
    const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

function mergePost(rows: OwnerPost[], post: OwnerPost) {
  const claim = post.claim.toLowerCase().replace(/\s+/g, " ");
  const match = rows.find(row => row.id === post.id || row.conversation === post.conversation && row.channel === post.channel && (
    post.messageId && row.messageId === post.messageId && (row.itemIndex ?? 0) === (post.itemIndex ?? 0)
    || (!post.messageId || !row.messageId) && row.pastedAt === post.pastedAt && row.kind === post.kind
      && (row.claim.toLowerCase().replace(/\s+/g, " ") === claim || post.excerpt !== "" && row.excerpt === post.excerpt)));
  const links = [...new Set([match?.ideaId, ...match?.ideaIds ?? [], post.ideaId, ...post.ideaIds ?? []].filter(id => id !== undefined))];
  const replies = post.replies ? [...new Set([...(match?.replies ?? []), ...post.replies])] : match?.replies;
  const row = postRow.parse({ ...post, ...match, messageId: match?.messageId ?? post.messageId, itemIndex: match?.itemIndex ?? post.itemIndex,
    replies, ideaId: links[0], ideaIds: links.length > 1 ? links : undefined, id: match?.id ?? post.id });
  if (match) rows[rows.indexOf(match)] = row;
  else rows.push(row);
  return { row, match };
}

// Caller owns the live journal lock. Prepare the merge before committing the
// idea delta so a bad draft cannot leave a committed idea pointing at bad data.
export function ownerPostPublication(root: string, changes: OwnerPost[]) {
  if (!changes.length) return () => {};
  const rows = readOwnerPosts(root);
  for (const change of changes) mergePost(rows, change);
  const merged = rows.map(row => JSON.stringify(row) + "\n").join("");
  return () => writeSweepFile(join(root, OWNER_POSTS_FILE), merged, true);
}

export function ownerPostChanges(original: string, draft: string) {
  if (original === draft) return [];
  const starting = new Map(parseOwnerPosts(original).map(row => [row.id, row]));
  const changes: OwnerPost[] = [];
  for (const row of parseOwnerPosts(draft)) {
    const old = starting.get(row.id);
    starting.delete(row.id);
    if (old && JSON.stringify(old) === JSON.stringify(row)) continue;
    if (old && JSON.stringify(mergePost([old], row).row) !== JSON.stringify(row))
      throw new Error("A job cannot rewrite an existing owner post.");
    changes.push(row);
  }
  if (starting.size) throw new Error("A job cannot remove existing owner posts.");
  return changes;
}

export function logOwnerPost(input: OwnerPostInput, root = config().dataDir, channel?: "telegram") {
  const parsed = postRow.safeParse({ ...input, channel, id: crypto.randomUUID() });
  if (!parsed.success) throw new Error("Invalid owner post fields.");
  return withJournalLock(root, () => {
    const rows = readOwnerPosts(root), { row, match } = mergePost(rows, parsed.data);
    if (!match || JSON.stringify(match) !== JSON.stringify(row))
      writeSweepFile(join(root, OWNER_POSTS_FILE), rows.map(value => JSON.stringify(value) + "\n").join(""), true);
    return { recorded: row.id, duplicate: !!match };
  });
}

export function ownerPostOrigins(rows: OwnerPost[]) {
  return new Set(rows.flatMap(row => row.handle ? [`x:${row.handle}`] : row.outlet ? [row.outlet.toLowerCase()] : []));
}

export function ownerPostsLine(week: { sent: number; recorded: number; rows: OwnerPost[] }, scores: Record<string, OriginRow>) {
  const origins = ownerPostOrigins(week.rows);
  const posters = Object.entries(scores).filter(([origin, row]) => origins.has(origin) && row.now?.n)
    .sort(([a, left], [b, right]) => right.now!.avgVsBenchPct - left.now!.avgVsBenchPct || right.now!.n - left.now!.n || a.localeCompare(b));
  const counts = `Posts you sent this week: ${week.sent}, recorded ${week.recorded}.`;
  const describe = ([origin, row]: [string, OriginRow]) => {
    const record = row.now!, pct = record.avgVsBenchPct, market = row.market;
    const way = market?.oneMarketDirection ?? market?.mostlyMarketDirection, moved = way === "rising" ? "rose" : "fell";
    const oneWay = !market?.label || !way ? ""
      : market.oneMarketDirection ? `, ${record.n === 1 ? "" : "all "}graded while the benchmark ${moved}: ${market.label}`
      : `, ${way === "rising" ? market.graded.marketUp : market.graded.marketDown} of ${market.graded.n} graded while the benchmark ${moved}: mostly one market direction`;
    return `${origin.replace(/^x:/, "")} (${pct > 0 ? "+" : ""}${pct}% vs the benchmark across ${record.n} ${record.n === 1 ? "call" : "calls"}${oneWay})`;
  };
  if (!posters.length) return `${counts} No poster has a graded share call yet.`;
  if (posters.length === 1) return `${counts} Only graded poster: ${describe(posters[0]!)}.`;
  return `${counts} Best poster: ${describe(posters[0]!)}. Worst poster: ${describe(posters.at(-1)!)}.`;
}

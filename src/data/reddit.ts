import { SaxesParser } from "saxes";

const MAX_BYTES = 2 * 1024 * 1024, EXCERPT = 1200;
export const REDDIT_READING_OFF = "Reddit reading is off because Reddit and Tradestie forbid automated collection.";
export type RedditArgs = { symbols?: string[]; subreddits?: string[]; sort?: "hot" | "new"; since?: string; limit?: number };
export type RedditPost = { id: string; title: string; subreddit: string; author: string | null; publishedAt: string | null; link: string; excerpt: string; excerptClipped: boolean; matchedSymbols: string[] };
type Aliases = { symbol: string; companyName?: string }[];
export type RedditCount = { ticker: string; commentCount: number; sentiment: string | null; sentimentScore: number | null };

function decodeHtml(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key: string) => {
    if (!key.startsWith("#")) return named[key.toLowerCase()] ?? all;
    const n = key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
  });
}
function plain(s: string): string {
  return decodeHtml(s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ").trim();
}
const utc = (s: string): string | null => /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC))$/i.test(s) && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
const escapeRE = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function matches(text: string, aliases: Aliases): string[] {
  return aliases.filter(a => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRE(a.symbol)}(?=$|[^\\p{L}\\p{N}_])`, "u").test(text)
    || new RegExp(`\\$${escapeRE(a.symbol)}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(text)
    || a.companyName && new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRE(a.companyName)}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(text)).map(a => a.symbol);
}

/** Atom and RSS are parsed as XML, never rendered; malformed/block HTML is not an empty feed. */
export function parseRedditFeed(xml: string, subreddit: string, aliases: Aliases = []): RedditPost[] {
  if (Buffer.byteLength(xml) > MAX_BYTES) throw new Error("Reddit feed exceeds size limit");
  const parser = new SaxesParser({ xmlns: false }), stack: { name: string; text: string }[] = [], posts: RedditPost[] = [];
  let fields: Record<string, string> | undefined, entryDepth = 0, root = "", nodes = 0;
  const local = (name: string) => name.split(":").at(-1)!.toLowerCase();
  parser.on("doctype", () => { throw new Error("Reddit feed DTD refused"); });
  parser.on("opentag", tag => {
    const name = local(tag.name);
    if (++nodes > 30_000 || stack.length >= 40) throw new Error("Reddit feed structure limit");
    if (!stack.length) { root = name; if (!["feed", "rss", "rdf"].includes(root)) throw new Error("Not an RSS/Atom feed"); }
    stack.push({ name, text: "" });
    if (["entry", "item"].includes(name)) { if (fields) throw new Error("Nested Reddit entry"); fields = {}; entryDepth = stack.length; }
    if (fields && name === "link" && (!tag.attributes.rel || tag.attributes.rel === "alternate") && typeof tag.attributes.href === "string") fields.link = tag.attributes.href;
  });
  const text = (s: string) => { if (stack.length) stack.at(-1)!.text += s; };
  parser.on("text", text); parser.on("cdata", text);
  parser.on("closetag", () => {
    const node = stack.pop()!;
    if (!fields) return;
    if (stack.length === entryDepth && (node.text.trim() || fields[node.name] === undefined)) fields[node.name] = node.text.trim();
    if (node.name === "name" && stack.at(-1)?.name === "author") fields.authorName = node.text.trim();
    if (stack.length === entryDepth - 1) {
      const link = fields.link ?? "", title = plain(fields.title ?? "");
      // Post links stay on Reddit. External links in excerpts remain text, never fetched.
      let valid = false;
      try { const u = new URL(link); valid = u.protocol === "https:" && ["www.reddit.com", "reddit.com", "old.reddit.com"].includes(u.hostname) && !u.username && !u.password && !u.port && /^\/r\/[^/]+\/comments\//i.test(u.pathname); } catch { /* Invalid source entry. */ }
      if (valid && title) {
        const body = plain(fields.content ?? fields.description ?? fields.summary ?? ""), rawDate = fields.published ?? fields.pubdate ?? fields.date ?? "";
        posts.push({ id: fields.id ?? fields.guid ?? link, title, subreddit: new URL(link).pathname.split("/")[2] ?? subreddit, author: fields.authorName || plain(fields.author ?? fields.creator ?? "") || null,
          publishedAt: utc(rawDate), link, excerpt: body.slice(0, EXCERPT), excerptClipped: body.length > EXCERPT, matchedSymbols: matches(`${title}\n${body}`, aliases) });
      }
      fields = undefined;
    } else if (stack.length) stack.at(-1)!.text += node.text;
  });
  parser.write(xml).close();
  if (!root) throw new Error("Empty Reddit feed");
  return posts;
}

export function parseRedditCounts(raw: string): RedditCount[] {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length > 50) throw new Error("Invalid Tradestie counts");
  return rows.map(row => {
    if (!row || typeof row.ticker !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/.test(row.ticker) || !Number.isSafeInteger(row.no_of_comments) || row.no_of_comments < 0
      || row.sentiment !== undefined && row.sentiment !== null && typeof row.sentiment !== "string"
      || row.sentiment_score !== undefined && row.sentiment_score !== null && (typeof row.sentiment_score !== "number" || !Number.isFinite(row.sentiment_score))) throw new Error("Invalid Tradestie counts");
    return { ticker: row.ticker.toUpperCase(), commentCount: row.no_of_comments, sentiment: row.sentiment ?? null, sentimentScore: row.sentiment_score ?? null };
  });
}

/** Collection is disabled; existing snapshots are neither read nor changed. */
export async function readReddit(_args: RedditArgs = {}, _runtime: unknown = {}, _signal?: AbortSignal): Promise<string> {
  return REDDIT_READING_OFF;
}

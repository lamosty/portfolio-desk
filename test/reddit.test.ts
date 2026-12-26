import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRedditCounts, parseRedditFeed, readReddit, REDDIT_READING_OFF } from "../src/data/reddit";
import { withCachedData } from "../src/data/access";
const atom = readFileSync(join(import.meta.dir, "fixtures/reddit/wsb-search.atom"), "utf8");
const counts = readFileSync(join(import.meta.dir, "fixtures/reddit/tradestie.json"), "utf8");

test("synthetic Reddit Atom retains author, UTC times, links, readable capped excerpts and conservative matches", () => {
  const rows = parseRedditFeed(atom, "wallstreetbets", [{ symbol: "FICC", companyName: "Fictional Coin Corp" }, { symbol: "FICX" }]);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ id: "t3_fixture001", title: "Paper rocket test 🚀", subreddit: "wallstreetbets", author: "/u/fixture_cedar", publishedAt: "2026-10-16T18:10:00.000Z", matchedSymbols: [] });
  expect(rows[0]!.excerpt).toContain("Invented balance sheet & pretend cash");
  expect(rows[0]!.excerpt).not.toMatch(/<[^>]*>|&#\d+;|&amp;/);
  expect(rows[1]!.excerpt).toHaveLength(1200); expect(rows[1]!.excerptClipped).toBe(true);
  expect(rows[1]!.matchedSymbols).not.toContain("FICC"); // A lowercase "ficc flip" is not a ticker.
  expect(rows[2]!.matchedSymbols).toEqual(["FICX"]);
  expect(parseRedditFeed(atom.replace(/<published>[^<]*<\/published>/g, ""), "wallstreetbets").every(p => p.publishedAt === null)).toBe(true);
});

test("RSS, CDATA, nested HTML, published-over-updated, cashtags and company names", () => {
  const rss = '<rss><channel><item><guid>first</guid><title>Fictional Coin Corp &amp; $ficc</title><author>/u/test</author><pubDate>Mon, 19 Oct 2026 15:00:00 GMT</pubDate><link>https://www.reddit.com/r/stocks/comments/abc/title/</link><description><![CDATA[<p>FICC&#39;s &amp; gains<br/>now</p><script>hidden()</script>]]></description></item></channel></rss>';
  expect(parseRedditFeed(rss, "stocks", [{ symbol: "FICC", companyName: "Fictional Coin Corp" }])[0]).toMatchObject({ id: "first", title: "Fictional Coin Corp & $ficc", author: "/u/test", publishedAt: "2026-10-19T15:00:00.000Z", excerpt: "FICC's & gains now", matchedSymbols: ["FICC"] });
  const changed = atom.replaceAll("2026-10-16T18:10:00+00:00</published>", "2026-10-14T19:03:26-02:00</published>");
  expect(parseRedditFeed(changed, "wallstreetbets")[0]!.publishedAt).toBe("2026-10-14T21:03:26.000Z");
});

test("malformed XML, refusal HTML and DTD are explicit parser errors; unsafe links are excluded", () => {
  for (const raw of ["<html><body>blocked</body></html>", "<feed><entry></feed>", '<!DOCTYPE feed [<!ENTITY x "bad">]><feed/>', ""]) expect(() => parseRedditFeed(raw, "stocks")).toThrow();
  expect(parseRedditFeed(atom.replaceAll("https://www.reddit.com/r/wallstreetbets/comments/", "https://evil.example/r/wallstreetbets/comments/"), "wallstreetbets")).toEqual([]);
});

test("synthetic Tradestie counts preserve only third-party counts and sentiment", () => {
  const rows = parseRedditCounts(counts), raw = JSON.parse(counts);
  expect(rows).toHaveLength(50);
  expect(rows[0]).toEqual({ ticker: raw[0].ticker, commentCount: raw[0].no_of_comments, sentiment: raw[0].sentiment, sentimentScore: raw[0].sentiment_score });
  for (const raw of ['{}', '[{"ticker":"FICY","no_of_comments":-1}]', '[{"ticker":"FICY","no_of_comments":1,"sentiment_score":"bullish"}]']) expect(() => parseRedditCounts(raw)).toThrow();
});

test("disabled collection makes no requests and preserves saved snapshots exactly", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-reddit-off-"));
  const folder = join(root, "reddit/snapshots");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "saved.json"), saved = '{"raw":"saved snapshot"}\n';
  writeFileSync(file, saved);
  let requests = 0, aliases = 0;
  const runtime = { dataDir: root, fetch: async () => { requests++; throw new Error("Network forbidden"); }, companyName: async () => { aliases++; return "Unused"; } };
  try {
    expect(await readReddit({ symbols: ["FICC"] }, runtime)).toBe(REDDIT_READING_OFF);
    expect(await withCachedData(() => readReddit({}, runtime))).toBe(REDDIT_READING_OFF);
    expect([requests, aliases]).toEqual([0, 0]);
    expect(readFileSync(file, "utf8")).toBe(saved);
    expect(readdirSync(folder)).toEqual(["saved.json"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("registered MCP tool is callable through tools wrapper with fixtures and no issuer refresh", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const root = mkdtempSync(join(tmpdir(), "desk-reddit-mcp-"));
  const client = new Client({ name: "reddit-fixture", version: "1" });
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter((row): row is [string, string] => typeof row[1] === "string"));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "fixtures/reddit-server.ts")], env: { ...env, DESK_DATA_DIR: root, OML_DIR: root, TMPDIR: join(root, "tmp") }, stderr: "pipe" }));
    expect((await client.listTools()).tools.filter(t => t.name === "read_reddit")).toHaveLength(1);
    const response = await client.callTool({ name: "read_reddit", arguments: { symbols: ["FICC"], subreddits: ["stocks"], since: "2026-10-01T00:00:00Z", limit: 2 } });
    expect(response.isError).not.toBe(true);
    const content = response.content as { type: string; text: string }[];
    expect(content).toEqual([{ type: "text", text: REDDIT_READING_OFF }]);
  } finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
}, 15000);
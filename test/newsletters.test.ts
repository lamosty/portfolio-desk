import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { collectNewsletters, readNewsletters } from "../src/data/newsletters";

for (const [scenario, description] of Object.entries({
  parse: "reads full RSS content and marks only explicit paid previews",
  dedup: "deduplicates items and atomically appends private immutable revisions",
  conditional: "uses conditional GET, adds no records on 304 and never sends an owner address",
  reader: "returns newest items with caps, full text, pagination and untrusted marking",
  privacy: "keeps query and path feed credentials private while reading existing snapshots",
  failures: "keeps validators on failure, records safe run status and respects cancellation",
  concurrency: "excludes overlapping collectors and refuses symlinked records",
  mcp: "registers read_newsletters and returns stored untrusted text through MCP without network",
})) {
  test(`newsletters: ${description}`, () => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures", "newsletters-probe.ts"), scenario], { env: process.env, stdout: "pipe", stderr: "pipe" });
    expect(run.stderr.toString()).toBe(""); expect(run.exitCode).toBe(0); expect(run.stdout.toString().trim()).toBe("ok");
  }, 15_000);
}

for (const field of ["guid", "link", "title", "text"] as const) test(`newsletters: scrubs a private feed address repeated in RSS ${field}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "newsletter-content-privacy-"));
  const privateFeed = "https://newsletter.example/private/fictional-path/feed?subscriber=fictional-query&format=rss";
  const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  try {
    writeFileSync(join(dir, "newsletters.json"), JSON.stringify({ feeds: [{ name: "Synthetic letter", topic: "test", url: privateFeed }] }), { mode: 0o600 });
    const publicLink = "https://newsletter.example/p/synthetic-article";
    const rss = `<rss version="2.0"><channel><title>Synthetic letter</title><item>
      <guid>${escape(field === "guid" ? `prefix:${privateFeed}:suffix` : "synthetic-item")}</guid>
      <link>${escape(field === "link" ? privateFeed : publicLink)}</link>
      <title>${escape(field === "title" ? privateFeed : "Synthetic article")}</title><pubDate>Mon, 16 Nov 2026 12:00:00 GMT</pubDate>
      <description><![CDATA[<p>${field === "text" ? `Your private RSS feed: ${escape(privateFeed)} and again ${escape(privateFeed)}` : "Synthetic article text."}</p>]]></description>
      </item></channel></rss>`;
    expect((await collectNewsletters({ dataDir: dir, fetch: async () => new Response(rss) })).status).toBe("complete");
    const path = join(dir, "newsletters", "records", "00000001.jsonl"), before = readFileSync(path, "utf8");
    expect(JSON.parse(before).feed.url === privateFeed).toBe(true);
    const result = readNewsletters({ since: "2026-11-01T00:00:00Z", fullText: true }, dir);
    expect(result.items).toHaveLength(1);
    expect(JSON.stringify(result).includes(privateFeed)).toBe(false);
    expect(JSON.stringify(result).includes("fictional-query")).toBe(false);
    expect(JSON.stringify(result).includes("fictional-path")).toBe(false);
    const item = result.items[0]!;
    expect(Object.hasOwn(item.feed, "url")).toBe(false);
    expect(item.id).toBe(field === "guid" ? undefined : "synthetic-item");
    expect(item.link).toBe(field === "link" ? undefined : publicLink);
    if (field === "title") expect(item.title).toBe("[private feed address]");
    if (field === "text") {
      expect(item.text).toBe("Your private RSS feed: [private feed address] and again [private feed address]");
      expect(item.truncated).toBe(false);
      expect(item.returnedCharacters).toBe(item.text.length);
      const clipped = readNewsletters({ since: "2026-11-01T00:00:00Z", maxChars: 60 }, dir).items[0]!;
      expect(clipped.text).toBe(item.text.slice(0, 60));
      expect(clipped.truncated).toBe(true);
    }
    expect(readFileSync(path, "utf8") === before).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("newsletters: scrubs other configured and retired feed addresses from metadata and encoded links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "newsletter-cross-feed-"));
  const old = "https://newsletter.example/private/fictional-old/feed", other = "https://other.example/feed?subscriber=fictional-other";
  try {
    const file = join(dir, "newsletters.json");
    writeFileSync(file, JSON.stringify({ feeds: [{ name: "Synthetic", topic: "test", url: old }] }), { mode: 0o600 });
    const rss = `<rss><channel><item><guid>synthetic</guid><link>https://newsletter.example/p/public</link><title>Synthetic</title>
      <pubDate>Mon, 16 Nov 2026 12:00:00 GMT</pubDate><description><![CDATA[<p>${other} and ${old}</p>]]></description></item></channel></rss>`;
    expect((await collectNewsletters({ dataDir: dir, fetch: async () => new Response(rss) })).status).toBe("complete");
    writeFileSync(file, JSON.stringify({ feeds: [{ name: "Other", topic: "test", url: other }] }));
    const path = join(dir, "newsletters", "records", "00000001.jsonl"), record = JSON.parse(readFileSync(path, "utf8"));
    record.feed.name = other; record.feed.topic = old;
    record.id = `prefix:${encodeURIComponent(other)}`;
    record.link = `https://newsletter.example/redirect?url=${encodeURIComponent(old).replace(/%[0-9A-F]{2}/g, s => s.toLowerCase())}`;
    record.title = encodeURIComponent(other).replace(/%[0-9A-F]{2}/g, s => s.toLowerCase());
    record.text += ` and ${record.title}`; record.characters = record.text.length;
    writeFileSync(path, JSON.stringify(record));
    const statusPath = join(dir, "newsletters", "status.json"), status = JSON.parse(readFileSync(statusPath, "utf8"));
    status.feeds[0].feed = old; writeFileSync(statusPath, JSON.stringify(status));
    const result = readNewsletters({ since: "2026-11-01T00:00:00Z", fullText: true }, dir);
    expect(JSON.stringify(result).includes("fictional-")).toBe(false);
    expect(result.items[0]!.id).toBeUndefined(); expect(result.items[0]!.link).toBeUndefined();
    expect(result.items[0]!.text).toBe("[private feed address] and [private feed address] and [private feed address]");
    expect(result.items[0]!.title).toBe("[private feed address]");
    expect(result.items[0]!.feed.name).toBe("[private feed address]");
    expect(result.items[0]!.feed.topic).toBe("[private feed address]");
    expect(result.status!.feeds[0]!.feed).toBe("[private feed address]");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

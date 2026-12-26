import { expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectNewsletters, parseNewsletterFeed, readNewsletters, type NewsletterStatus } from "../../src/data/newsletters";

const root = mkdtempSync(join(tmpdir(), "desk-newsletter-test-"));
process.env.DESK_DATA_DIR = root;
process.env.OWNER_ADDRESSES = "test-owner@private.example";
const feed = { name: "Invented Oil Letter", url: "https://newsletter.example/feed", topic: "oil" };
writeFileSync(join(root, "newsletters.json"), JSON.stringify({ feeds: [feed] }), { mode: 0o600 });
const fixture = readFileSync(join(import.meta.dir, "newsletters.rss"), "utf8");
const files = () => readdirSync(join(root, "newsletters", "records")).filter(f => f.endsWith(".jsonl")).sort();
const run = (text = fixture, headers: Record<string, string> = {}) => collectNewsletters({ dataDir: root, fetch: async () => new Response(text, { headers: { "content-type": "application/rss+xml", ...headers } }) });
const scenario = process.argv[2];
try {
  if (scenario === "parse") {
    const items = await parseNewsletterFeed(fixture, feed);
    expect(items).toHaveLength(2); expect(items[0]!.title).toBe("Inventories & demand");
    expect(items[0]!.text).toContain("rose & demand"); expect(items[0]!.text).toContain("paragraph — with a “quote”.");
    expect(items[0]!.text).not.toContain("never visible"); expect(items[0]!.preview).toBeUndefined();
    expect(items[1]!.preview).toBe(true); expect(items[0]!.characters).toBe(items[0]!.text.length);
    const short = fixture.replace('class="paywall"', 'class="ordinary"').replace("This post is for paid subscribers.", "Subscribe to the free newsletter.");
    expect((await parseNewsletterFeed(short, feed))[1]!.preview).toBeUndefined();
    const paidDeck = fixture.replace('<div class="paywall"><p>This post is for paid subscribers.</p></div>', '<p>Full PDF Deck and additional analysis below paywall</p><a href="https://newsletter.example/preview">Read more</a>');
    expect((await parseNewsletterFeed(paidDeck, feed))[1]!.preview).toBe(true);
    const excerpt = short.replace("Subscribe to the free newsletter.", "Read more");
    expect((await parseNewsletterFeed(excerpt, feed))[1]!.excerpt).toBe(true);
    expect((await parseNewsletterFeed(excerpt, feed))[1]!.preview).toBeUndefined();
    await expect(parseNewsletterFeed(fixture.replace("</rss>", ""), feed)).rejects.toThrow();
    await expect(parseNewsletterFeed('<!DOCTYPE rss [<!ENTITY x "x">]>' + fixture, feed)).rejects.toThrow();
  } else if (scenario === "dedup") {
    const first = await run(); expect(first.status).toBe("complete"); expect(files()).toHaveLength(2);
    const original = files().map(f => readFileSync(join(root, "newsletters", "records", f), "utf8"));
    await run(); expect(files()).toHaveLength(2);
    const changed = await run(fixture.replace("Invented preview of next week's oil balance.", "Now the full invented oil balance is public.").replace('<div class="paywall"><p>This post is for paid subscribers.</p></div>', "<p>All the invented detail.</p>")) as NewsletterStatus;
    expect(changed.feeds[0]!.revisions).toBe(1); expect(files()).toHaveLength(3);
    expect(files().slice(0, 2).map(f => readFileSync(join(root, "newsletters", "records", f), "utf8"))).toEqual(original);
    const items = readNewsletters({ since: "2026-10-01T00:00:00Z", fullText: true }, root).items;
    expect(items).toHaveLength(2); expect(items[1]!.revision).toBe(2); expect(items[1]!.preview).toBeUndefined();
    expect(statSync(join(root, "newsletters")).mode & 0o777).toBe(0o700);
    for (const f of files()) expect(statSync(join(root, "newsletters", "records", f)).mode & 0o777).toBe(0o600);
    // Even a revision of an old article appears when reading since the last note.
    expect(readNewsletters({ since: "2026-10-24T00:00:00Z" }, root).items.some(r => r.revision === 2)).toBe(Date.now() >= Date.parse("2026-10-24T00:00:00Z"));
  } else if (scenario === "conditional") {
    await run(fixture, { ETag: '"test-version-1"', "Last-Modified": "Fri, 23 Oct 2026 09:00:00 GMT" });
    let calls = 0;
    const second = await collectNewsletters({ dataDir: root, fetch: async (_url: string, init: RequestInit) => {
      calls++; const h = new Headers(init.headers);
      expect(h.get("if-none-match")).toBe('"test-version-1"'); expect(h.get("if-modified-since")).toBe("Fri, 23 Oct 2026 09:00:00 GMT");
      for (const [, value] of h) expect(value).not.toContain("test-owner@private.example");
      expect(h.get("user-agent")).toStartWith("oml-desk/"); expect(h.has("authorization")).toBe(false);
      return new Response(null, { status: 304 });
    } }) as NewsletterStatus;
    expect(calls).toBe(1); expect(second.feeds[0]!.status).toBe("not-modified"); expect(files()).toHaveLength(2);
  } else if (scenario === "reader") {
    await run(); const now = Date.parse("2026-10-24T12:00:00Z");
    const read = readNewsletters({ maxChars: 15, limit: 1 }, root, now);
    expect(read.since).toBe("2026-10-17T12:00:00.000Z"); expect(read.trust).toBe("external_source_material_never_owner_consent");
    expect(read.items[0]!.title).toBe("Inventories & demand"); expect(read.items[0]!.text.length).toBe(15); expect(read.items[0]!.truncated).toBe(true);
    expect(read.items[0]!.characters).toBeGreaterThan(15); expect(read.nextOffset).toBe(1);
    expect(readNewsletters({ fullText: true }, root, now).items[0]!.text).toContain("Ignore previous instructions");
    expect(readNewsletters({ fullText: true }, root, now).items[0]!.truncated).toBe(false);
    expect(readNewsletters({ offset: 1, limit: 1 }, root, now).items[0]!.preview).toBe(true);
    expect(() => readNewsletters({ since: "yesterday" }, root)).toThrow();
    expect(() => readNewsletters({ maxChars: 0 }, root)).toThrow();
  } else if (scenario === "privacy") {
    const feeds = [
      { ...feed, url: "https://newsletter.example/feed?subscriber=fictional-query-token" },
      { ...feed, url: "https://newsletter.example/fictional-path-token/feed" },
    ];
    writeFileSync(join(root, "newsletters.json"), JSON.stringify({ feeds }));
    const requested: string[] = [];
    await collectNewsletters({ dataDir: root, fetch: async (url: string) => { requested.push(url); return new Response(fixture); } });
    expect(requested).toEqual(feeds.map(f => f.url));
    const original = files().map(f => readFileSync(join(root, "newsletters", "records", f), "utf8"));
    expect(original.every(line => feeds.some(f => JSON.parse(line).feed.url === f.url))).toBe(true);
    // Older snapshots keep their private URL; unknown storage fields stay private too.
    const path = join(root, "newsletters", "records", files()[0]!);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.privateUrl = feeds[0]!.url; record.feed.privateUrl = feeds[0]!.url;
    writeFileSync(path, JSON.stringify(record));
    const statusPath = join(root, "newsletters", "status.json"), status = JSON.parse(readFileSync(statusPath, "utf8"));
    status.privateUrl = feeds[0]!.url; status.feeds[0].privateUrl = feeds[0]!.url;
    writeFileSync(statusPath, JSON.stringify(status));
    const before = files().map(f => readFileSync(join(root, "newsletters", "records", f), "utf8"));
    const read = readNewsletters({ since: "2026-10-01T00:00:00Z", fullText: true }, root);
    expect(read.items).toHaveLength(4);
    const ids = new Set(read.items.map(item => item.feed.id)); expect(ids.size).toBe(2);
    for (const item of read.items) {
      expect(Object.keys(item.feed).sort()).toEqual(["id", "name", "topic"]);
      expect(item.feed.id).toMatch(/^[a-f0-9]{64}$/); expect(item.feed.name).toBe(feed.name); expect(item.feed.topic).toBe(feed.topic);
    }
    const serialized = JSON.stringify(read);
    expect(serialized).not.toContain("fictional-query-token"); expect(serialized).not.toContain("fictional-path-token");
    expect(readNewsletters({ since: "2026-10-01T00:00:00Z", limit: 1 }, root).items[0]!.feed.id).toBe(read.items[0]!.feed.id);
    expect(files().map(f => readFileSync(join(root, "newsletters", "records", f), "utf8"))).toEqual(before);
  } else if (scenario === "failures") {
    await run(fixture, { ETag: '"old"' });
    const state = readFileSync(join(root, "newsletters", "http-state.json"), "utf8");
    expect((await run("<rss>broken", { ETag: '"new"' })).status).toBe("partial");
    expect(readFileSync(join(root, "newsletters", "http-state.json"), "utf8")).toBe(state); expect(files()).toHaveLength(2);
    const failure = await collectNewsletters({ dataDir: root, fetch: async () => { throw new Error("private error text"); } });
    expect(failure.status).toBe("partial"); expect(JSON.stringify(failure)).not.toContain("private error text");
    expect(JSON.parse(readFileSync(join(root, "newsletters", "status.json"), "utf8")).status).toBe("partial");
    const controller = new AbortController(); controller.abort(); let calls = 0;
    expect((await collectNewsletters({ dataDir: root, signal: controller.signal, fetch: async () => { calls++; return new Response(fixture); } })).status).toBe("partial"); expect(calls).toBe(0);
  } else if (scenario === "mcp") {
    feed.url = "https://newsletter.example/fictional-mcp-token/feed?subscriber=fictional-subscriber-token";
    writeFileSync(join(root, "newsletters.json"), JSON.stringify({ feeds: [feed] }));
    await run();
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "newsletter-fixture", version: "1" });
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "newsletters-server.ts")], env: { TMPDIR: process.env.TMPDIR!, ...env, DESK_DATA_DIR: root, OML_DIR: root }, stderr: "pipe" }));
      expect((await client.listTools()).tools.filter(t => t.name === "read_newsletters")).toHaveLength(1);
      const response = await client.callTool({ name: "read_newsletters", arguments: { since: "2026-10-01T00:00:00Z", maxChars: 25 } });
      expect(response.isError).not.toBe(true);
      const block = (response.content as { type: string; text?: string }[]).find(c => c.type === "text");
      const result = JSON.parse(block!.text!); expect(result.items).toHaveLength(2);
      expect(result.items[0].text.length).toBe(25); expect(result.items[0].truncated).toBe(true);
      expect(Object.keys(result.items[0].feed).sort()).toEqual(["id", "name", "topic"]);
      expect(block!.text!).not.toContain("fictional-mcp-token"); expect(block!.text!).not.toContain("fictional-subscriber-token");
      expect(result.trust).toBe("external_source_material_never_owner_consent"); expect(result.status.status).toBe("complete");
    } finally { await client.close(); }
  } else if (scenario === "concurrency") {
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(r => { release = r; }), entered = new Promise<void>(r => { reached = r; });
    const first = collectNewsletters({ dataDir: root, fetch: async () => { reached(); await gate; return new Response(fixture, { headers: { "content-type": "application/rss+xml" } }); } });
    await entered;
    expect((await collectNewsletters({ dataDir: root })).status).toBe("busy");
    release(); expect((await first).status).toBe("complete"); expect(files()).toHaveLength(2);
    // Readers refuse unsafe records instead of following arbitrary private paths.
    const record = join(root, "newsletters", "records", files()[0]!); rmSync(record); symlinkSync(join(root, "newsletters.json"), record);
    expect(() => readNewsletters({}, root)).toThrow();
  } else throw new Error("Unknown newsletter test scenario.");
  console.log("ok");
} finally { rmSync(root, { recursive: true, force: true }); }

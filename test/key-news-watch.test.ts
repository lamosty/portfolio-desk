import "./fixtures/scoring-config";
import { config } from "../src/config";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capKeyNewsMessage, emptyKeyNewsState, keyNewsCoreFix, keyNewsCoreKind, keyNewsCoreNotesText, keyNewsItems, keyNewsMatch,
  keyNewsPair, keyNewsUrgent, parseKeyNewsState, readKeyNewsState, runKeyNewsWatch, writeKeyNewsState, type KeyNewsCoreReader,
  type KeyNewsState } from "../src/key-news-watch";

const keyNews = {
  headlines: { name: "Example Wire", url: "https://wire.example/feed.xml", titlePrefix: "Example Wire: " },
  search: { name: "Example Search", url: "https://search.example/rss" },
};
const minute = 60_000, start = Date.parse("2026-12-03T10:00:00Z");
type Row = { guid: string; title: string; at: number };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const feed = (rows: Row[]) => `<rss version="2.0"><channel><title>Example feed</title>${rows.map(r =>
  `<item><title>Example Wire: ${esc(r.title)}</title><link>https://news.example/${r.guid}</link><pubDate>${new Date(r.at).toUTCString()}</pubDate><guid isPermaLink="false">${r.guid}</guid></item>`).join("")}</channel></rss>`;
const background: Row[] = [
  { guid: "1", title: "Example central bank holds rates steady", at: start - 30 * minute },
  { guid: "2", title: "Fictional retailer raises full-year outlook", at: start - 20 * minute },
];
const stories = [
  "Agency advisory warns of weakness in RSA encryption at example vendor",
  "Example lab says post-quantum migration will break legacy signatures",
  "Fictional regulator issues cryptography disclosure rules for banks",
  // No money figure, secp256k1, Bitcoin Core release or demonstrated attack: an urgent word would take it past the limiter.
  "Imaginary chipmaker reports RSA flaw compromised wallets",
];

// The title ends with " - Publisher" and a source element names the publisher.
type SearchRow = Row & { publisher: string };
const searchFeed = (rows: SearchRow[]) => `<rss version="2.0"><channel><title>Example Search</title>${rows.map(r =>
  `<item><title>${esc(r.title)} - ${esc(r.publisher)}</title><link>https://search.example/rss/articles/${r.guid}</link><guid isPermaLink="false">${r.guid}</guid><pubDate>${new Date(r.at).toUTCString()}</pubDate><description>x</description><source url="https://publisher.example">${esc(r.publisher)}</source></item>`).join("")}</channel></rss>`;

function harness(initial: KeyNewsState = emptyKeyNewsState()) {
  let state: KeyNewsState = structuredClone(initial), at = start, rows: Row[] = [...background], failing = false, searchFailing = false;
  let searchRows: SearchRow[] = [{ guid: "g1", title: "Example lab publishes cryptography survey", publisher: "Example Wire", at: start - 40 * minute }];
  let outcome: "accepted" | "failed" | "uncertain" = "accepted";
  let urgentOutcome: "accepted" | "failed" | "uncertain" = "accepted";
  const sent: string[] = [], urgentSent: string[] = [], searchAsks: number[] = [];
  const run = () => runKeyNewsWatch({ keyNews, root: "/unused", now: () => at, signal: new AbortController().signal,
    load: () => state, save: s => { state = structuredClone(s); },
    fetch: async (_signal, source) => {
      if (source.name === "Example Search") { searchAsks.push(at); if (searchFailing) throw new Error("synthetic outage"); return searchFeed(searchRows); }
      if (failing) throw new Error("synthetic outage"); return feed(rows);
    },
    lead: async text => { sent.push(text); return outcome; },
    urgent: async text => { urgentSent.push(text); return urgentOutcome; } });
  return { run, sent, urgentSent, searchAsks, urgentOutcome: (v: typeof outcome) => { urgentOutcome = v; }, state: () => state, at: (t: number) => { at = t; }, add: (row: Row) => { rows = [row, ...rows]; },
    addSearch: (row: SearchRow) => { searchRows = [row, ...searchRows]; }, failSearch: (v: boolean) => { searchFailing = v; },
    fail: (v: boolean) => { failing = v; }, outcome: (v: typeof outcome) => { outcome = v; } };
}

test("a title needs one cryptography word and one actor or event word", () => {
  expect(keyNewsMatch("OpenAI and Anthropic disclosures triggered an encryption warning")).toEqual({ crypto: "encryption", event: "disclosures" });
  expect(keyNewsMatch("Anthropic model cracked secp256k1 keys")).toEqual({ crypto: "secp256k1", event: "cracked" });
  expect(keyNewsMatch("Example agency issues RSA-2048 advisory")).toEqual({ crypto: "RSA", event: "advisory" });
  expect(keyNewsMatch("Example vendor adds new encryption option")).toBeUndefined();
  expect(keyNewsMatch("Anthropic releases a new model")).toBeUndefined();
});

test("attack, flaw and discovery reports on the cryptography count", () => {
  expect(keyNewsMatch("Researchers found a flaw in elliptic curve signatures")).toEqual({ crypto: "elliptic curve", event: "flaw" });
  expect(keyNewsMatch("New attack on ECDSA nonces")).toEqual({ crypto: "ECDSA", event: "attack" });
  expect(keyNewsMatch("Post-quantum vulnerability disclosed")).toEqual({ crypto: "post-quantum", event: "vulnerability" });
  expect(keyNewsMatch("Cryptography discovery shakes example lab")).toEqual({ crypto: "cryptography", event: "discovery" });
  expect(keyNewsMatch("Cryptography founder steps down")).toBeUndefined();
});

test("breach, breakfast and lower-case acronyms do not count", () => {
  expect(keyNewsMatch("Encryption breach reported at example bank")).toBeUndefined();
  expect(keyNewsMatch("Encryption talk over breakfast")).toBeUndefined();
  expect(keyNewsMatch("Encryption rules called insane by example group")).toBeUndefined();
  expect(keyNewsMatch("nsa encryption memo")).toBeUndefined();
  expect(keyNewsMatch("rsa keys broken")).toBeUndefined();
  expect(keyNewsMatch("NSA encryption memo")).toEqual({ crypto: "encryption", event: "NSA" });
});

test("the feed prefix is removed and the guid is the item's id", () => {
  const [item] = keyNewsItems(feed([{ guid: "42", title: "Example lab: post-quantum plan", at: start }]), keyNews.headlines);
  expect(item).toEqual({ id: "guid:42", title: "Example lab: post-quantum plan", link: "https://news.example/42", at: start, source: "Example Wire" });
});

test("the first run seeds everything silently", async () => {
  const h = harness(); h.add({ guid: "3", title: stories[0]!, at: start - minute });
  const r = await h.run();
  expect(r.first).toBe(true); expect(r.lines).toEqual([]); expect(h.sent).toEqual([]);
  expect(h.state().seen).toEqual(["guid:1", "guid:2", "guid:3"]); expect(h.state().lastSuccessAt).toBe(start);
});

test("a new matching headline wakes once and not again on the next run", async () => {
  const h = harness(); await h.run();
  h.add({ guid: "3", title: stories[0]!, at: start + 3 * minute }); h.at(start + 5 * minute);
  const r = await h.run();
  expect(r.lines).toHaveLength(1); expect(h.sent).toHaveLength(1);
  expect(h.sent[0]).toContain("Example Wire: Agency advisory warns");
  expect(h.sent[0]).toContain("https://news.example/3"); expect(h.sent[0]).toContain("matched RSA + advisory; seen 2 min after the feed's time");
  h.at(start + 15 * minute); expect((await h.run()).lines).toEqual([]); expect(h.sent).toHaveLength(1);
});

test("a reworded copy folds into its story and a different development is a new line", async () => {
  const h = harness(); await h.run();
  h.add({ guid: "3", title: stories[0]!, at: start + minute }); h.at(start + 5 * minute); await h.run();
  h.add({ guid: "4", title: "Example vendor RSA encryption weakness flagged in agency advisory", at: start + 6 * minute });
  h.at(start + 15 * minute);
  const folded = await h.run();
  expect(folded.lines).toEqual([]); expect(folded.folded).toHaveLength(1); expect(h.state().stories[0]!.count).toBe(2);
  h.add({ guid: "5", title: stories[1]!, at: start + 16 * minute }); h.at(start + 25 * minute);
  const fresh = await h.run();
  expect(fresh.lines).toHaveLength(1); expect(fresh.lines[0]).toContain("matched post-quantum + break"); expect(h.state().stories).toHaveLength(2);
});

test("the fourth message in an hour waits for the hour to pass", async () => {
  const h = harness(); await h.run();
  for (const [i, title] of stories.entries()) {
    h.add({ guid: `s${i}`, title, at: start + (i * 10 + 4) * minute }); h.at(start + (i * 10 + 5) * minute); await h.run();
  }
  expect(h.sent).toHaveLength(3); expect(h.state().limiter["key news"]!.queued).toHaveLength(1);
  h.at(start + 66 * minute); await h.run();
  expect(h.sent).toHaveLength(4); expect(h.sent[3]).toContain("Imaginary chipmaker");
});

test("a refused send restores the queue for the next run", async () => {
  const h = harness(); await h.run();
  h.add({ guid: "3", title: stories[2]!, at: start + 4 * minute }); h.at(start + 5 * minute); h.outcome("failed");
  expect((await h.run()).delivery).toBe("failed");
  expect(h.state().limiter["key news"]!.queued).toHaveLength(1); expect(h.state().limiter["key news"]!.sent).toEqual([]);
  h.outcome("accepted"); h.at(start + 10 * minute);
  expect((await h.run()).delivery).toBe("accepted"); expect(h.sent.at(-1)).toContain("Fictional regulator");
});

test("thirty minutes of feed failure wakes once and recovery clears it silently", async () => {
  const h = harness(); await h.run();
  h.fail(true);
  for (const m of [5, 20]) { h.at(start + m * minute); const r = await h.run(); expect(r.error).toBeDefined(); expect(r.lines).toEqual([]); }
  h.at(start + 35 * minute); const down = await h.run();
  expect(down.lines).toEqual([expect.stringContaining("Key-news watch: Example Wire feed failing since")]); expect(h.sent).toHaveLength(1);
  h.at(start + 50 * minute); expect((await h.run()).lines).toEqual([]);
  h.fail(false); h.at(start + 55 * minute); const back = await h.run();
  expect(back.lines).toEqual([]); expect(h.state().failedSince).toBeNull(); expect(h.sent).toHaveLength(1);
});

test("a message carries at most eight lines", () => {
  const nine = Array.from({ length: 11 }, (_, i) => `line ${i}`).join("\n");
  expect(capKeyNewsMessage(nine).split("\n")).toEqual([...Array.from({ length: 8 }, (_, i) => `line ${i}`), "and 3 more."]);
});

test("state is private on disk and a broken file is never reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "key-news-test-"));
  writeKeyNewsState(dir, emptyKeyNewsState());
  expect(statSync(join(dir, "key-news-watch.json")).mode & 0o777).toBe(0o600);
  writeFileSync(join(dir, "key-news-watch.json"), "{broken");
  expect(() => readKeyNewsState(dir)).toThrow("retained file was not reset");
  expect(readFileSync(join(dir, "key-news-watch.json"), "utf8")).toBe("{broken");
});

test("RSS keeps the full title even when its ending matches the source", () => {
  const xml = searchFeed([{ guid: "p", title: "Text", publisher: "Agency", at: start }]);
  expect(keyNewsItems(xml, keyNews.headlines)[0]).toMatchObject({ title: "Text - Agency", publisher: "Agency" });
  expect(keyNewsItems(xml.replace(" - Agency", " - Other"), keyNews.headlines)[0]?.title).toBe("Text - Other");
  expect(keyNewsItems(feed(background), keyNews.search)[0]?.title).toStartWith("Example Wire: ");
});

test("only Bitcoin Core is read by default and a custom search interval keeps one minute of slack", async () => {
  let state = emptyKeyNewsState(), at = start;
  const asks: string[] = [];
  const run = (feeds?: { search: typeof keyNews.search & { everyMinutes: number } }) => runKeyNewsWatch({
    keyNews: feeds, root: "/unused", now: () => at, signal: new AbortController().signal,
    load: () => state, save: s => { state = s; },
    core: { notes: async () => { throw new Error("Unexpected notes"); }, feed: async () => { asks.push("core"); return { unchanged: true }; } },
    fetch: async (_, source) => { asks.push(source.url); return searchFeed([]); },
  });
  await run();
  expect(asks).toEqual(["core"]); expect(state.search).toBeUndefined(); expect(state.lastSuccessAt).toBeNull();
  const feeds = { search: { ...keyNews.search, everyMinutes: 20 } };
  await run(feeds);
  at += 18 * minute; expect((await run(feeds)).search.asked).toBe(false);
  at += minute; expect((await run(feeds)).search.asked).toBe(true);
  expect(asks).toEqual(["core", keyNews.search.url, "core", keyNews.search.url]);
});

test("dry run names the configured feeds and requests only Bitcoin Core by default", () => {
  const run = (settings: object) => {
    const dir = mkdtempSync(join(tmpdir(), "desk-feeds-cli-")), preload = join(dir, "offline.ts");
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify(settings));
    writeFileSync(preload, `globalThis.fetch = async input => {
      console.log("Requested " + new URL(input).hostname);
      return new Response(${JSON.stringify(feed(background))});
    };`);
    const child = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "../scripts/key-news-watch.ts"), "--locked", "--dry-run"],
      { env: { TMPDIR: process.env.TMPDIR!, HOME: dir, DESK_DATA_DIR: dir, DESK_HTTP_STATE_DIR: join(dir, "http"), OML_DIR: dir }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    expect(existsSync(join(dir, "key-news-watch.json"))).toBe(false);
    return child.stdout.toString();
  };
  const bare = run({});
  expect(bare.match(/^Requested .+$/gm)).toEqual(["Requested bitcoincore.org"]);
  expect(bare).toContain("Headlines: not configured."); expect(bare).toContain("Search: not configured.");
  const both = run({ keyNews });
  expect(both).toContain("Example Wire: 2 headlines"); expect(both).toContain("Example Search: 2 headlines");
});

test("load validates optional feed settings", () => {
  const prior = process.env.DESK_DATA_DIR;
  const load = (value: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "desk-feeds-"));
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ keyNews: value }));
    process.env.DESK_DATA_DIR = dir;
    return config().keyNews;
  };
  try {
    expect(load(keyNews)).toEqual(keyNews);
    for (const bad of [null, [], { headlines: null }, { headlines: { ...keyNews.headlines, titlePrefix: 1 } },
      ...[0, -1, 1.5, "10"].map(everyMinutes => ({ search: { ...keyNews.search, everyMinutes } })),
      ...["", "x".repeat(61), "two\nlines"].map(name => ({ search: { ...keyNews.search, name } })),
      ...["invalid", "http://wire.example", "https://user@wire.example"].map(url => ({ headlines: { ...keyNews.headlines, url } }))])
      expect(() => load(bad)).toThrow("keyNews");
  } finally { process.env.DESK_DATA_DIR = prior; }
});

test("a search result keeps its title and records the publisher independently", () => {
  const [agency, lab] = keyNewsItems(searchFeed([
    { guid: "a", title: "Post-quantum cryptography explained", publisher: "Example Security Agency (NSA)", at: start },
    { guid: "b", title: "Researchers found a flaw in elliptic curve signatures", publisher: "Example Wire", at: start },
  ]), keyNews.search);
  expect(agency).toMatchObject({ id: "guid:a", title: "Post-quantum cryptography explained - Example Security Agency (NSA)", publisher: "Example Security Agency (NSA)", source: "Example Search" });
  expect(keyNewsMatch(agency!.title)).toBeDefined();
  expect(keyNewsMatch(lab!.title)).toEqual({ crypto: "elliptic curve", event: "flaw" });
});

// Older files have no search track or story pair.
const savedBeforeSearch = (): KeyNewsState => JSON.parse(JSON.stringify({ version: 1, lastCheckAt: start, lastSuccessAt: start, failedSince: null,
  failureQueued: false, seen: ["guid:1", "guid:2"], stories: [{ title: "Earlier RSA advisory", link: "", at: start - minute, count: 1 }], limiter: {} }));

test("a state saved without the search fields still parses", () => {
  const parsed = parseKeyNewsState(JSON.stringify(savedBeforeSearch()));
  expect(parsed.search).toBeUndefined(); expect(parsed.stories[0]!.pair).toBeUndefined(); expect(parsed.seen).toEqual(["guid:1", "guid:2"]);
});

test("The search feed's first fetch on a live state is silent while Example Wire still alerts", async () => {
  const h = harness(savedBeforeSearch()); h.at(start + 5 * minute);
  h.addSearch({ guid: "g2", title: "Researchers found a flaw in elliptic curve signatures", publisher: "Example Wire", at: start });
  h.add({ guid: "3", title: stories[2]!, at: start + 4 * minute });
  const r = await h.run();
  expect(r.first).toBe(false); expect(r.search).toMatchObject({ asked: true, first: true, headlines: 2, fresh: 2 });
  expect(r.lines).toHaveLength(1); expect(r.lines[0]).toContain("Example Wire: Fictional regulator");
  expect(h.state().search!.seen).toEqual(["guid:g1", "guid:g2"]); expect(h.state().seen).toEqual(["guid:1", "guid:2", "guid:3"]);
  expect(parseKeyNewsState(JSON.stringify(h.state())).search!.lastSuccessAt).toBe(start + 5 * minute);
});

test("a later search headline alerts with its source and publisher, and the search feed waits 10 minutes between asks", async () => {
  const h = harness(); await h.run();
  h.addSearch({ guid: "g2", title: "Researchers found a flaw in post-quantum signatures", publisher: "Example Wire", at: start + 3 * minute });
  h.at(start + 5 * minute); expect((await h.run()).search.asked).toBe(false);
  expect(h.searchAsks).toEqual([start]); expect(h.sent).toEqual([]);
  h.at(start + 10 * minute); const r = await h.run();
  expect(h.searchAsks).toEqual([start, start + 10 * minute]); expect(r.lines).toHaveLength(1);
  expect(h.sent[0]).toContain("Example Search: Researchers found a flaw in post-quantum signatures - Example Wire");
  expect(h.sent[0]).toContain("matched post-quantum + flaw");
});

test("runs a few hundred milliseconds late still ask the search feed every 10 minutes, and 8 minutes is too soon", async () => {
  const h = harness(); await h.run();
  h.at(start + 8 * minute); expect((await h.run()).search.asked).toBe(false);
  // The next five-minute run starts 0.4 s short of ten minutes after the last ask.
  h.at(start + 10 * minute - 400); expect((await h.run()).search.asked).toBe(true);
  h.at(start + 18 * minute - 400); expect((await h.run()).search.asked).toBe(false);
  expect(h.searchAsks).toEqual([start, start + 10 * minute - 400]);
});

test("Search rewordings fold by their matched pair while Example Wire keeps the word fold", async () => {
  const h = harness(); await h.run();
  h.addSearch({ guid: "g2", title: "Researchers found a flaw in RSA signatures", publisher: "Example Wire", at: start + 10 * minute });
  h.at(start + 30 * minute); await h.run();
  h.addSearch({ guid: "g3", title: "Encryption vulnerability worries example lab", publisher: "Other Wire", at: start + 40 * minute });
  h.add({ guid: "3", title: "Example exchange says RSA flaw leaves wallets safe", at: start + 55 * minute });
  h.at(start + 60 * minute); const r = await h.run();
  expect(r.folded).toEqual(["Encryption vulnerability worries example lab - Other Wire"]);
  expect(r.lines).toEqual([expect.stringContaining("Example Wire: Example exchange says RSA flaw")]);
  expect(h.state().stories.map(s => s.count)).toEqual([2, 1]);
  // An actor or another word of the same kind doesn't make it a new story: the pair is still elliptic curve + flaw.
  expect(keyNewsPair(keyNewsMatch("ECDSA vulnerabilities found in wallet code")!)).toBe("elliptic curve + flaw");
  expect(keyNewsPair(keyNewsMatch("Anthropic says nothing about encryption")!)).toBe("cryptography + Anthropic");
  h.addSearch({ guid: "g4", title: "Anthropic team reports RSA flaw in wallet library", publisher: "Third Wire", at: start + 70 * minute });
  h.at(start + 90 * minute); const actor = await h.run();
  expect(actor.lines).toEqual([]); expect(actor.folded).toEqual(["Anthropic team reports RSA flaw in wallet library - Third Wire"]);
  expect(h.urgentSent).toEqual([]);
});

test("a money figure, bitcoin's curve, a Bitcoin Core security release or a demonstrated attack makes a matching headline urgent", () => {
  expect(keyNewsUrgent("AI-discovered cryptography attack method could cost billions")).toBe("an attack cost");
  expect(keyNewsUrgent("Encryption flaw puts $4bn of deposits at risk")).toBe("an attack cost");
  expect(keyNewsUrgent("Anthropic model cracked secp256k1 keys")).toBe("bitcoin's curve");
  expect(keyNewsUrgent("Cryptography flaw found in bitcoin’s curve")).toBe("bitcoin's curve");
  expect(keyNewsUrgent("Bitcoin Core ships emergency patch after encryption flaw")).toBe("a Bitcoin Core security release");
  expect(keyNewsUrgent("Bitcoin Core security release fixes ECDSA vulnerability")).toBe("a Bitcoin Core security release");
  expect(keyNewsUrgent("ECDSA attack: private key recovered from wallet signatures")).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Forged signatures found in elliptic curve library")).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Post-quantum attack demonstrated on example chip")).toBe("a demonstrated attack");
  // A bare curve word with one of the others still counts.
  expect(keyNewsUrgent("ECDSA broken by example lab")).toBe("a demonstrated attack");
});

test("a headline that denies the attack is not urgent, and a denial of something else doesn't count", () => {
  expect(keyNewsUrgent("Post-Quantum Cryptography Is Not Broken, but the Need for Crypto-Agility Has Never Been Greater")).toBeUndefined();
  for (const title of ["RSA isn't broken, example lab finds", "RSA encryption hasn’t yet been broken", "ECDSA cannot be broken by example chip",
    "RSA encryption is not “broken”", "Post-quantum attack not demonstrated on example chip", "ECDSA flaw found, no private keys recovered",
    "RSA encryption remains unbroken after example attack"]) expect(keyNewsUrgent(title)).toBeUndefined();
  for (const title of ["RSA encryption not only broken but abandoned", "No warning before RSA encryption broken",
    "RSA not broken, but ECDSA attack left private key recovered"]) expect(keyNewsUrgent(title)).toBe("a demonstrated attack");
});

test("a press release is urgent only when it names a CVE or a paper", () => {
  const title = "Example vendor: RSA encryption broken, upgrade to our product";
  for (const wire of ["PR Newswire", "Business Wire", "GlobeNewswire"]) expect(keyNewsUrgent(title, wire)).toBeUndefined();
  expect(keyNewsUrgent(title, "Example Wire")).toBe("a demonstrated attack"); expect(keyNewsUrgent(title)).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Example vendor: encryption flaw could cost $4bn", "PR Newswire")).toBeUndefined();
  expect(keyNewsUrgent("Example vendor: RSA broken through CVE-2099-12345", "PR Newswire")).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Example vendor: RSA broken in new paper", "PR Newswire")).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Example vendor: RSA broken, new white paper explains", "PR Newswire")).toBeUndefined();
});

test("a headline that only reports what somebody says is urgent only with a curve, a CVE, a paper or a recovered key", () => {
  expect(keyNewsUrgent("Anthropic CEO Says Encryption Was Already Broken")).toBeUndefined();
  expect(keyNewsUrgent("Example founder claims RSA encryption is broken")).toBeUndefined();
  expect(keyNewsUrgent("RSA attack could cost billions, example bank says")).toBeUndefined();
  for (const title of ["Example lab says ECDSA is broken", "Example lab says elliptic curve signatures broken", "Example lab says RSA broken in new paper",
    "Example lab says RSA broken through CVE-2099-12345", "Example lab says RSA attack left private key recovered"])
    expect(keyNewsUrgent(title)).toBe("a demonstrated attack");
  expect(keyNewsUrgent("Example lab says secp256k1 attack is near")).toBe("bitcoin's curve");
  expect(keyNewsUrgent("Example lab says RSA flaw left no private keys recovered")).toBeUndefined();
});

test("a headline that is not urgent still goes out as an ordinary line", async () => {
  const h = harness(); await h.run();
  h.addSearch({ guid: "g2", title: "Example vendor: RSA encryption broken, upgrade to our product", publisher: "PR Newswire", at: start + 4 * minute });
  h.add({ guid: "3", title: "Example founder says post-quantum signatures already broken", at: start + 5 * minute });
  h.at(start + 10 * minute); const r = await h.run();
  expect(r.urgent).toEqual([]); expect(h.urgentSent).toEqual([]);
  expect(r.lines).toEqual([expect.stringContaining("Example founder says"), expect.stringContaining("our product - PR Newswire")]); expect(h.sent).toHaveLength(1);
});

test("a bare curve word, a cost without a figure or another project's emergency patch is an ordinary line", () => {
  expect(keyNewsUrgent("New attack on ECDSA nonces")).toBeUndefined();
  expect(keyNewsUrgent("ECC flaw found in example library")).toBeUndefined();
  expect(keyNewsUrgent("Researchers found a flaw in elliptic curve signatures")).toBeUndefined();
  expect(keyNewsUrgent("RSA attack could cost banks dearly")).toBeUndefined();
  expect(keyNewsUrgent("Example wallet ships emergency patch after encryption flaw")).toBeUndefined();
  expect(keyNewsUrgent("Bitcoin Core release notes mention encryption flaw")).toBeUndefined();
  expect(keyNewsUrgent("Encryption flaw found in example recurve bow app")).toBeUndefined();
  expect(keyNewsUrgent("Example bank says rising costs cut profit")).toBeUndefined();
  expect(keyNewsUrgent("Emergency meeting called over RSA advisory")).toBeUndefined();
  expect(keyNewsUrgent("ecc flaw found")).toBeUndefined();
});

const urgentStory = "Bitcoin Core ships emergency patch after encryption flaw";

test("an urgent hit goes out in the same run, even with the ordinary limiter full, and never as an ordinary line too", async () => {
  const h = harness(); await h.run();
  for (const [i, title] of stories.slice(0, 3).entries()) {
    h.add({ guid: `s${i}`, title, at: start + (i * 10 + 4) * minute }); h.at(start + (i * 10 + 5) * minute); await h.run();
  }
  expect(h.sent).toHaveLength(3);
  h.add({ guid: "s3", title: stories[3]!, at: start + 33 * minute }); h.add({ guid: "u1", title: urgentStory, at: start + 34 * minute });
  h.at(start + 35 * minute); const r = await h.run();
  expect(r.urgent).toEqual([expect.stringContaining(`Example Wire: ${urgentStory}`)]); expect(r.urgent[0]).toContain("urgent, names a Bitcoin Core security release");
  expect(r.urgentDelivery).toBe("accepted"); expect(h.urgentSent).toHaveLength(1); expect(h.urgentSent[0]).toContain(urgentStory);
  expect(h.sent).toHaveLength(3); expect(h.state().limiter["key news"]!.queued).toEqual([expect.stringContaining("Imaginary chipmaker")]);
  // Five minutes later another urgent story is not held by any ten-minute spacing.
  h.add({ guid: "u2", title: "RSA attack could cost banks billions", at: start + 39 * minute }); h.at(start + 40 * minute); await h.run();
  expect(h.urgentSent).toHaveLength(2); expect(h.urgentSent[1]).toContain("urgent, names an attack cost");
  expect(h.sent.join("\n")).not.toContain("emergency patch");
});

test("a refused urgent send is tried again next run, and an uncertain one counts as sent", async () => {
  const h = harness(); await h.run();
  h.add({ guid: "u1", title: urgentStory, at: start + 4 * minute }); h.at(start + 5 * minute); h.urgentOutcome("failed");
  expect((await h.run()).urgentDelivery).toBe("failed");
  expect(h.state().limiter["key news urgent"]!.queued).toHaveLength(1); expect(h.state().limiter["key news urgent"]!.sent).toEqual([]);
  h.urgentOutcome("uncertain"); h.at(start + 10 * minute);
  expect((await h.run()).urgentDelivery).toBe("uncertain"); expect(h.urgentSent).toHaveLength(2); expect(h.urgentSent[1]).toContain(urgentStory);
  expect(h.state().limiter["key news urgent"]!.queued).toEqual([]);
  h.at(start + 15 * minute); expect((await h.run()).urgentDelivery).toBeUndefined(); expect(h.urgentSent).toHaveLength(2);
  expect(h.sent).toEqual([]);
});

test("an urgent rewording of a story sent as an ordinary line goes out once, and the next one folds", async () => {
  const h = harness(); await h.run();
  h.add({ guid: "3", title: stories[0]!, at: start + 4 * minute }); h.at(start + 5 * minute); await h.run();
  expect(h.sent).toHaveLength(1); expect(h.urgentSent).toEqual([]);
  h.add({ guid: "4", title: "Example vendor RSA encryption weakness flagged in agency advisory, could cost billions", at: start + 9 * minute });
  h.at(start + 10 * minute); const first = await h.run();
  expect(first.folded).toEqual([]); expect(first.lines).toEqual([]);
  expect(h.urgentSent).toEqual([expect.stringContaining("a rewording of a story already sent")]);
  h.add({ guid: "5", title: "Agency advisory: RSA encryption weakness at example vendor may cost millions", at: start + 14 * minute });
  h.at(start + 15 * minute); const second = await h.run();
  expect(second.folded).toHaveLength(1); expect(h.urgentSent).toHaveLength(1); expect(h.sent).toHaveLength(1);
  expect(h.state().stories[0]).toMatchObject({ count: 3, manager: true });
});

test("a story saved before the urgent mark can still go out once as urgent", async () => {
  const h = harness(savedBeforeSearch()); h.at(start + 5 * minute);
  expect(parseKeyNewsState(JSON.stringify(savedBeforeSearch())).stories[0]!.manager).toBeUndefined();
  h.add({ guid: "3", title: "Earlier RSA advisory could now cost billions", at: start + 4 * minute });
  await h.run();
  expect(h.urgentSent).toEqual([expect.stringContaining("Earlier RSA advisory could now cost billions")]);
  expect(h.state().stories[0]).toMatchObject({ count: 2, manager: true });
});

test("a dry run shows the urgent message it would send and sends nothing", async () => {
  let state = emptyKeyNewsState(); const urgentSent: string[] = [];
  const rows: Row[] = [...background];
  const run = (at: number, dryRun: boolean) => runKeyNewsWatch({ keyNews, root: "/unused", now: () => at, signal: new AbortController().signal, dryRun,
    load: () => state, save: s => { state = structuredClone(s); }, fetch: async (_signal, source) => source.name === "Example Search" ? searchFeed([]) : feed(rows),
    urgent: async text => { urgentSent.push(text); return "accepted"; } });
  await run(start, false);
  rows.unshift({ guid: "u1", title: urgentStory, at: start + 4 * minute });
  const r = await run(start + 5 * minute, true);
  expect(r.wouldSendUrgent).toEqual([expect.stringContaining(urgentStory)]); expect(urgentSent).toEqual([]);
  expect(state.seen).not.toContain("guid:u1");
});

test("a search outage leaves Example Wire working and names itself after 30 minutes", async () => {
  const h = harness(); await h.run();
  h.failSearch(true);
  h.at(start + 30 * minute); const first = await h.run();
  expect(first.search.error).toBe("Example Search feed failed."); expect(first.error).toBeUndefined(); expect(first.lines).toEqual([]);
  h.add({ guid: "3", title: stories[0]!, at: start + 40 * minute }); h.at(start + 45 * minute);
  expect((await h.run()).lines).toEqual([expect.stringContaining("Example Wire: Agency advisory warns")]);
  h.at(start + 60 * minute); const down = await h.run();
  expect(down.lines).toEqual([expect.stringContaining("Key-news watch: Example Search feed failing since")]);
  expect(h.state().failedSince).toBeNull(); expect(h.state().lastSuccessAt).toBe(start + 60 * minute);
  h.at(start + 90 * minute); expect((await h.run()).lines).toEqual([]);
  h.failSearch(false); h.at(start + 120 * minute); const back = await h.run();
  expect(back.lines).toEqual([]); expect(h.state().search!.failedSince).toBeNull();
});

// Shaped like Bitcoin Core's own feed: a release, an advisory or a post per item, with its text in the description.
type CRow = { slug: string; title: string; at: number; summary?: string };
const coreLink = (slug: string) => `https://core.example/en/${slug}/`;
const coreFeed = (rows: CRow[]) => `<rss version="2.0"><channel><title>Example Core feed</title>${rows.map(r =>
  `<item><title>${esc(r.title)}</title><link>${coreLink(r.slug)}</link><pubDate>${new Date(r.at).toUTCString()}</pubDate><guid>${coreLink(r.slug)}</guid><description>${esc(r.summary ?? "")}</description></item>`).join("")}</channel></rss>`;
const notesUrl = (version: string) => `https://bitcoincore.org/en/releases/${version}/`;
const release = (version: string, at: number): CRow => ({ slug: `releases/${version}`, title: `Bitcoin Core ${version} released`, at,
  summary: `Bitcoin Core ${version} is now available. See the release notes.` });

function coreHarness() {
  let state = emptyKeyNewsState(), at = start, etag = "\"e1\"", feedFailing = false, notesFailing = false;
  let rows: CRow[] = [{ slug: "2026/01/05/example-meeting", title: "Example meeting notes", at: start - 300 * 24 * 60 * minute }];
  const asks: { etag?: string; modified?: string }[] = [], noteAsks: string[] = [], notes = new Map<string, string>();
  const sent: string[] = [], urgentSent: string[] = [];
  const core: KeyNewsCoreReader = {
    feed: async (_signal, prior) => {
      asks.push(prior); if (feedFailing) throw new Error("synthetic outage");
      return prior.etag === etag ? { unchanged: true } : { text: coreFeed(rows), etag, modified: "Thu, 03 Dec 2026 09:00:00 GMT" };
    },
    notes: async (_signal, url) => {
      noteAsks.push(url); if (notesFailing) throw new Error("synthetic outage");
      return notes.get(url) ?? "<article><h2>Notable changes</h2><ul><li>gui: example tidy-up</li><li>build: example bug fixes</li></ul></article>";
    },
  };
  const run = () => runKeyNewsWatch({ keyNews, root: "/unused", now: () => at, signal: new AbortController().signal,
    load: () => state, save: s => { state = structuredClone(s); },
    fetch: async (_signal, source) => source.name === "Example Search" ? searchFeed([]) : feed(background),
    lead: async text => { sent.push(text); return "accepted"; }, urgent: async text => { urgentSent.push(text); return "accepted"; }, core });
  return { run, asks, noteAsks, notes, sent, urgentSent, state: () => state, at: (t: number) => { at = t; },
    add: (tag: string, ...added: CRow[]) => { rows = [...added, ...rows]; etag = tag; },
    failFeed: (v: boolean) => { feedFailing = v; }, failNotes: (v: boolean) => { notesFailing = v; } };
}

test("Bitcoin Core items are releases, advisories or posts", () => {
  expect(keyNewsCoreKind({ title: "Bitcoin Core 99.1 released", link: coreLink("releases/99.1") })).toEqual({ kind: "release", version: "99.1" });
  expect(keyNewsCoreKind({ title: "CVE-2099-12345: example denial of service", link: coreLink("2099/01/01/example") })).toEqual({ kind: "advisory" });
  expect(keyNewsCoreKind({ title: "Example issue", link: coreLink("2099/01/01/disclose-example-issue") })).toEqual({ kind: "advisory" });
  expect(keyNewsCoreKind({ title: "Example notice", link: coreLink("2099/01/01/example-notice"),
    summary: "We have become aware of an example bug in versions 1 to 2." })).toEqual({ kind: "advisory" });
  expect(keyNewsCoreKind({ title: "Example issue", link: coreLink("2099/01/01/example-issue"),
    summary: "This issue is considered medium severity." })).toEqual({ kind: "advisory" });
  expect(keyNewsCoreKind({ title: "Example statement on a proposal", link: coreLink("2099/01/01/example-statement"),
    summary: "The project takes no position on example proposals." })).toEqual({ kind: "post" });
  // An essay's table of contents may list bugs as a risk; that is no advisory.
  expect(keyNewsCoreKind({ title: "Example essay on costs", link: coreLink("2099/01/01/example-essay"),
    summary: "Contents: Risk of introducing bugs. Costs of example upgrades." })).toEqual({ kind: "post" });
});

test("a security, consensus or signature fix or a CVE counts, and the notes' standing lines and plain bug fixes do not", () => {
  expect(keyNewsCoreFix("For security and update notifications, subscribe to the example list.\nSee the security policy for details.\n"
    + "Medium and high severity vulnerabilities fixed in 98.0 will be disclosed later.")).toBeUndefined();
  expect(keyNewsCoreFix("gui: example tidy-up\nvalidation: fix example consensus check")).toBe("validation: fix example consensus check");
  expect(keyNewsCoreFix("wallet: fix example signature grinding")).toBe("wallet: fix example signature grinding");
  expect(keyNewsCoreFix("net: example change (CVE-2099-12345)")).toBe("net: example change (CVE-2099-12345)");
  expect(keyNewsCoreFix("This release includes new features, bug fixes and other improvements. Consensus rules are unchanged.")).toBeUndefined();
  expect(keyNewsCoreFix(`validation: fix example consensus check ${"x".repeat(300)}`)).toHaveLength(160);
});

test("a notes page reads as its article, one block per line, without scripts", () => {
  const html = `<html><head><style>p { color: red }</style></head><body><nav><p>Example menu</p></nav><article><h2>Notable changes</h2>`
    + `<ul><li><code>validation</code>: fix example consensus check &amp; tidy</li><li>gui: example</li></ul>`
    + `<script>var x = "fix consensus";</script></article></body></html>`;
  expect(keyNewsCoreNotesText(html).split("\n").map(l => l.trim()).filter(Boolean))
    .toEqual(["Notable changes", "validation: fix example consensus check & tidy", "gui: example"]);
});

test("a test fetch without a Bitcoin Core reader never reads the site, and a state saved before it parses", async () => {
  const h = harness(), r = await h.run();
  expect(r.core.asked).toBe(false); expect(h.state().core).toBeUndefined();
  expect(parseKeyNewsState(JSON.stringify(h.state())).core).toBeUndefined();
  const withCore = { ...h.state(), core: { lastCheckAt: start, lastSuccessAt: start, failedSince: null, failureQueued: false, seen: ["guid:x"],
    etag: "\"e1\"", modified: "Thu, 03 Dec 2026 09:00:00 GMT", notesFailedSince: start } };
  expect(parseKeyNewsState(JSON.stringify(withCore)).core).toEqual(withCore.core);
});

test("Bitcoin Core's first read is silent and keeps the validators, which the next ask after 10 minutes sends", async () => {
  const h = coreHarness(), first = await h.run();
  expect(first.core).toMatchObject({ asked: true, first: true, headlines: 1 }); expect(first.lines).toEqual([]); expect(first.urgent).toEqual([]);
  expect(h.state().core).toMatchObject({ etag: "\"e1\"", modified: "Thu, 03 Dec 2026 09:00:00 GMT", seen: [`guid:${coreLink("2026/01/05/example-meeting")}`] });
  expect(h.asks).toEqual([{}]);
  h.at(start + 5 * minute); expect((await h.run()).core.asked).toBe(false);
  h.at(start + 10 * minute); const again = await h.run();
  expect(h.asks[1]).toEqual({ etag: "\"e1\"", modified: "Thu, 03 Dec 2026 09:00:00 GMT" }); expect(again.core).toMatchObject({ asked: true, unchanged: true });
  expect(h.sent).toEqual([]); expect(h.urgentSent).toEqual([]);
});

test("a new advisory is urgent, while a plain release and a post are ordinary lines", async () => {
  const h = coreHarness(); await h.run();
  h.add("\"e2\"", { slug: "2026/12/03/disclose-example-issue", title: "Disclosure of an example denial of service", at: start + minute,
    summary: "An example denial of service. This issue is considered high severity." }, release("99.1", start + 2 * minute),
  { slug: "2026/12/03/example-developer-meeting", title: "Example developer meeting summary", at: start + 3 * minute, summary: "Topics discussed." });
  h.at(start + 10 * minute); const r = await h.run();
  expect(r.urgent).toEqual([expect.stringContaining("Bitcoin Core: Disclosure of an example denial of service")]);
  expect(r.urgent[0]).toContain("(security advisory on bitcoincore.org, dated 3 Dec, rated high severity; urgent).");
  expect(r.lines).toEqual([expect.stringContaining("Bitcoin Core 99.1 released"), expect.stringContaining("Example developer meeting summary")]);
  expect(r.lines[0]).toContain("its notes name no security, consensus or signature fix"); expect(r.lines[1]).toContain("(post on bitcoincore.org, dated 3 Dec).");
  expect(h.urgentSent).toEqual([expect.stringContaining("Disclosure of an example denial of service")]);
  expect(h.noteAsks).toEqual([notesUrl("99.1")]);
  expect(h.state().core).toMatchObject({ etag: "\"e2\"" }); expect(r.core).toMatchObject({ fresh: 3, pending: 0 });
});

test("a release whose notes name a consensus fix is urgent", async () => {
  const h = coreHarness(); await h.run();
  h.notes.set(notesUrl("99.2"), "<article><ul><li>gui: example tidy-up</li><li>validation: fix example consensus check</li></ul></article>");
  h.add("\"e2\"", release("99.2", start + minute));
  h.at(start + 10 * minute); const r = await h.run();
  expect(r.urgent).toEqual([expect.stringContaining('urgent, its notes name a fix: "validation: fix example consensus check"')]);
  expect(r.lines).toEqual([]); expect(h.urgentSent).toHaveLength(1);
});

test("a release whose notes can't be read waits unseen with the old validators, then goes to triage unjudged after 30 minutes", async () => {
  const h = coreHarness(); await h.run();
  h.add("\"e2\"", release("99.3", start + minute)); h.failNotes(true);
  const id = `guid:${coreLink("releases/99.3")}`;
  h.at(start + 10 * minute); const waiting = await h.run();
  expect(waiting.core).toMatchObject({ fresh: 0, pending: 1 }); expect(waiting.lines).toEqual([]); expect(waiting.urgent).toEqual([]);
  expect(h.state().core!.seen).not.toContain(id); expect(h.state().core).toMatchObject({ etag: "\"e1\"", notesFailedSince: start + 10 * minute });
  h.at(start + 20 * minute); const still = await h.run();
  expect(h.asks.at(-1)).toMatchObject({ etag: "\"e1\"" }); expect(still.core.unchanged).toBeUndefined(); expect(still.core.pending).toBe(1);
  h.at(start + 40 * minute); const late = await h.run();
  expect(late.lines).toEqual([expect.stringContaining("its notes could not be read for 30 minutes, so it was not judged")]);
  expect(h.state().core!.seen).toContain(id); expect(h.state().core!.notesFailedSince).toBeUndefined(); expect(h.state().core!.etag).toBe("\"e2\"");
  expect(h.noteAsks).toHaveLength(3);
});

test("a run reads at most three notes pages and the next run reads the rest", async () => {
  const h = coreHarness(); await h.run();
  h.add("\"e2\"", ...["99.4", "99.5", "99.6", "99.7"].map((v, i) => release(v, start + (i + 1) * minute)));
  h.at(start + 10 * minute); const r = await h.run();
  expect(h.noteAsks).toEqual(["99.4", "99.5", "99.6"].map(notesUrl)); expect(r.lines).toHaveLength(3); expect(r.core.pending).toBe(1);
  expect(h.state().core!.etag).toBe("\"e1\"");
  h.at(start + 20 * minute); const rest = await h.run();
  expect(h.noteAsks.at(-1)).toBe(notesUrl("99.7")); expect(rest.lines).toEqual([expect.stringContaining("Bitcoin Core 99.7 released")]);
  expect(h.state().core!.etag).toBe("\"e2\"");
});

test("a Bitcoin Core outage leaves the other sources working and names itself after 30 minutes", async () => {
  const h = coreHarness(); await h.run();
  h.failFeed(true);
  h.at(start + 10 * minute); const first = await h.run();
  expect(first.core.error).toBe("Bitcoin Core feed failed."); expect(first.error).toBeUndefined(); expect(first.lines).toEqual([]);
  h.at(start + 40 * minute); const down = await h.run();
  expect(down.lines).toEqual([expect.stringContaining("Key-news watch: Bitcoin Core feed failing since")]);
  h.failFeed(false); h.at(start + 50 * minute); const back = await h.run();
  expect(back.lines).toEqual([]); expect(h.state().core!.failedSince).toBeNull();
});

import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_RECOVERY_ACTIVE_SOURCES, KEY_RECOVERY_SEEN_LIMIT, KEY_RECOVERY_SOURCES, KEY_RECOVERY_SUBJECT, bitcoinDevThread,
  collectKeyRecoverySource, emptyKeyRecoveryState, keyRecoveryArming, keyRecoveryFeedItems,
  keyRecoveryGdeltItems, keyRecoveryGdeltUrl, keyRecoveryKey, keyRecoveryMatch, keyRecoveryTerm, keyRecoveryXItems,
  parseKeyRecoveryState, readKeyRecoveryState, runKeyRecoveryWatch, updateKeyRecoverySeen, writeKeyRecoveryState,
  type KeyRecoveryItem, type KeyRecoveryOptions, type KeyRecoveryState, type KeySourceId } from "../src/key-recovery-watch";
import { XFeedStore } from "../src/data/x-feed-store";
import { withPoliteHttp } from "../src/data/polite-http";
import { publicText } from "../src/black-swan/sources";
import { stressClock } from "../src/stress-watch";
import { keyRecoveryFlags } from "../scripts/key-recovery-watch";

const minute = 60_000, day = 86_400_000, start = Date.parse("2026-12-03T11:41:00Z");
const signal = () => new AbortController().signal;
const temp = () => mkdtempSync(join(tmpdir(), "key-recovery-test-"));
const source = (id: KeySourceId) => KEY_RECOVERY_SOURCES.find(s => s.id === id)!;
const item = (id: KeySourceId = "eprint", link = "https://research.example/paper/1", at = start - minute, title = "Fictional ECDSA break experiment", text = ""): KeyRecoveryItem =>
  ({ source: id, title, text, link, at });
function harness(initial = emptyKeyRecoveryState()) {
  let state = structuredClone(initial), at = start, requests = 0, deliveries: string[] = [], saves = 0;
  let armed: { startedAt: number; until: number } | null = { startedAt: start, until: start + 3 * day };
  let outcome: "accepted" | "failed" | "uncertain" = "accepted";
  let collect: NonNullable<KeyRecoveryOptions["collect"]> = async () => [];
  // The harness keeps the disabled GDELT source in, so its parsing and attribution stay tested.
  const run = (extra: Partial<KeyRecoveryOptions> = {}) => runKeyRecoveryWatch({ root: "/unused", now: () => at, signal: signal(), sources: KEY_RECOVERY_SOURCES,
    load: () => state, save: s => { state = structuredClone(s); saves++; }, arming: () => armed,
    collect: async (...args) => { requests++; return collect(...args); },
    lead: async text => { deliveries.push(text); return outcome; }, ...extra });
  return { run, state: () => state, at: (t: number) => { at = t; }, collect: (c: typeof collect) => { collect = c; },
    arm: (a: typeof armed) => { armed = a; }, outcome: (o: typeof outcome) => { outcome = o; },
    requests: () => requests, deliveries: () => deliveries, saves: () => saves };
}

test("unarmed and ten-minute guards make no requests or writes; dry run bypasses both", async () => {
  const h = harness(); h.arm(null);
  expect((await h.run()).skipped).toBe("unarmed"); expect(h.requests()).toBe(0); expect(h.saves()).toBe(0);
  h.arm({ startedAt: start, until: start + day });
  await h.run(); expect(h.requests()).toBe(KEY_RECOVERY_SOURCES.length);
  h.at(start + 10 * minute - 1); expect((await h.run()).skipped).toBe("spacing"); expect(h.requests()).toBe(KEY_RECOVERY_SOURCES.length);
  h.at(start + 10 * minute); await h.run(); expect(h.requests()).toBe(2 * KEY_RECOVERY_SOURCES.length);
  h.arm(null); h.collect(async s => s.id === "eprint" ? [item()] : []);
  const before = structuredClone(h.state()), saves = h.saves();
  const dry = await h.run({ dryRun: true });
  expect(dry.hits).toBe(1); expect(dry.wouldSend[0]).toContain("Fictional ECDSA break experiment");
  expect(h.state()).toEqual(before); expect(h.saves()).toBe(saves); expect(h.deliveries()).toEqual([]);
});

test("live runs leave out GDELT until a live poll succeeds", async () => {
  const h = harness(), started: string[] = [];
  h.collect(async s => { started.push(s.id); return []; });
  await h.run({ sources: undefined });
  expect(started).toEqual(KEY_RECOVERY_ACTIVE_SOURCES.map(s => s.id)); expect(started).not.toContain("gdelt"); expect(started).toHaveLength(10);
});

test("only a readable, currently armed BTC episode enables requests", () => {
  const root = temp(), file = join(root, "stress-watch.json");
  expect(keyRecoveryArming(root, start)).toBeNull();
  for (const raw of ["bad JSON", "{}", JSON.stringify({ version: 1, episode: null }),
    JSON.stringify({ version: 1, episode: { startedAt: start - day, until: start } }),
    JSON.stringify({ version: 1, episode: { startedAt: start + 1, until: start + day } })]) {
    writeFileSync(file, raw); expect(keyRecoveryArming(root, start)).toBeNull(); expect(readFileSync(file, "utf8")).toBe(raw);
  }
  const raw = JSON.stringify({ version: 1, episode: { startedAt: start, until: start + day } });
  writeFileSync(file, raw); expect(keyRecoveryArming(root, start)).toEqual({ startedAt: start, until: start + day });
  expect(readFileSync(file, "utf8")).toBe(raw);
  const episode = { startedAt: start, until: start + day, closed: false };
  const current = JSON.stringify({ version: 2, subjects: { BTC: { episode }, EXCOIN: { episode } } });
  writeFileSync(file, current); expect(keyRecoveryArming(root, start)).toEqual({ startedAt: start, until: start + day });
  expect(readFileSync(file, "utf8")).toBe(current);
  writeFileSync(file, JSON.stringify({ version: 2, subjects: { BTC: { episode: { ...episode, closed: true } } } }));
  expect(keyRecoveryArming(root, start)).toBeNull();
  writeFileSync(file, JSON.stringify({ version: 2, subjects: { EXCOIN: { episode } } }));
  expect(keyRecoveryArming(root, start)).toBeNull();
});

test("all eight sources start together and a synchronous failure does not stop the rest", async () => {
  const h = harness(), started: string[] = [];
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  h.collect((s) => {
    started.push(s.id);
    if (s.id === "eprint") throw Error("Synthetic refusal");
    return barrier.then(() => s.id === "filippo" ? [item("filippo")] : []);
  });
  const pending = h.run(); await Promise.resolve();
  expect(started).toEqual(KEY_RECOVERY_SOURCES.map(s => s.id));
  release(); const result = await pending;
  expect(result.hits).toBe(1); expect(result.errors).toEqual(["IACR ePrint: source failed."]);
});

test("strong terms and bitcoin-qualified quantum or Shor respect each source's text scope", () => {
  for (const [title, term] of [["A secp256k1 experiment", "secp256k1"], ["ECDSA experiment", "ECDSA"],
    ["Key recovery methods", "key recovery"], ["BIP-360 proposal", "BIP-360"], ["BIP 360 proposal", "BIP-360"], ["P2QRH study", "P2QRH"]]) {
    expect(keyRecoveryTerm(source("eprint"), title!, "")).toBe(term!);
  }
  expect(keyRecoveryTerm(source("eprint"), "Quantum circuits", "bitcoin ECDSA")).toBeUndefined();
  expect(keyRecoveryTerm(source("quant-ph"), "Shor methods", "BTC")).toBeUndefined();
  expect(keyRecoveryTerm(source("cs-cr"), "Routine methods", "key recovery")).toBeUndefined();
  expect(keyRecoveryTerm(source("gdelt"), "Quantum optics", "bitcoin")).toBeUndefined();
  expect(keyRecoveryTerm(source("eprint"), "Quantum bitcoin study", "")).toBe("quantum with bitcoin");
  expect(keyRecoveryTerm(source("eprint"), "Shor and satoshi", "")).toBe("Shor with bitcoin");
  expect(keyRecoveryTerm(source("delving"), "Fictional topic", "quantum methods")).toBe("quantum");
  expect(keyRecoveryTerm(source("bitcoin-dev"), "Fictional thread", "Shor methods")).toBe("Shor");
  for (const id of ["filippo", "x"] as const) {
    expect(keyRecoveryTerm(source(id), "Fictional topic", "quantum BTC")).toBe("quantum with bitcoin");
    expect(keyRecoveryTerm(source(id), "Fictional topic", "quantum alone")).toBeUndefined();
    expect(keyRecoveryTerm(source(id), "Fictional topic", "key recovery")).toBe("key recovery");
  }
  expect(keyRecoveryTerm(source("eprint"), "nonsecp256k1ish Shorland", "")).toBeUndefined();
});

test("GDELT has one OR group, newest sort and a thirty-minute window; article titles alone matter", () => {
  const url = new URL(keyRecoveryGdeltUrl());
  expect(url.searchParams.get("query")).toBe('bitcoin ("quantum" OR "shor" OR "secp256k1" OR "ecdsa" OR "key recovery" OR "BIP-360")');
  expect(url.searchParams.get("timespan")).toBe("30min"); expect(url.searchParams.get("sort")).toBe("datedesc");
  expect(url.searchParams.get("mode")).toBe("artlist"); expect(url.searchParams.get("format")).toBe("json");
  const rows = keyRecoveryGdeltItems(JSON.stringify({ articles: [
    { title: "Fictional ECDSA break news", url: "https://news.example/1", seendate: "20261203T114000Z" },
    { title: "Duplicate", url: "https://news.example/1", seendate: "20261203T114000Z" },
    { title: "Quantum optics", url: "https://news.example/2", seendate: "20261203T114000Z", summary: "bitcoin" },
    { title: "Future ECDSA", url: "https://news.example/future", seendate: "20261204T114000Z" },
    { title: "Bad link", url: "https://name:password@news.example/3", seendate: "20261203T114000Z" },
  ] }), start);
  expect(rows).toHaveLength(2); expect(rows[0]?.at).toBe(start - minute);
  const state = emptyKeyRecoveryState();
  expect(updateKeyRecoverySeen(state, source("gdelt"), rows, start, true, 0)).toHaveLength(1);
  expect(() => keyRecoveryGdeltItems("{}", start)).toThrow("Invalid GDELT");
});

test("only the four concrete recovery patterns wake, within each source's text scope", () => {
  for (const title of ["Bitcoin key recovery experiment", "Key-recovery for secp256k1", "ECDSA key recovery", "Elliptic curve key-recovery",
    "BTC and Shor's algorithm", "Satoshi and Shor’s algorithm", "ECDSA broken", "Breaking secp256k1", "secp256k1 crack",
    "ECDSA cracked", "Solved ECDSA", "ECDSA breaks", "Private keys recovered", "Extracted private key",
    "Private key recovery", "Recovering private keys", "Private keys derived", "Cracked private keys", "Recover private keys"]) {
    expect(keyRecoveryMatch(source("eprint"), title, "")?.wake).toBe(true);
    const state = emptyKeyRecoveryState();
    expect(updateKeyRecoverySeen(state, source("eprint"), [item("eprint", undefined, undefined, title)], start, true, 0)).toHaveLength(1);
    expect(state.quiet).toEqual([]);
  }
  expect(keyRecoveryMatch(source("delving"), "Fictional migration", "key-recovery")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("bitcoin-dev"), "Fictional migration", "Shor")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("filippo"), "Fictional post", "Private keys extracted")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("x"), "", "secp256k1 is broken")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("eprint"), "Threshold ECDSA", "broken private keys recovered")?.wake).toBe(false);
  expect(keyRecoveryMatch(source("eprint"), `ECDSA${" ".repeat(60)}broken`, "")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("eprint"), `ECDSA${" ".repeat(61)}broken`, "")?.wake).toBe(false);
  expect(keyRecoveryMatch(source("eprint"), `recovered${" ".repeat(60)}private keys`, "")?.wake).toBe(true);
  expect(keyRecoveryMatch(source("eprint"), `recovered${" ".repeat(61)}private keys`, "")).toBeUndefined();
});

test("quantum-only migration replies and routine papers stay quiet without consuming a wake", async () => {
  const h = harness();
  h.collect(async s => s.id === "bitcoin-dev" ? [item("bitcoin-dev", "https://mail.example/quiet", start - minute,
    "Re: [bitcoindev] Fictional migration discussion", "The quantum transition will need more discussion.")]
    : s.id === "eprint" ? [item("eprint", "https://paper.example/lattice", start - minute, "Key-Recovery Attack on Fictional Lattice"),
      item("eprint", "https://paper.example/threshold", start - minute, "Threshold ECDSA with Fictional Shares")]
    : s.id === "delving" ? [item("delving", "https://forum.example/t/quiet/90/1", start - minute, "BIP-360 and P2QRH")]
    : []);
  const result = await h.run();
  expect(result.hits).toBe(0); expect(result.lines).toEqual([]); expect(h.deliveries()).toEqual([]);
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.sent ?? []).toEqual([]);
  expect(h.state().quiet).toHaveLength(4);
  expect(h.state().quiet.find(e => e.source === "bitcoin-dev")).toMatchObject({ time: start, term: "quantum", link: "https://mail.example/quiet" });
  h.at(start + 10 * minute); await h.run(); expect(h.state().quiet.every(e => e.time === start)).toBe(true);
});

test("quiet topics refresh to the newest post and waking posts retain the daily rule through quiet replies", () => {
  for (const id of ["delving", "bitcoin-dev"] as const) {
    const state = emptyKeyRecoveryState(), s = source(id);
    const post = (n: number, at: number, text: string) => item(id, id === "delving" ? `https://forum.example/t/topic/91/${n}` : `https://mail.example/reply-${n}`,
      at, n % 2 ? "[bitcoindev] Fictional migration" : "Re: [bitcoindev] Fictional migration", text);
    expect(updateKeyRecoverySeen(state, s, [post(1, start - minute, "quantum")], start, true, 0)).toEqual([]);
    updateKeyRecoverySeen(state, s, [post(2, start + minute, "BIP-360")], start + 10 * minute, false, 0);
    expect(state.quiet).toHaveLength(1); expect(state.quiet[0]?.link).toBe(post(2, 0, "").link);
    expect(updateKeyRecoverySeen(state, s, [post(3, start + 11 * minute, "Shor")], start + 20 * minute, false, 0)).toHaveLength(1);
    expect(state.quiet).toEqual([]);
    expect(updateKeyRecoverySeen(state, s, [post(4, start + 21 * minute, "private keys recovered")], start + 30 * minute, false, 0)).toEqual([]);
    updateKeyRecoverySeen(state, s, [post(5, start + 31 * minute, "quantum")], start + 40 * minute, false, 0);
    expect(state.quiet).toHaveLength(1);
    const parsed = parseKeyRecoveryState(JSON.stringify(state));
    const lines = updateKeyRecoverySeen(parsed, s, [], start + day + 20 * minute, false, 0);
    expect(lines).toHaveLength(1); expect(lines[0]).toContain(post(4, 0, "").link);
    expect(parsed.quiet).toEqual([]);
    expect(updateKeyRecoverySeen(parsed, s, [post(5, start + 31 * minute, "quantum")], start + 2 * day, false, 0)).toEqual([]);
  }
});

test("quiet list keeps fifty newest items for one day without reviving old posts", () => {
  const state = emptyKeyRecoveryState(), s = source("eprint");
  const rows = Array.from({ length: 52 }, (_, n) => item("eprint", `https://paper.example/quiet-${n}`, start - minute + n, "Threshold ECDSA"));
  rows.push(item("eprint", "https://paper.example/old", start - day - 1, "Key recovery for Fictional Lattice"));
  expect(updateKeyRecoverySeen(state, s, rows, start, true, 0)).toEqual([]);
  expect(state.quiet).toHaveLength(50); expect(state.quiet[0]?.link).toBe("https://paper.example/quiet-2");
  updateKeyRecoverySeen(state, s, rows, start + day + 1, false, 0);
  expect(state.quiet).toEqual([]); expect(state.seen).toHaveLength(53);
});

test("states predating quiet matches retain existing report records", () => {
  const state = emptyKeyRecoveryState();
  updateKeyRecoverySeen(state, source("eprint"), [item()], start, true, 0);
  const { quiet: _quiet, ...legacy } = state;
  const parsed = parseKeyRecoveryState(JSON.stringify(legacy));
  expect(parsed.quiet).toEqual([]); expect(parsed.seen).toEqual(state.seen);
  expect(updateKeyRecoverySeen(parsed, source("eprint"), [item()], start + day, false, 0)).toEqual([]);
});

const rss = `<rss version="2.0"><channel><item><title>Fictional topic</title><link>https://forum.example/t/fictional/42/2</link><pubDate>Thu, 03 Dec 2026 11:40:00 GMT</pubDate><description><![CDATA[<p>quantum methods</p>]]></description></item></channel></rss>`;
const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>[bitcoindev] ECDSA experiment</title><link rel="alternate" href="https://mail.example/message-1/"/><updated>2026-12-03T11:40:00Z</updated><content type="html">Fictional details</content></entry></feed>`;
test("existing RSS/Atom parser and publicText path are reused with fake fetches", async () => {
  const root = temp(), calls: string[] = [];
  await withPoliteHttp({ stateDir: root }, async () => {
    const fetcher: typeof fetch = Object.assign(async (input: string | URL | Request) => {
      const url = String(input); calls.push(url);
      return new Response(url.includes("gnusha") ? atom : rss);
    }, { preconnect: () => {} });
    const text: typeof publicText = (url, s) => publicText(url, s, fetcher);
    const delving = await collectKeyRecoverySource(source("delving"), root, 0, start, signal(), { text });
    const mail = await collectKeyRecoverySource(source("bitcoin-dev"), root, 0, start, signal(), { text });
    expect(delving[0]).toMatchObject({ title: "Fictional topic", text: "quantum methods", at: start - minute });
    expect(mail[0]?.title).toBe("[bitcoindev] ECDSA experiment"); expect(calls).toHaveLength(2);
  });
  expect(() => keyRecoveryFeedItems(source("eprint"), "<html>not a feed</html>")).toThrow();
});

test("papers, news, posts and stored X posts are each reported once by link", async () => {
  const h = harness();
  h.collect(async s => ["eprint", "gdelt", "filippo", "x"].includes(s.id) ? [item(s.id, `https://public.example/${s.id}`)] : []);
  const first = await h.run(); expect(first.hits).toBe(4); expect(h.deliveries()).toHaveLength(1);
  expect(first.lines[0]).toContain("3 Dec, 12:41 CET"); expect(first.wouldSend[0]).toContain("https://www.gdeltproject.org/");
  h.at(start + 10 * minute); expect((await h.run()).hits).toBe(0);
  h.at(start + 2 * day); expect((await h.run()).hits).toBe(0); expect(h.deliveries()).toHaveLength(1);
});

test("first check per armed episode seeds older matches and reports only the last 24 hours", async () => {
  const h = harness();
  h.collect(async s => s.id === "eprint" ? [item("eprint", "https://paper.example/old", start - day - 1), item("eprint", "https://paper.example/recent", start - day)] : []);
  expect((await h.run()).hits).toBe(1); expect(h.state().seen).toHaveLength(2);
  h.at(start + 10 * minute); expect((await h.run()).hits).toBe(0);
  h.at(start + 2 * day); h.arm({ startedAt: start + 2 * day, until: start + 5 * day });
  h.collect(async s => s.id === "eprint" ? [item("eprint", "https://paper.example/gap-old", start + day - 1), item("eprint", "https://paper.example/gap-new", start + day)] : []);
  const next = await h.run(); expect(next.hits).toBe(1); expect(next.lines[0]).toContain("gap-new");
  expect(h.state().episodeStartedAt).toBe(start + 2 * day);
});

test("Delving topics and normalized bitcoin-dev subjects report the newest matching post at most once daily", async () => {
  expect(bitcoinDevThread(" Re: [bitcoindev] Re:  Fictional   ECDSA thread ")).toBe("fictional ecdsa thread");
  const h = harness(); let offset = 0;
  h.collect(async s => s.id === "delving" ? [item("delving", "https://forum.example/t/fictional/42/1", start - minute, "ECDSA break discussion"),
    item("delving", `https://forum.example/t/fictional/42/${offset + 2}`, start + offset - 1, "ECDSA break discussion")]
    : s.id === "bitcoin-dev" ? [item("bitcoin-dev", "https://mail.example/first", start - minute, "[bitcoindev] ECDSA break discussion"),
      item("bitcoin-dev", `https://mail.example/newest-${offset}`, start + offset - 1, "Re: [bitcoindev] ECDSA break discussion")] : []);
  const first = await h.run(); expect(first.hits).toBe(2); expect(first.lines.join("\n")).toContain("/42/2");
  expect(first.lines.join("\n")).not.toContain("/42/1"); expect(h.state().seen).toHaveLength(2);
  offset = 10 * minute; h.at(start + offset); expect((await h.run()).hits).toBe(0);
  offset = day - 1; h.at(start + offset); expect((await h.run()).hits).toBe(0);
  offset = day + 10 * minute; h.at(start + offset);
  const second = await h.run(); expect(second.hits).toBe(2); expect(second.lines.join("\n")).toContain(`newest-${offset}`);
  expect(keyRecoveryKey(item("delving", "https://forum.example/t/fictional/42/99?u=reader"))).toBe("delving:https://forum.example/t/fictional/42");
});

test("the same topic or thread post never repeats; newer pending posts survive the feed and report after 24 hours", async () => {
  const h = harness(); let post = 1, published = start - 1, empty = false;
  h.collect(async s => empty ? [] : s.id === "delving" ? [item("delving", `https://forum.example/t/fictional/43/${post}`, published)]
    : s.id === "bitcoin-dev" ? [item("bitcoin-dev", `https://mail.example/reply-${post}`, published, "Re: [bitcoindev] ECDSA break experiment")] : []);
  expect((await h.run()).hits).toBe(2);
  h.at(start + day); expect((await h.run()).hits).toBe(0);
  published = start + day + 10 * minute - 1; h.at(published + 1);
  expect((await h.run()).hits).toBe(0); // An edit to the same link is not a newer post.
  post = 2; published = start + day + 20 * minute - 1; h.at(published + 1);
  expect((await h.run()).hits).toBe(2);
  for (const n of [3, 4]) {
    post = n; published = start + day + n * 10 * minute - 1; h.at(published + 1);
    expect((await h.run()).hits).toBe(0);
  }
  empty = true; h.at(start + 2 * day + 20 * minute - 1); expect((await h.run({ dryRun: true })).hits).toBe(0);
  h.at(start + 2 * day + 20 * minute); const pending = await h.run();
  expect(pending.hits).toBe(2); expect(pending.lines.join("\n")).toContain("/43/4");
  expect(pending.lines.join("\n")).toContain("reply-4"); expect(h.state().seen).toHaveLength(2);
  h.at(start + 2 * day + 30 * minute); expect((await h.run()).hits).toBe(0);
});

test("initial old topic backlogs remain seen without reporting again the next day", async () => {
  const h = harness();
  h.collect(async s => s.id === "delving" ? [item("delving", "https://forum.example/t/fictional/44/1", start - day - 1)] : []);
  expect((await h.run()).hits).toBe(0); expect(h.state().seen).toHaveLength(1);
  h.at(start + day); expect((await h.run()).hits).toBe(0);
});

test("seen entries are bounded, retaining the newest links and topic updates", () => {
  const state = emptyKeyRecoveryState(), rows = Array.from({ length: KEY_RECOVERY_SEEN_LIMIT + 2 }, (_, n) => item("eprint", `https://paper.example/${n}`, start - day + n));
  updateKeyRecoverySeen(state, source("eprint"), rows.reverse(), start, true, 0);
  expect(state.seen).toHaveLength(KEY_RECOVERY_SEEN_LIMIT);
  expect(state.seen[0]?.key).toBe("link:https://paper.example/2");
  expect(state.seen.at(-1)?.key).toBe(`link:https://paper.example/${KEY_RECOVERY_SEEN_LIMIT + 1}`);
  expect(parseKeyRecoveryState(JSON.stringify(state))).toEqual(state);
});

test("stored X uses accepted text posts and never writes or takes the collector's lock", async () => {
  const root = temp(), writer = new XFeedStore(root), at = Date.now();
  try {
    expect(await writer.lock(signal())).toBe(true); writer.load(() => {});
    writer.append({ type: "response", at, settled: { ids: ["101", "102"] }, timeline: { userId: "201", posts: [
      { source: "x", userId: "201", post: { id: "101", text: "Fictional ECDSA break test from @research_example", created_at: new Date(at - minute).toISOString() } },
      { source: "x", userId: "201", post: { id: "102", text: "Older fictional key recovery test", created_at: new Date(at - day).toISOString() } },
    ] }, rawResponse: { data: [{ id: "103", text: "Excluded ECDSA record", created_at: new Date(at).toISOString() }] } }, () => {});
    const dir = join(root, "x-feed/records"), files = readdirSync(dir);
    const before = files.map(f => ({ bytes: readFileSync(join(dir, f), "utf8"), mtime: statSync(join(dir, f)).mtimeMs }));
    const posts = await keyRecoveryXItems(root, at - 2 * day, AbortSignal.timeout(5000));
    expect(posts.map(p => p.link)).toEqual(["https://x.com/i/status/101", "https://x.com/i/status/102"]);
    expect(posts[0]?.text).toContain("@research_example");
    expect(readdirSync(dir)).toEqual(files);
    expect(files.map(f => ({ bytes: readFileSync(join(dir, f), "utf8"), mtime: statSync(join(dir, f)).mtimeMs }))).toEqual(before);
    const state = emptyKeyRecoveryState();
    expect(updateKeyRecoverySeen(state, source("x"), posts, at, false, at - 10 * minute)).toHaveLength(1);
  } finally { await writer.close(); }
});

test("each failed source gets one line after thirty minutes and a new spell only after recovery", async () => {
  const h = harness(); let failing = true;
  h.collect(async s => { if (s.id === "eprint" && failing) throw Error("Synthetic source failure"); return s.id === "filippo" ? [item("filippo")] : []; });
  expect((await h.run()).hits).toBe(1);
  for (const minutes of [10, 20]) { h.at(start + minutes * minute); expect((await h.run()).lines).toEqual([]); }
  h.at(start + 30 * minute); const blind = await h.run();
  expect(blind.lines).toEqual([`Key-recovery watch: IACR ePrint failing since ${stressClock(start)}`]);
  h.at(start + 40 * minute); expect((await h.run()).lines).toEqual([]);
  failing = false; h.at(start + 50 * minute); await h.run(); expect(h.state().sources.eprint?.failedSince).toBeNull();
  failing = true; h.at(start + 60 * minute); await h.run(); h.at(start + 90 * minute);
  expect((await h.run()).lines).toEqual([`Key-recovery watch: IACR ePrint failing since ${stressClock(start + 60 * minute)}`]);
});

test("limiter combines source lines and holds a fourth wake until an hour expires", async () => {
  const h = harness(); let n = 0;
  h.collect(async s => s.id === "eprint" ? [item("eprint", `https://paper.example/${n}`, start + n * 10 * minute)]
    : s.id === "filippo" ? [item("filippo", `https://posts.example/${n}`, start + n * 10 * minute)] : []);
  for (; n < 4; n++) { h.at(start + n * 10 * minute); await h.run(); }
  expect(h.deliveries()).toHaveLength(3); expect(h.deliveries()[0]?.split("\n")).toHaveLength(2);
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.queued).toHaveLength(2);
  h.collect(async () => []); h.at(start + 60 * minute); const released = await h.run();
  expect(h.deliveries()).toHaveLength(4); expect(released.wouldSend[0]).toContain("https://paper.example/3");
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.queued).toEqual([]);
});

test("a definite refusal restores the queue and budget; uncertain delivery counts and is not retried", async () => {
  const h = harness(); h.collect(async s => s.id === "eprint" ? [item()] : []); h.outcome("failed");
  const refused = await h.run(); expect(refused.delivery).toBe("failed");
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.sent).toEqual([]);
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.queued).toEqual(refused.lines);
  h.outcome("uncertain"); h.at(start + 10 * minute); expect((await h.run()).delivery).toBe("uncertain");
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.queued).toEqual([]);
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.sent).toEqual([start + 10 * minute]);
  h.at(start + 20 * minute); await h.run(); expect(h.deliveries()).toHaveLength(2);
});

test("an aborted run retains queued lines without attempting delivery", async () => {
  const h = harness(), controller = new AbortController(); controller.abort();
  h.collect(async s => s.id === "eprint" ? [item()] : []);
  const result = await h.run({ signal: controller.signal });
  expect(result.hits).toBe(1); expect(result.wouldSend).toEqual([]); expect(h.deliveries()).toEqual([]);
  expect(h.state().limiter[KEY_RECOVERY_SUBJECT]?.queued).toEqual(result.lines);
  h.at(start + 10 * minute); expect((await h.run()).wouldSend).toHaveLength(1);
});

test("state writes atomically with private mode; corrupt state stops before sources and is never reset", async () => {
  const root = temp(), file = join(root, "key-recovery-watch.json"), state = emptyKeyRecoveryState();
  writeKeyRecoveryState(root, state); expect(readKeyRecoveryState(root)).toEqual(state); expect(statSync(file).mode & 0o777).toBe(0o600);
  state.lastCheckAt = start; writeKeyRecoveryState(root, state); expect(readKeyRecoveryState(root).lastCheckAt).toBe(start);
  expect(readdirSync(root)).toEqual(["key-recovery-watch.json"]);
  const corrupt = '{"version":1,"seen":'; writeFileSync(file, corrupt); let calls = 0;
  await expect(runKeyRecoveryWatch({ root, now: () => start, signal: signal(), dryRun: true,
    collect: async () => { calls++; return []; } })).rejects.toThrow("retained file was not reset");
  expect(calls).toBe(0); expect(readFileSync(file, "utf8")).toBe(corrupt);
  expect(() => parseKeyRecoveryState(JSON.stringify({ ...emptyKeyRecoveryState(), limiter: { "key recovery": { queued: [], sent: ["bad"], dropped: 0 } } }))).toThrow();
});

test("CLI accepts dry-run and the internal lock flag and rejects other work", () => {
  expect(keyRecoveryFlags([])).toEqual({ dryRun: false, locked: false });
  expect(keyRecoveryFlags(["--dry-run", "--locked"])).toEqual({ dryRun: true, locked: true });
  for (const args of [["--arm", "BTC"], ["--scan", "170"], ["--unknown"]]) expect(() => keyRecoveryFlags(args)).toThrow("Usage:");
});

test("a forum post with only a keyword stays quiet; one carrying something checkable wakes and names it", () => {
  const biz = source("biz"), ask = "Will Shor's algorithm break bitcoin?";
  expect(keyRecoveryMatch(biz, "", ask)).toEqual({ term: "Shor with bitcoin", wake: false });
  const state = emptyKeyRecoveryState();
  expect(updateKeyRecoverySeen(state, biz, [item("biz", "https://boards.example/biz/thread/1#p2", start - minute, "", ask)], start, false, 0)).toEqual([]);
  expect(state.quiet.map(q => q.term)).toEqual(["Shor with bitcoin"]);
  const paper = "a link to a paper, code or an official statement";
  for (const [extra, found] of [["ab".repeat(32), "a transaction id or hash"], ["1FictionAddressFakeXXXXXXXXXXXXXX", "a bitcoin address"],
    [`bc1q${"x".repeat(38)}`, "a bitcoin address"], ["https://arxiv.org/abs/0000.00000", paper], ["https://github.com/example/shor-demo", paper],
    ["https://www.agency.gov/statement.", paper], ["https://crypto.example.ac.uk/note", paper], ["https://files.example.net/fictional-paper.pdf", paper],
    ["My wallet was drained, private key recovered by someone.", "a claimed theft or recovered key"]]) {
    expect(keyRecoveryMatch(biz, "", `${ask} ${extra}`)).toEqual({ term: `Shor with bitcoin, with ${found}`, wake: true });
  }
  for (const text of [`${ask} https://x.com/someone/status/1`, `${ask} https://news.example.com/story`, "Shor and bitcoin. Your coins will be stolen.",
    "Shor and bitcoin. Were the coins stolen?", `${ask} https://not a link`])
    expect(keyRecoveryMatch(biz, "", text)?.wake).toBe(false);
  const board = source("bitcointalk-discussion");
  expect(keyRecoveryMatch(board, "Private key recovered from puzzle 135", "")).toEqual({ term: "private key recovery, with a claimed theft or recovered key", wake: true });
  expect(keyRecoveryMatch(board, "How to recover private key from old wallet", "")).toEqual({ term: "private key recovery", wake: false });
});

test("the forum filter leaves other sources waking as before", () => {
  expect(keyRecoveryMatch(source("delving"), "", "Will Shor's algorithm break bitcoin?")).toEqual({ term: "Shor", wake: true });
  expect(keyRecoveryMatch(source("delving"), "", `Shor estimate ${"ab".repeat(32)}`)).toEqual({ term: "Shor", wake: true });
  expect(keyRecoveryMatch(source("eprint"), "Fictional ECDSA break experiment", "")).toEqual({ term: "secp256k1 or ECDSA break", wake: true });
});

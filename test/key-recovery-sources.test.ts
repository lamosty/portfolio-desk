import { tmpdir } from "node:os";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEY_RECOVERY_SOURCES, emptyKeyRecoveryState, keyRecoveryMatch, parseKeyRecoveryState, runKeyRecoveryWatch } from "../src/key-recovery-watch";
import { bitcointalkListing, bizCatalog, bizThread, collectForum, emptyForumState, forumPlainText, type ForumRead } from "../src/key-recovery-sources";
import { emptyPanicState, formatPanic, panicViews, readPanicViews, updatePanic } from "../src/key-recovery-panic";
import { initialStressState, parseStressState, runStressWatch } from "../src/stress-watch";
import { emptyHoldersView } from "../src/data/btc-holders";

const H = 3_600_000, now = Date.parse("2026-12-03T12:15:00Z"), signal = () => new AbortController().signal;
const source = (id: string) => KEY_RECOVERY_SOURCES.find(s => s.id === id)!;
const post = (no: number, com: string, time = now / 1000 - 20) => ({ no, com, time });
const catalog = JSON.stringify([{ page: 1, threads: [post(41, "Bitcoin discussion"), post(81, "Fictional unrelated topic")] }]);
const thread = (posts: ReturnType<typeof post>[]) => JSON.stringify({ posts });
const listing = (id: number, title: string) => `<span id="msg_${id}"><a href="https://bitcointalk.org/index.php?topic=${id}.0">${title}</a></span>`;

test("board listings silently seed, then expose only new topic titles and safe original links", () => {
  const board = source("bitcointalk-dev"), raw = listing(41, "Fictional quantum &amp; BTC topic");
  const seeded = bitcointalkListing(board, raw, undefined, now);
  expect(seeded.items[0]).toMatchObject({ at: 0, text: "", title: "Fictional quantum & BTC topic" });
  expect(bitcointalkListing(board, raw, 41, now + H).items).toEqual([]);
  const next = bitcointalkListing(board, raw + listing(42, "Fictional ECDSA broken experiment"), 41, now);
  expect(next.latest).toBe(42); expect(next.items).toHaveLength(1); expect(next.items[0]!.at).toBe(now);
  // A bare keyword title on a forum stays in the daily read; it carries nothing checkable.
  expect(keyRecoveryMatch(board, next.items[0]!.title, "")).toEqual({ term: "secp256k1 or ECDSA break", wake: false });
  expect(() => bitcointalkListing(board, "<html>not a listing</html>", 41, now)).toThrow();
  expect(bitcointalkListing(board, '<span id="msg_99"><a href="https://fictional.example/?topic=99.0">stolen</a></span>', 41, now).items).toEqual([]);
});

test("catalog selection and replies strip HTML and entities without carrying OP terms into every reply", () => {
  expect(forumPlainText('<script>stolen</script>private&nbsp;key<br>recovered &#38; &#x42;TC')).toBe("private key recovered & BTC");
  expect(bizCatalog(catalog)).toEqual([41]);
  expect(bizCatalog(JSON.stringify([{ threads: [post(1, "<b>private&#32;key</b>"), post(2, "Satoshi"), post(3, "altcoin only")] }]))).toEqual([1, 2]);
  const items = bizThread(thread([post(41, "Bitcoin quantum"), post(42, "<a>private key</a> recovered"), post(43, "ordinary reply"), post(44, "future", now / 1000 + 1)]), 41, 41, now);
  expect(items.map(p => p.title)).toEqual(["", ""]); expect(items).toHaveLength(2);
  expect(items[0]!.text).toBe("private key recovered"); expect(keyRecoveryMatch(source("biz"), "", items[0]!.text)?.wake).toBe(true);
  expect(keyRecoveryMatch(source("biz"), "Bitcoin quantum", "")?.wake).toBe(false);
  expect(() => bizThread(thread([post(99, "wrong thread")]), 41, 0, now)).toThrow();
});

test("API polls use validators, skip recent endpoints and process only new replies; 304 and removed threads keep cursors", async () => {
  const state = emptyForumState(), requests: { url: string; modified?: string | null }[] = [];
  let version = 0;
  const read: ForumRead = async (url, _signal, modified) => {
    requests.push({ url, modified });
    if (url.endsWith("catalog.json")) return { status: version ? 304 : 200, text: catalog, modified: "Thu, 03 Dec 2026 12:00:00 GMT" };
    return version === 2 ? { status: 404, text: "", modified: null } : version === 3 ? { status: 304, text: "", modified: null }
      : { status: 200, text: thread([post(41, "Bitcoin"), post(42, "quantum"), ...(version ? [post(43, "stolen")] : [])]), modified: "Thu, 03 Dec 2026 12:01:00 GMT" };
  };
  expect(await collectForum(source("biz"), state, now, signal(), read)).toHaveLength(2);
  expect(await collectForum(source("biz"), state, now + 9999, signal(), read)).toEqual([]); expect(requests).toHaveLength(2);
  version = 1;
  expect((await collectForum(source("biz"), state, now + 10_000, signal(), read)).map(p => p.text)).toEqual(["stolen"]);
  expect(requests[2]!.modified).toBe("Thu, 03 Dec 2026 12:00:00 GMT"); expect(requests[3]!.modified).toBe("Thu, 03 Dec 2026 12:01:00 GMT");
  version = 3; expect(await collectForum(source("biz"), state, now + 20_000, signal(), read)).toEqual([]);
  expect(state.threads[41]!.after).toBe(43);
  version = 2; expect(await collectForum(source("biz"), state, now + 30_000, signal(), read)).toEqual([]); expect(state.threads[41]!.after).toBe(43);
});

test("panic counts distinct posts once, zero observed hours enter the median, and gaps are not invented", () => {
  const state = emptyPanicState(), sources = [{ id: "fictional", name: "Fictional board" }];
  const p = { link: "https://fictional.example/post/1", title: "Fictional quantum theft", text: "", at: now - 1000 };
  updatePanic(state, "fictional", [p, p, { ...p, link: p.link + "/old", at: now - 8 * 24 * H }], now);
  expect(panicViews(state, sources, now)[0]).toMatchObject({ count: 1, median: null, hours: 0 });
  updatePanic(state, "fictional", [p], now + H); updatePanic(state, "fictional", [], now + 2 * H);
  const view = panicViews(state, sources, now + 2 * H)[0]!;
  expect(view).toMatchObject({ count: 0, median: 0.5, hours: 2 });
  expect(formatPanic(view, now + 3 * H)).toContain("stale or unavailable");
  expect(formatPanic(view, now + 2 * H)).toContain("no tested edge");
  expect(panicViews(state, sources, now + 8 * 24 * H)[0]!.median).toBeNull();
});

test("panic persists in bounded state, old watch and snapshot states remain readable, and panic alone cannot wake", async () => {
  mkdirSync(join(tmpdir(), "desk-key-sources"), { recursive: true });
  const root = mkdtempSync(join(tmpdir(), "desk-key-sources/fixture-")), state = emptyKeyRecoveryState();
  const { forums: _forums, panic: _panic, panicSources: _sources, ...legacy } = state;
  expect(parseKeyRecoveryState(JSON.stringify(legacy)).panic).toEqual(emptyPanicState());
  let saved = state, sent = 0;
  const result = await runKeyRecoveryWatch({ root, now: () => now, signal: signal(), sources: [source("biz")], load: () => saved, save: s => { saved = s; },
    arming: () => ({ startedAt: now, until: now + H }), collect: async () => [{ source: "biz", title: "Fictional wallet hacked and drained", text: "", link: "https://fictional.example/post/2", at: now }],
    lead: async () => { sent++; return "accepted"; } });
  expect(result.lines).toEqual([]); expect(sent).toBe(0);
  writeFileSync(join(root, "key-recovery-watch.json"), JSON.stringify(saved));
  expect(readPanicViews(root, now)[0]!.count).toBe(1);
  const stress = initialStressState(now); stress.subjects.BTC!.episode = null;
  for (const subject of Object.values(stress.subjects)) { subject.daily = { at: now, sigma: 2 }; subject.dailyAttemptAt = now; }
  const snapshot = (await runStressWatch({ root, now: () => now, signal: signal(), load: () => stress, save: () => {},
    book: () => ({ stress: [], errors: [] }), vix: () => ({ unavailable: "Synthetic missing curve" }),
    info: async body => {
      if (body.type !== "metaAndAssetCtxs") throw new Error("Unexpected synthetic candle request");
      const coins = "dex" in body ? ["xyz:XYZ100", "xyz:SP500"] : ["BTC"];
      return [{ universe: coins.map(name => ({ name })) }, coins.map(() => ({ markPx: "100", openInterest: "100", funding: "0" }))];
    },
    holders: async () => emptyHoldersView(), flow: async () => ({ available: false, lastDate: null, day: null }) })).snapshot;
  expect(snapshot.crowdPanic[0]!.count).toBe(1); expect(snapshot.text).toContain("4chan /biz/: 1 observed posts");
  const { crowdPanic: _crowd, ...oldSnapshot } = snapshot;
  expect(parseStressState(JSON.stringify({ ...stress, subjects: { ...stress.subjects, BTC: { ...stress.subjects.BTC!, snapshot: oldSnapshot } } })).subjects.BTC!.snapshot!.crowdPanic).toEqual([]);
});

test("forum text joins a link and a transaction id that 4chan splits with <wbr>", () => {
  const hex = "cd".repeat(32), link = "https://github.com/example/fictional-demo";
  const com = `Proof: ${link.slice(0, 20)}<wbr>${link.slice(20)}<br>tx ${hex.slice(0, 30)}<WBR />${hex.slice(30)}`;
  expect(forumPlainText(com)).toContain(link); expect(forumPlainText(com)).toContain(hex);
  const [reply] = bizThread(thread([post(41, "Bitcoin quantum"), post(42, com)]), 41, 41, now);
  expect(reply!.text).toContain(link); expect(reply!.text).toContain(`tx ${hex}`);
});

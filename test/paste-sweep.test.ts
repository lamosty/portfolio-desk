import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoploraCallError } from "../src/coplora-client";
import { createPasteSource, parseExtractedPastes, pasteCandidates, PasteNotJsonError, PasteSweepError, personMessage, uploadFilename, type ExtractedPost, type PasteMessage, type SweepChat } from "../src/paste-sweep-source";
import { DEFAULT_PASTE_MODEL_CALLS, ownerPostWeek, sweepPastes } from "../src/paste-sweep";
import { logOwnerPost, ownerPostsLine, readOwnerPosts } from "../src/owner-posts";
import { deskBuyNeedsCheckPair, matchingPosterIdea, type Idea } from "../src/store";

const signal = new AbortController().signal;
const chat: SweepChat = { host: "test", engine: "claude", id: "fictional-one", hasPersonMessage: true };
const conversation = "https://board.example.test/hosts/test/claude/fictional-one";
const at = Date.parse("2025-02-12T23:30:00Z"), now = at + 6000, floor = at - 1000;
const message = (id: string, text: string, images: string[] = [], time = at): PasteMessage => ({ id, at: time, text, images });
const article: ExtractedPost = { outlet: "Reuters", kind: "article", claim: "A new executive was appointed.", tickers: [], excerpt: "The company appointed a new executive.", calls: [] };
const pick: ExtractedPost = { handle: "@chartfan", kind: "x-post", claim: "FICT is going to outperform.", tickers: ["FICT"], excerpt: "FICT is going to outperform.", calls: [{ ticker: "FICT", direction: "bullish" }] };
const files: string[] = [];
function fixture(messages: PasteMessage[]) {
  const root = mkdtempSync(join(tmpdir(), "paste-sweep-")); files.push(root);
  const log = (input: Parameters<NonNullable<Parameters<typeof sweepPastes>[0]["log"]>>[0]) => {
    expect(deskBuyNeedsCheckPair(input)).toBe(false);
    return { logged: "example-idea" };
  };
  return { root, now, since: floor, lead: conversation, link: () => conversation, log,
    source: { async list() { return [chat]; }, async read(_chat: SweepChat, after: number) { return messages.filter(m => m.at > after); } },
    extract: async (m: PasteMessage) => m.id === "pick" ? [pick] : [article],
  };
}
afterEach(() => { for (const path of files.splice(0)) rmSync(path, { recursive: true }); });

describe("paste candidates and authorship", () => {
  test("detects links, pasted handles, outlets, and images without charging plain chat", () => {
    expect(pasteCandidates(message("a", "See https://x.com/chartfan/status/12?s=4")).links).toEqual(["https://x.com/chartfan/status/12"]);
    expect(pasteCandidates(message("a", "https://news.example.test/story/a")).count).toBe(1);
    expect(pasteCandidates(message("a", "@chartfan posted: “The chart looks interesting.”")).count).toBe(1);
    expect(pasteCandidates(message("a", "Some Name\n@chartfan\nThe company revised its outlook.")).count).toBe(1);
    expect(pasteCandidates(message("a", "Where do I find\n@chartfan\n")).count).toBe(0);
    expect(pasteCandidates(message("a", "Reuters reported a management change")).count).toBe(1);
    expect(pasteCandidates(message("a", "", ["/uploads/example.png"])).count).toBe(1);
    expect(pasteCandidates(message("a", "What should we watch @chartfan")).count).toBe(0);
    expect(pasteCandidates(message("a", "What did the holdings do today?")).count).toBe(0);
  });

  test("uses the sender and excludes tool and agent traffic even in user-shaped rows", () => {
    const raw = { id: "a", at, kind: "user", sender: "Example owner", parts: [{ type: "text", text: "Reuters reported…" }] };
    expect(personMessage(raw)?.text).toBe("Reuters reported…");
    expect(personMessage({ ...raw, kind: "assistant" })).toBeUndefined();
    expect(personMessage({ ...raw, sender: undefined })).toBeUndefined();
    expect(personMessage({ ...raw, sender: "AI agent" })).toBeUndefined();
    expect(personMessage({ ...raw, senderKind: "ownerAgent" })).toBeUndefined();
    expect(personMessage({ ...raw, automatic: { notificationId: 1 } })).toBeUndefined();
    expect(personMessage({ ...raw, parts: [{ type: "text", text: "Source conversation: /hosts/test/claude/relay\nReuters reported…" }] })).toBeUndefined();
    const withRoster = { ...raw, parts: [{ type: "text", text: 'Look at this.\n\nProject peers as of 2025-02-12T23:30:00.000Z (snapshot; list({scope:"project"}) reads the current picture):\n- Reuters article review' }] };
    expect(personMessage(withRoster)?.text).toBe("Look at this.");
    expect(pasteCandidates(personMessage(withRoster)!).count).toBe(0);
  });

  test("reads separate Coplora pages and reassembles a large owner message", async () => {
    const text = JSON.stringify({ id: "a", at, kind: "user", sender: "Example owner", parts: [{ type: "image", src: "/uploads/example.png" }] });
    const source = createPasteSource(async (name, args) => {
      expect(name).toBe("read"); expect(args.who).toBe("owner");
      const offset = args.cursor ? 8 : 0;
      return { items: [{ id: "a", fragment: { offset, total: text.length, json: args.cursor ? text.slice(8) : text.slice(0, 8) } }], older: args.cursor ? null : "page-2" };
    });
    expect(await source.read(chat, floor, signal)).toEqual([message("a", "", ["/uploads/example.png"])]);
  });

  test("accepts local Coplora image references within the upload directory only", () => {
    const root = "/example/private/uploads", image = "example.png";
    const ref = (host: string, path: string) => "/api/image?" + new URLSearchParams({ host, path });
    expect(uploadFilename(ref("test", join(root, image)), root, "test")).toBe(image);
    expect(uploadFilename(ref("other", join(root, image)), root, "test")).toBeUndefined();
    expect(uploadFilename(ref("test", root + "/../" + image), root, "test")).toBeUndefined();
    expect(uploadFilename(ref("test", "/elsewhere/" + image), root, "test")).toBeUndefined();
  });

  test("keeps extracted posts with long excerpts or unusable optional fields", () => {
    const posts = parseExtractedPastes(Array.from({ length: 21 }, () => ({
      ...pick, claim: "c".repeat(340), excerpt: "e".repeat(510), handle: "@unknown / cropped", postedOn: "Unknown", price: "price unknown",
      tickers: ["$FICT", "FICT", "two words", 32], calls: [null, { ticker: "$FICT", direction: "bullish" }, { ticker: "FICT", direction: "none" }],
    })));
    expect(posts).toHaveLength(21);
    expect(posts[20]).toMatchObject({ claim: "c".repeat(300), excerpt: "e".repeat(499) + "…", handle: undefined,
      postedOn: null, price: null, tickers: ["FICT"], calls: [{ ticker: "FICT", direction: "bullish" }],
      extractionNotes: ["The extracted posting date was invalid.", "The extracted source price was invalid."] });
    expect(parseExtractedPastes([{ kind: 12, claim: false, excerpt: "Recovered text", tickers: null, calls: {},
      postedOn: "2026-11-19", price: "3.75" }])[0]).toMatchObject({
      kind: "other", claim: "Recovered text", excerpt: "Recovered text", tickers: [], calls: [],
      postedOn: "2026-11-19", price: 3.75, extractionNotes: undefined,
    });
  });
});

test("records malformed optional fields and the clipped excerpt with the extracted post", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]);
  const extract = async () => parseExtractedPastes([{ ...pick, excerpt: "e".repeat(510), postedOn: 20261119, price: -1 }]);
  expect(await sweepPastes({ ...f, extract }, signal)).toMatchObject({ postsRecorded: 1, errors: [] });
  expect(readOwnerPosts(f.root)[0]).toMatchObject({
    postedOn: null, price: null, excerpt: "e".repeat(499) + "…",
    extractionNotes: ["The extracted posting date was invalid.", "The extracted source price was invalid."],
  });
});

test("resumes within a timestamp at the model cap, records both kinds and reruns without adding rows", async () => {
  const f = fixture([message("article", "Reuters reported it"), message("pick", "https://x.com/chartfan/status/12"), message("plain", "Thanks")]);
  const first = await sweepPastes({ ...f, maxModelCalls: 1 }, signal);
  expect(first).toMatchObject({ modelCalls: 1, postsRecorded: 1, ideasLogged: 0, deferred: 1, errors: [] });
  expect(ownerPostWeek(f.root, now)).toMatchObject({ sent: 2, recorded: 1 });
  expect(DEFAULT_PASTE_MODEL_CALLS).toBeGreaterThan(1);
  const second = await sweepPastes({ ...f, maxModelCalls: 1 }, signal);
  expect(second).toMatchObject({ modelCalls: 1, postsRecorded: 1, ideasLogged: 1, deferred: 0, errors: [] });
  expect(readOwnerPosts(f.root).map(post => post.ideaId)).toEqual([undefined, "example-idea"]);
  expect(await sweepPastes(f, signal)).toMatchObject({ modelCalls: 0, postsRecorded: 0, ideasLogged: 0, errors: [] });
  for (const file of ["owner-posts.jsonl", "paste-sweep-state.json", "paste-sweep-status.json"])
    expect(statSync(join(f.root, file)).mode & 0o777).toBe(0o600);
});

test("links a prior post and deduplicates ideas by normalized origin, symbol, and Berlin day", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]);
  const pastedAt = new Date(at).toISOString();
  const pin = { handle: "@ChartFan", pastedAt, conversation, kind: "x-post" as const, claim: pick.claim, tickers: ["FICT"], excerpt: pick.excerpt };
  const manualRecord = logOwnerPost(pin, f.root);
  const row = { id: "prior", origin: "X:@CHARTFAN", symbol: "fict", createdAt: "2025-02-13T00:10:00Z" } as Idea;
  const dates = { day: "2025-02-13", pastedDay: "2025-02-13", excerpt: pick.excerpt };
  expect(matchingPosterIdea([row], "x:@chartfan", "FICT", dates)?.id).toBe("prior");
  expect(matchingPosterIdea([row], "x:@chartfan", "OTHER", dates)).toBeUndefined();
  expect(matchingPosterIdea([row], "x:@chartfan", "FICT", { ...dates, day: "2025-02-12", pastedDay: "2025-02-12" })).toBeUndefined();
  const status = await sweepPastes({ ...f, log: () => ({ logged: "prior", duplicate: true }) }, signal);
  expect(status).toMatchObject({ postsRecorded: 0, ideasLogged: 0, duplicates: 2 });
  expect(readOwnerPosts(f.root)).toMatchObject([{ id: manualRecord.recorded, messageId: "pick", ideaId: "prior" }]);
});

test("records the failure and notifies the lead once, keeping the failed paste eligible", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]);
  const alerts: string[] = [];
  const status = await sweepPastes({ ...f, extract: async () => { throw new PasteSweepError("Claude extraction timed out."); },
    notify: async (link, words) => { expect(link).toBe(conversation); alerts.push(words); return "accepted"; } }, signal);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).not.toContain("Claude extraction timed out.");
  expect(status.notification).toBe("accepted");
  expect(JSON.parse(readFileSync(join(f.root, "paste-sweep-status.json"), "utf8")).errors).toEqual([
    { stage: "candidate extraction", reason: "Claude extraction timed out.", conversation, messageId: "pick" },
  ]);
  expect(await sweepPastes(f, signal)).toMatchObject({ postsRecorded: 1, errors: [] });
});

test("skips job-only and closed chats, records the other failures, and alerts only for the person chat", async () => {
  const f = fixture([]), reads: string[] = [], alerts: string[] = [];
  const route = (c: SweepChat) => "https://board.example.test/hosts/test/claude/" + c.id;
  const rows = [chat, { ...chat, id: "empty" }, { ...chat, id: "closed" },
    { ...chat, id: "scheduled", scheduled: true }, { ...chat, id: "job-only", hasPersonMessage: false }];
  const status = await sweepPastes({ ...f, link: route, source: {
    async list() { return rows; },
    async read(c) {
      reads.push(c.id);
      if (c.id === "closed") throw new CoploraCallError("Conversation is closed.", 422, true);
      if (c === chat) throw new CoploraCallError("Request timed out.");
      if (c.id === "scheduled") return [message("pick", "https://x.com/chartfan/status/12")];
      return [];
    },
  }, extract: async () => { throw new Error("raw error with private input"); },
  notify: async (_link, words) => { alerts.push(words); return "accepted"; } }, signal);
  expect(reads).toEqual([chat.id, "empty", "closed", "scheduled"]);
  expect(status.conversationsRead).toBe(1);
  expect(status.errors).toMatchObject([
    { stage: "conversation read", reason: "Request timed out.", conversation },
    { stage: "candidate extraction", reason: "Operation failed without a diagnostic code.", conversation: route(rows[3]!), messageId: "pick" },
  ]);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("1 error(s)");
  expect(alerts[0]).not.toContain("candidate extraction");
});

const twoLinks = "https://x.com/chartfan/status/12 https://news.example.test/story/a";
const notJson = async () => { throw new PasteNotJsonError("Claude returned an extraction that was not JSON."); };
const pending = (root: string) => JSON.parse(readFileSync(join(root, "paste-sweep-state.json"), "utf8")).pending;
function recordByHand(root: string, messageId: string, itemIndex = 0) {
  logOwnerPost({ handle: "@chartfan", pastedAt: new Date(at).toISOString(), conversation, kind: "x-post", claim: pick.claim,
    tickers: ["FICT"], excerpt: pick.excerpt, itemIndex, messageId }, root);
}

test("a message whose record already holds its rows gets no model call and leaves pending", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]);
  await sweepPastes({ ...f, extract: async () => { throw new PasteSweepError("Claude extraction timed out."); }, notify: async () => "accepted" }, signal);
  expect(Object.keys(pending(f.root))).toHaveLength(1);
  recordByHand(f.root, "pick");
  let calls = 0;
  const status = await sweepPastes({ ...f, extract: async () => { calls++; return [pick]; } }, signal);
  expect(calls).toBe(0); expect(status).toMatchObject({ modelCalls: 0, duplicates: 1, errors: [] });
  expect(pending(f.root)).toEqual({});
});

test("a message with fewer rows than its count is still extracted and gains only the missing item", async () => {
  const f = fixture([message("pick", twoLinks)]);
  expect(pasteCandidates(message("pick", twoLinks)).count).toBe(2);
  recordByHand(f.root, "pick");
  const status = await sweepPastes({ ...f, extract: async () => [pick, article] }, signal);
  expect(status).toMatchObject({ modelCalls: 1, postsRecorded: 1, duplicates: 1, errors: [] });
  expect(readOwnerPosts(f.root).map(row => row.itemIndex)).toEqual([0, 1]);
});

test("an answer that is not JSON is asked once more strictly and recorded", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]), flags: (boolean | undefined)[] = [];
  const status = await sweepPastes({ ...f, extract: async (_m: PasteMessage, _l: string[], _s: AbortSignal, strict?: boolean) => {
    flags.push(strict);
    if (!strict) throw new PasteNotJsonError("Claude returned an extraction that was not JSON.");
    return [pick];
  } }, signal);
  expect(flags).toEqual([undefined, true]);
  expect(status).toMatchObject({ modelCalls: 2, postsRecorded: 1, errors: [], parked: 0 });
  expect(pending(f.root)).toEqual({});
});

test("two answers that are not JSON park the message with one notice until it is recorded by hand", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]), alerts: string[] = [];
  let calls = 0;
  const options = { ...f, extract: async () => { calls++; return notJson(); }, notify: async (_link: string, words: string) => { alerts.push(words); return "accepted" as const; } };
  const first = await sweepPastes(options, signal);
  expect(first).toMatchObject({ modelCalls: 2, parked: 1, errors: [{ stage: "candidate extraction", messageId: "pick" }] });
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain(`Not retried: message pick in ${conversation}. The extraction answered twice with text that was not JSON.`);
  const second = await sweepPastes(options, signal);
  expect(second).toMatchObject({ modelCalls: 0, parked: 1, errors: [] });
  expect(calls).toBe(2); expect(alerts).toHaveLength(1);
  expect(ownerPostWeek(f.root, now)).toMatchObject({ sent: 1, recorded: 0 });
  recordByHand(f.root, "pick");
  const third = await sweepPastes({ ...options, source: { async list() { return []; }, async read() { return []; } } }, signal);
  expect(third).toMatchObject({ modelCalls: 0, parked: 0, errors: [] });
  expect(pending(f.root)).toEqual({});
});

test("two answers that are not JSON drop a message that already has a row, without an error or notice", async () => {
  const f = fixture([message("pick", twoLinks)]), alerts: string[] = [];
  recordByHand(f.root, "pick");
  const status = await sweepPastes({ ...f, extract: notJson, notify: async (_link, words) => { alerts.push(words); return "accepted"; } }, signal);
  expect(status).toMatchObject({ modelCalls: 2, parked: 0, errors: [] });
  expect(alerts).toHaveLength(0); expect(pending(f.root)).toEqual({});
});

test("a message that times out on two runs is an error both times and one notice", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]), alerts: string[] = [];
  const options = { ...f, extract: async () => { throw new PasteSweepError("Claude extraction timed out."); },
    notify: async (_link: string, words: string) => { alerts.push(words); return "uncertain" as const; } };
  const one = await sweepPastes(options, signal), two = await sweepPastes(options, signal);
  expect(one.errors).toHaveLength(1); expect(two.errors).toHaveLength(1);
  expect(alerts).toHaveLength(1); expect(alerts[0]).not.toContain("Not retried"); expect(two.notification).toBeUndefined();
});

test("an answer that is not JSON on the last allowed model call is neither retried nor parked", async () => {
  const f = fixture([message("pick", "https://x.com/chartfan/status/12")]);
  let calls = 0;
  const status = await sweepPastes({ ...f, maxModelCalls: 1, extract: async () => { calls++; return notJson(); }, notify: async () => "accepted" }, signal);
  expect(calls).toBe(1);
  expect(status).toMatchObject({ modelCalls: 1, parked: 0, errors: [{ stage: "candidate extraction", messageId: "pick" }] });
  expect(Object.values(pending(f.root))).toMatchObject([{ messageId: "pick" }]);
  expect(Object.values(pending(f.root))[0]).not.toHaveProperty("parked");
});

test("produces the weekly line with or without grades", async () => {
  const f = fixture([message("article", "Reuters reported it"), message("pick", "https://x.com/chartfan/status/12")]);
  await sweepPastes(f, signal);
  const week = ownerPostWeek(f.root, now);
  expect(ownerPostsLine(week, {})).toContain("recorded 2. No poster has a graded");
  const score = (avgVsBenchPct: number) => ({ ideas: 2, now: { n: 2, avgPct: 3, avgVsBenchPct, beatBenchPct: 50 } });
  const line = ownerPostsLine(week, { "x:@chartfan": score(5), reuters: score(-2), desk: score(99) });
  expect(line).toContain("Best poster: @chartfan (+5%");
  expect(line).toContain("Worst poster: reuters (-2%");
});

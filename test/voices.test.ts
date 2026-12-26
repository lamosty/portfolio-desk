import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { collectVoices, logVoiceClaims, readVoices } from "../src/data/voices";
import { ensureGrokXStore, writeGrokXRun } from "../src/data/grok-x";
import { writeGrokAccounts } from "../src/data/grok-x-accounts";
import { withPoliteHttp } from "../src/data/polite-http";
import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget } from "./fixtures/x-budget";

const voice = { id: "sample-voice", name: "Sample Analyst", youtubeChannelId: "UC" + "0".repeat(22), watch: ["EXMPL"] };
const id = (n: number) => `FAKE${String(n).padStart(7, "0")}`;
const feed = (...numbers: number[]) => `<feed xmlns:yt="urn:yt" xmlns:media="urn:media">
  <yt:channelId>${voice.youtubeChannelId.slice(2)}</yt:channelId>
  ${numbers.map(n => `<entry><yt:videoId>${id(n)}</yt:videoId><yt:channelId>${voice.youtubeChannelId}</yt:channelId>
    <title>Sample ${n} &amp; markets</title><published>2026-11-${String(n).padStart(2, "0")}T10:00:00+00:00</published>
    <media:group><media:description>Fictional description</media:description></media:group></entry>`).join("")}
</feed>`;
const xmlResponse = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "application/xml" } });

function install(root: string, voices: object[] = [voice]) {
  writeFileSync(join(root, "watched-voices.json"), JSON.stringify({ voices }), { mode: 0o600 });
  return root;
}
function fixture(voices?: object[]) {
  const dataDir = install(mkdtempSync(join(tmpdir(), "desk-voices-")), voices);
  const options = { dataDir, xHandles: [] };
  const videos = join(dataDir, "voices", voice.id, "videos");
  const requests: { path: string; at: number }[] = [];
  // The fake can cover more than 30 seconds of host spacing in one wall-clock instant.
  let now = Date.now() - 600_000;
  const collect = (fetch: (url: string, init: RequestInit) => Promise<Response>) => withPoliteHttp({
    stateDir: join(dataDir, "http"), now: () => now, sleep: async ms => { now += ms; },
  }, () => collectVoices({ dataDir, fetch: (url: string, init: RequestInit) => {
    requests.push({ path: new URL(url).pathname, at: now });
    return fetch(url, init);
  } }));
  return { dataDir, options, videos, requests, collect };
}

test("collects the newest three once, then resumes with six new videos per run", async () => {
  const f = fixture();
  let numbers = [4, 1, 5, 2, 3];
  const fetch = async (url: string, init: RequestInit) => {
    const parsed = new URL(url), headers = new Headers(init.headers);
    expect(parsed.host).toBe("www.youtube.com");
    expect(headers.has("cookie") || headers.has("authorization") || headers.get("user-agent")!.includes("@")).toBe(false);
    expect(init.redirect).toBe("manual");
    expect(parsed.pathname).toBe("/feeds/videos.xml");
    expect(parsed.searchParams.get("channel_id")).toBe(voice.youtubeChannelId);
    expect(init.method).toBe("GET");
    return xmlResponse(feed(...numbers));
  };
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 3 }] });
  expect(f.requests).toHaveLength(1);
  const path = join(f.videos, `${id(3)}.json`);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    title: "Sample 3 & markets", description: "Fictional description", captionKind: null, transcript: null, characters: 0, reason: "feed-only",
  });
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 0 }] });
  numbers = Array.from({ length: 13 }, (_, n) => 13 - n);
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 6 }] });
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 2 }] });
  expect(readdirSync(f.videos).sort()).toEqual(Array.from({ length: 11 }, (_, n) => `${id(n + 3)}.json`));
  expect(f.requests.slice(1).every((r, n) => r.at - f.requests[n]!.at >= 10_000)).toBe(true);
});

test("reads only channel metadata and skips old failed caption records", async () => {
  const f = fixture();
  const fetch = async () => xmlResponse(feed(2, 3));
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 2, transcriptCharacters: 0, failures: {} }] });
  const path = join(f.videos, `${id(2)}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), reason: "no-english-captions" }));
  const r = await readVoices({}, f.options);
  expect(r.unreadCount).toBe(0);
  expect(JSON.parse(readFileSync(join(f.videos, `${id(3)}.json`), "utf8"))).toMatchObject({
    metadataOnly: true, url: `https://www.youtube.com/watch?v=${id(3)}`, title: "Sample 3 & markets",
  });
  await expect(logVoiceClaims({ sourceId: `sample-voice:youtube:${id(3)}`, model: "Fixture", claims: [] }, f.options)).rejects.toThrow();
  expect(existsSync(join(f.dataDir, "voices", "claims.jsonl"))).toBe(false);
  expect(await f.collect(fetch)).toMatchObject({ status: "complete", voices: [{ stored: 0 }] });
  expect(f.requests.map(r => r.path)).toEqual(["/feeds/videos.xml", "/feeds/videos.xml"]);
});

test("reports a blocked feed, observes the shared refusal and leaves a bad feed uninitialised", async () => {
  const f = fixture();
  expect(await f.collect(async () => xmlResponse("<feed/>"))).toMatchObject({ status: "partial", voices: [{ failures: { "feed-invalid": 1 } }] });
  expect(existsSync(f.videos)).toBe(false);
  expect(await f.collect(async () => xmlResponse("", 429))).toMatchObject({ status: "partial", voices: [{ failures: { "feed-http-429": 1 } }] });
  expect(await f.collect(async () => { throw new Error("A refused source must not be fetched."); })).toMatchObject({
    status: "partial", voices: [{ failures: { "feed-source-paused": 1 } }],
  });
  expect(f.requests).toHaveLength(2);
  expect(existsSync(f.videos)).toBe(false);
});

test("overlapping collectors make only one feed request", async () => {
  const f = fixture(), started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const collecting = f.collect(async () => { started.resolve(); return response.promise; });
  try {
    await started.promise;
    expect(await f.collect(async () => { throw new Error("Concurrent request"); })).toEqual({ status: "busy" });
  } finally { response.resolve(xmlResponse(feed())); }
  expect(await collecting).toMatchObject({ status: "complete" });
  expect(f.requests).toHaveLength(1);
});

test("skips absent configuration and rejects invalid or ambiguous voice definitions before fetching", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-voices-absent-"));
  const fetch = async () => { throw new Error("No fetch expected."); };
  expect(await collectVoices({ dataDir: root, fetch })).toEqual({ status: "skipped" });
  expect(await readVoices({}, { dataDir: root, xHandles: [] })).toMatchObject({ unreadCount: 0, items: [], weeklyLine: null });
  expect(existsSync(join(root, "voices"))).toBe(false);
  for (const defs of [
    [{ ...voice, id: "../unsafe" }], [{ ...voice, youtubeChannelId: "UCshort" }], [{ ...voice, unexpected: true }],
    [voice, voice], Array.from({ length: 21 }, (_, n) => ({ ...voice, id: `example-${n}` })),
  ]) {
    install(root, defs);
    await expect(collectVoices({ dataDir: root, fetch })).rejects.toThrow("storage or configuration");
    expect(existsSync(join(root, "voices"))).toBe(false);
  }
});

function addLocalTranscript(videos: string, n: number, transcript: string, transcriptTruncated = false) {
  const path = join(videos, `${id(n)}.json`);
  const { reason, metadataOnly, ...record } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...record, captionKind: "manual", transcript, characters: transcript.length, transcriptTruncated }));
}

test("pages existing local transcripts, advances unread items and amends one claim record per source", async () => {
  const f = fixture(), now = Date.parse("2026-11-24T17:30:00Z"), options = { ...f.options, now };
  await f.collect(async () => xmlResponse(feed(2, 3, 4)));
  for (const n of [2, 3, 4]) addLocalTranscript(f.videos, n, "A" + "𐐀".repeat(199_999), true);
  const result = await readVoices({}, options);
  expect(result).toMatchObject({ unreadCount: 3, omittedItems: 2, weeklyLine: null, textCharacterLimit: 20_000 });
  expect(result.items).toHaveLength(1);
  const item = result.items[0]!;
  expect(item).toMatchObject({ sourceId: `sample-voice:youtube:${id(2)}`, textOffset: 0, transcriptTruncated: true, characters: 399_999 });
  expect(item.text.length).toBeLessThanOrEqual(20_000);
  expect(item.text).not.toMatch(/[\ud800-\udbff]$/);
  expect(item.nextTextOffset).toBe(item.text.length);
  let pages = 1, offset: number | null = item.nextTextOffset, whole = item.text;
  while (offset !== null) {
    const page = (await readVoices({ textOffset: offset }, options)).items[0]!;
    expect(page.sourceId).toBe(item.sourceId);
    expect(page.text).not.toMatch(/^[\udc00-\udfff]/);
    whole += page.text; offset = page.nextTextOffset; pages += 1;
  }
  expect(whole.length).toBe(399_999);
  expect(pages).toBe(20);
  const base = {
    sourceId: item.sourceId, model: "Fixture / made-up model", claims: [{
      claim: "Sample borrowing costs will rise", symbols: ["EXMPL"], evidence: "A fictional refinancing filing", falsifier: "The next facility prices at a smaller spread",
      checkBy: "2027-01-31", touchesHoldings: false, newToDesk: true, theme: "AI debt",
    }],
  };
  expect(await logVoiceClaims(base, options)).toMatchObject({ amended: false, unchanged: false });
  expect(await logVoiceClaims(base, options)).toMatchObject({ amended: false, unchanged: true });
  expect(await readVoices({}, options)).toMatchObject({
    unreadCount: 2, weeklyLine: "The desk logged 1 claim from Sample Analyst, led by “Sample borrowing costs will rise” (1 met the alert criteria).",
  });
  expect(await readVoices({}, { ...options, now: now + 8 * 86_400_000 })).toMatchObject({ weeklyLine: null });
  const revised = { ...base, claims: [] };
  expect(await logVoiceClaims(revised, { ...options, now: now + 1 })).toMatchObject({ amended: true, unchanged: false });
  const journal = join(f.dataDir, "voices", "claims.jsonl");
  expect(statSync(journal).mode & 0o777).toBe(0o600);
  const lines = readFileSync(journal, "utf8").trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({ analysedAt: new Date(now).toISOString(), updatedAt: new Date(now + 1).toISOString(), claims: [] });
  expect(await readVoices({}, { ...options, now: now + 1 })).toMatchObject({ unreadCount: 2, weeklyLine: null });
  await expect(logVoiceClaims({ ...base, sourceId: `sample-voice:youtube:${id(1)}` }, options)).rejects.toThrow("could not be saved");
  await expect(logVoiceClaims({ ...base, claims: [{ ...base.claims[0]!, checkBy: "2027-02-30" }] }, options)).rejects.toThrow("could not be saved");
});

test("reuses eligible X posts without spending or acknowledging the normal X feed", async () => {
  const dataDir = install(mkdtempXBudget(join(tmpdir(), "desk-voices-x-")), [{ ...voice, xHandle: "@fixture_a" }]);
  const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 2, cadenceMinutes: 5 };
  const now = Date.parse("2026-11-24T16:00:00Z");
  let requests = 0;
  const fetch = (async (input: string) => {
    requests++;
    const url = new URL(input);
    if (url.pathname.includes("/by/username/")) return Response.json({ data: { id: "101", username: "fixture_a" } });
    const created_at = new Date(Date.parse(url.searchParams.get("end_time")!) - 1000).toISOString();
    return Response.json({ data: [{ id: "102", text: "Fictional short post", note_post: { text: "Fictional full post", entities: { urls: [] } }, created_at }], meta: { result_count: 1 } });
  }) as unknown as typeof globalThis.fetch;
  expect(await collectX({ dataDir, settings, getToken: () => "fictional-x-fixture", fetch, wallNow: () => now })).toMatchObject({ status: "complete", collected: 1 });
  const before = requests, options = { dataDir, now, xHandles: ["FIXTURE_A"] };
  expect(await readVoices({}, { ...options, xHandles: ["someone_else"] })).toMatchObject({ unreadCount: 0 });
  const { items } = await readVoices({}, options);
  expect(items[0]).toMatchObject({ sourceId: "sample-voice:x:102", text: "Fictional full post", url: "https://x.com/fixture_a/status/102" });
  await logVoiceClaims({ sourceId: items[0]!.sourceId, model: "Fixture / made-up model", claims: [] }, options);
  expect(await readVoices({}, options)).toMatchObject({ unreadCount: 0, items: [], weeklyLine: null });
  expect(await readVoices({ voice: voice.id, includeAnalysed: true }, options)).toMatchObject({ items: [{ analysed: true }] });
  expect(existsSync(join(dataDir, "ideas.jsonl"))).toBe(false);
  expect(requests).toBe(before);
});

test("serves the live voice store from the Sonnet job's draft MCP", async () => {
  const f = fixture();
  await f.collect(async () => xmlResponse(feed(2)));
  addLocalTranscript(f.videos, 2, "Invented local transcript.");
  const draft = join(f.dataDir, "job-drafts", "sample");
  const env = { PATH: process.env.PATH!, HOME: f.dataDir, DESK_DATA_DIR: f.dataDir };
  const prepare = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", draft, "sample-run", "voice-watch"], { env: { TMPDIR: process.env.TMPDIR!, ...env } });
  expect(prepare.exitCode).toBe(0);
  const client = new Client({ name: "voice-fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["ops/job-run.ts", "serve", draft], env: { TMPDIR: process.env.TMPDIR!, ...env }, stderr: "pipe" });
  await client.connect(transport);
  try {
    const read = await client.callTool({ name: "read_voices", arguments: {} });
    expect(read).toMatchObject({ content: [{ type: "text" }] });
    const sourceId = `sample-voice:youtube:${id(2)}`;
    const saved = await client.callTool({ name: "log_voice_claims", arguments: { sourceId, model: "Fixture / made-up model", claims: [] } });
    expect(saved.isError).toBeFalsy();
    expect(await readVoices({}, f.options)).toMatchObject({ unreadCount: 0 });
    expect(existsSync(join(f.dataDir, "voices", "claims.jsonl"))).toBe(true);
  } finally { await client.close(); }
});

test("merges trial and kept grok-x accounts as x-<handle> voices without touching watched-voices.json, and keeps trial voices out of alert summaries", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-voices-grok-"));
  const now = Date.parse("2026-12-16T06:00:00Z");
  ensureGrokXStore(dataDir);
  writeGrokAccounts(dataDir, [
    {
      handle: "Trial_Bear", side: "against", why: "Contrarian", sample: [], addedBy: "discovery",
      startedAt: "2026-12-01T06:00:00.000Z", reviewAt: "2026-12-29T06:00:00.000Z", status: "trial",
    },
    {
      handle: "Kept_Wire", side: "with", why: "Primary facts", sample: [], addedBy: "surfaced",
      startedAt: "2026-11-01T06:00:00.000Z", reviewAt: "2026-11-29T06:00:00.000Z", status: "kept",
    },
    {
      handle: "Dropped_One", side: "with", why: "Dropped", sample: [], addedBy: "discovery",
      startedAt: "2026-11-01T06:00:00.000Z", reviewAt: "2026-11-29T06:00:00.000Z", status: "dropped",
    },
  ]);
  writeGrokXRun(dataDir, {
    version: 1, type: "morning", startedAt: "2026-12-15T05:40:00.000Z", finishedAt: "2026-12-15T05:45:00.000Z",
    seconds: 300, model: "grok-4.7", exit: 0, usage: {}, lookbackHours: 12, handleCount: 2, tickerCount: 1,
    flags: { farside: false, afterClose: false },
    items: [
      { handle: "Trial_Bear", postedAt: "2026-12-15T04:00:00.000Z", link: "https://x.com/Trial_Bear/status/9001", statusId: "9001", quote: "Margins rolling over", tickers: ["EXMPL"], kind: "fact", touches: ["EXMPL"], trial: true, calls: [] },
      { handle: "Kept_Wire", postedAt: "2026-12-15T05:00:00.000Z", link: "https://x.com/Kept_Wire/status/9002", statusId: "9002", quote: "Supply contract extended", tickers: ["EXMPL"], kind: "fact", touches: ["EXMPL"] },
      { handle: "Dropped_One", postedAt: "2026-12-15T05:10:00.000Z", link: "https://x.com/Dropped_One/status/9003", statusId: "9003", quote: "Ignored dropped post", tickers: ["EXMPL"], kind: "fact", touches: ["EXMPL"] },
    ],
    dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0 },
    farside: [],
  });

  const options = { dataDir, xHandles: [], now };
  const first = await readVoices({}, options);
  expect(first.unreadCount).toBe(2);
  expect(first.items[0]).toMatchObject({
    sourceId: "x-trial_bear:x:9001",
    url: "https://x.com/Trial_Bear/status/9001",
    voice: { id: "x-trial_bear", xHandle: "Trial_Bear", trial: true },
  });
  expect(existsSync(join(dataDir, "watched-voices.json"))).toBe(false);

  // Log an alert-shaped claim for the trial voice: saved for review, but NEVER appears in weeklyLine.
  await logVoiceClaims({
    sourceId: "x-trial_bear:x:9001",
    model: "Fixture / model",
    claims: [{
      claim: "Gross margin fell 200 bps", symbols: ["EXMPL"], evidence: "Quarterly filing note 4",
      falsifier: "Next filing shows stable gross margin", checkBy: "2027-02-01", touchesHoldings: true, newToDesk: true,
    }],
  }, options);
  const second = await readVoices({}, options);
  expect(second.unreadCount).toBe(1);
  expect(second.weeklyLine).toBeNull();
  expect(second.items[0]).toMatchObject({
    sourceId: "x-kept_wire:x:9002",
    voice: { id: "x-kept_wire", xHandle: "Kept_Wire" },
  });
  expect("trial" in second.items[0]!.voice).toBe(false);

  // Kept voice claims DO appear in weeklyLine normally.
  await logVoiceClaims({
    sourceId: "x-kept_wire:x:9002",
    model: "Fixture / model",
    claims: [{
      claim: "Supply contract extended through 2028", symbols: ["EXMPL"], evidence: "Company press release",
      falsifier: "Filing shows no extension", checkBy: "2027-02-01", touchesHoldings: true, newToDesk: true,
    }],
  }, options);
  const done = await readVoices({}, options);
  expect(done.unreadCount).toBe(0);
  expect(done.weeklyLine).toContain("@Kept_Wire");
  expect(done.weeklyLine).not.toContain("@Trial_Bear");
  expect(existsSync(join(dataDir, "watched-voices.json"))).toBe(false);
});

test("grok-x voice sources read only runs from the last 35 days and skip noSave test runs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-voices-grok-35d-"));
  const now = Date.parse("2026-12-16T06:00:00Z");
  ensureGrokXStore(dataDir);
  writeGrokAccounts(dataDir, [
    {
      handle: "Window_Wire", side: "against", why: "Window test", sample: [], addedBy: "discovery",
      startedAt: "2026-10-01T06:00:00.000Z", reviewAt: "2026-10-29T06:00:00.000Z", status: "kept",
    },
  ]);
  const makeRun = (startedAt: string, statusId: string, postedAt: string, noSave?: true) => ({
    version: 1 as const, type: "morning" as const, ...(noSave ? { noSave } : {}),
    startedAt, finishedAt: startedAt, seconds: 60, model: "grok-4.7", exit: 0, usage: {}, lookbackHours: 12,
    handleCount: 1, tickerCount: 1, flags: { farside: false, afterClose: false },
    items: [{ handle: "Window_Wire", postedAt, link: `https://x.com/Window_Wire/status/${statusId}`, statusId, quote: `Post ${statusId}`, tickers: ["EXMPL"], kind: "fact" as const, touches: ["EXMPL"] }],
    dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0 },
    farside: [],
  });
  // 36 days old (excluded), 34 days old (included), and 1 day old noSave (excluded).
  writeGrokXRun(dataDir, makeRun("2026-11-10T05:00:00.000Z", "7001", "2026-11-10T04:00:00.000Z"));
  writeGrokXRun(dataDir, makeRun("2026-11-12T07:00:00.000Z", "7002", "2026-11-12T06:30:00.000Z"));
  writeGrokXRun(dataDir, makeRun("2026-12-15T06:00:00.000Z", "7003", "2026-12-15T05:30:00.000Z", true));

  const options = { dataDir, xHandles: [], now };
  // Log the 34-day-old post via logVoiceClaims (proves it is visible), while 36-day-old and noSave posts are rejected.
  await expect(logVoiceClaims({ sourceId: "x-window_wire:x:7001", model: "Fixture / model", claims: [] }, options)).rejects.toThrow("could not be saved");
  await expect(logVoiceClaims({ sourceId: "x-window_wire:x:7003", model: "Fixture / model", claims: [] }, options)).rejects.toThrow("could not be saved");
  expect(await logVoiceClaims({ sourceId: "x-window_wire:x:7002", model: "Fixture / model", claims: [] }, options)).toMatchObject({ sourceId: "x-window_wire:x:7002", amended: false });
  // readVoices with includeAnalysed sees only the 34-day-old post (never 7001 or 7003).
  const all = await readVoices({ voice: "x-window_wire", includeAnalysed: true }, options);
  expect(all.items.map(i => i.sourceId)).toEqual(["x-window_wire:x:7002"]);
  expect(all.omittedItems).toBe(0);
});

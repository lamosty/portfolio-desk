import { collectX, runXArchive } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { importCapturedXOriginal, importCapturedXPage, xBackfillPlanFromRecords, xImagesFromRecords, xPostsFromRecords, xSkipsFromRecords, type XBackfill, type XFeedOptions } from "../src/data/x-feed";
import { fullXTextFields, projectXContext, X_EXPANSIONS, X_PRIMARY_AUTHOR_EXPANSIONS, X_PRIMARY_AUTHOR_FIELDS, X_TIMELINE_FIELDS } from "../src/data/x-feed-media";
import { prepareXRead } from "../src/data/x-feed-read";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";


const now = Date.parse("2025-08-18T12:00:00Z"), day = 86400000, uid = "100";
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 60 };
const iso = (age: number) => new Date(now - age * day).toISOString();
const snowflake = (time: string) => ((BigInt(Date.parse(time)) - 1288834974657n) << 22n).toString();
const post = <T extends object = {}>(age: number, extra: T = {} as T) => ({ id: snowflake(iso(age)), author_id: uid, text: "Synthetic author publication", created_at: iso(age), ...extra });
const window = (primaryAuthorOnly = true, from = 5, to = 2): XBackfill => ({ handles: ["fixture_a"], startTime: iso(from), archive: { id: "fixture-shared-archive", budgetUsd: 2, endTime: iso(to), primaryAuthorOnly } });
const batch = (w = window()) => ({ since: (BigInt(snowflake(w.startTime)) - 1n).toString(), until: snowflake(w.archive!.endTime), start: w.startTime, end: w.archive!.endTime, pages: 0, tokens: [] as string[] });
const reservation = (extra = {}) => ({ id: crypto.randomUUID(), kind: "post", maximum: 40, units: 2000, at: now - 60000, months: ["2025-08"], backfillUserId: uid, archive: { id: "fixture-shared-archive", limitUnits: 20000 }, ...extra });
const settled = (ids: string[], at = now - 60000) => ({ ids, units: ids.length * 50, expectedUnits: ids.length * 50, at });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
async function journal(root: string, events: unknown[] = []) {
  const store = new XFeedStore(root);
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true);
    const records = store.load(() => {}, false);
    for (const event of events) records.push(store.append(event, () => {}));
    return records;
  } finally { await store.close(); }
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-primary-author-")), lookup = crypto.randomUUID();
  await journal(root, [
    { type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, at: now - 60000, months: ["2025-08"] } },
    { type: "response", reservationId: lookup, settled: { ids: [uid], units: 100, expectedUnits: 100, at: now - 60000 }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } },
  ]);
  let tick = 0;
  const urls: URL[] = [];
  const run = (backfill: XBackfill, wire: (url: URL, init?: RequestInit) => Response, extra: Partial<XFeedOptions> = {}) => {
    const options: XFeedOptions = { dataDir: root, settings, backfill, wallNow: () => now + ++tick * 2000,
      getToken: () => "synthetic-primary-author-credential", fetch: (async (input: any, init?: RequestInit) => {
        const url = new URL(input); urls.push(url);
        if (url.hostname === "console.x.com") return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } });
        if (!["api.x.com", "pbs.twimg.com"].includes(url.hostname)) throw Error("Unexpected fixture endpoint.");
        return wire(url, init);
      }) as typeof fetch, ...extra };
    return collectX(options);
  };
  const plan = async (w: XBackfill) => xBackfillPlanFromRecords(await journal(root), settings, w, now);
  return { root, run, plan, urls, clean: () => rmSync(root, { recursive: true, force: true }) };
}
const empty = () => Response.json({ data: [], meta: { result_count: 0 } });
const noRead = () => { throw Error("Unexpected content request."); };

test("filtered coverage and legacy completion cannot certify full coverage or clear ordinary pending work", async () => {
  const f = await fixture(), w = window(), ordinary = batch(w), saved = post(3);
  try {
    await journal(f.root, [{ type: "batch", userId: uid, pending: { ...ordinary, next: "ordinary-only", pages: 1, tokens: ["ordinary-only"] } }]);
    expect(await f.run(w, url => {
      expect(url.searchParams.get("query")).toBe("from:fixture_a -is:retweet -is:reply");
      expect(url.searchParams.get("expansions")).toBe(X_PRIMARY_AUTHOR_EXPANSIONS);
      expect(url.searchParams.get("post.fields")).toBe(X_PRIMARY_AUTHOR_FIELDS);
      expect(url.searchParams.has("next_token")).toBe(false);
      return Response.json({ data: [saved], meta: { result_count: 1 } });
    })).toMatchObject({ status: "complete", collected: 1, archiveUnits: 50 });
    const records = await journal(f.root), events = records.map(r => r.event as any);
    expect(events.filter(e => e.type === "primary-author-batch")).toHaveLength(1);
    expect(events.filter(e => e.type === "primary-author-response" && e.timeline.coverage)).toHaveLength(1);
    expect(events.some(e => e.historyCovered)).toBe(false);
    expect((await f.plan(w)).accounts[0]!.uncoveredIntervals).toBe(0);
    expect((await f.plan(window(false))).accounts[0]!.uncoveredIntervals).toBe(2);
    expect((await f.plan({ handles: w.handles, startTime: w.startTime })).accounts[0]!.blocked).toBe("ordinary_catchup_pending");
    expect(await f.run(w, noRead)).toMatchObject({ status: "complete", requests: 0, collected: 0, archiveUnits: 50 });
    // Replay the exact ordinary cursor: filtered execution did not replace it.
    expect(await collectX({ dataDir: f.root, settings, wallNow: () => now + 500000, getToken: () => "synthetic-default-credential", requestLimit: 1,
      fetch: (async (input: any) => { const url = new URL(input); expect(url.searchParams.get("pagination_token")).toBe("ordinary-only"); return empty(); }) as typeof fetch })).toMatchObject({ status: "complete", requests: 1 });
    // A completed filtered timeline with no explicit range also cannot enter the
    // old non-complete history fallback. Ordinary pending work is now complete.
    const stripped = records.map(r => structuredClone(r));
    for (const r of stripped) if ((r.event as any).type === "primary-author-response") delete (r.event as any).timeline.coverage;
    const plan = xBackfillPlanFromRecords(stripped.filter(r => !((r.event as any).type === "batch" && !(r.event as any).backfill)), settings, { handles: w.handles, startTime: w.startTime }, now);
    expect(plan.accounts[0]!.uncoveredIntervals).toBe(2);
  } finally { f.clean(); }
});

test("ordinary and filtered cursors resume independently and coverage shares only paid IDs", async () => {
  const f = await fixture(), w = window();
  try {
    for (const primary of [false, true]) {
      expect(await f.run(window(primary), url => {
        expect(url.searchParams.has("next_token")).toBe(false);
        return Response.json({ meta: { result_count: 0, next_token: primary ? "filtered-cursor" : "full-cursor" } });
      }, { requestLimit: 1 })).toMatchObject({ status: "bounded", requests: 1, collected: 0 });
    }
    expect(await f.run(w, url => { expect(url.searchParams.get("next_token")).toBe("filtered-cursor"); return empty(); })).toMatchObject({ status: "complete", requests: 1 });
    expect((await f.plan(window(false))).accounts[0]!.uncoveredIntervals).toBe(1);
    expect(await f.run(window(false), url => { expect(url.searchParams.get("next_token")).toBe("full-cursor"); expect(url.searchParams.get("expansions")).toBe(X_EXPANSIONS); return empty(); })).toMatchObject({ status: "complete", requests: 1 });
    expect(await f.run(w, noRead)).toMatchObject({ requests: 0 });
  } finally { f.clean(); }
});

test("both lanes share the existing allowance across calls and never acquire a known primary twice", async () => {
  const f = await fixture(), saved = post(3), w = window();
  try {
    w.archive!.budgetUsd = .25;
    expect(await f.run(w, () => Response.json({ data: [saved], meta: { result_count: 1 } }))).toMatchObject({ status: "complete", archiveUnits: 50 });
    const full = { ...window(false), archive: { ...window(false).archive!, budgetUsd: .25 } };
    expect(await f.run(full, noRead)).toMatchObject({ status: "budget", requests: 0, archiveUnits: 50 });
    await expect(f.run(window(), noRead)).rejects.toThrow("Archive allowance changed");
    // The existing bounded runner carries the switch through every durable round.
    const g = await fixture();
    try {
      const known = post(3), r = reservation();
      await journal(g.root, [{ type: "batch", userId: uid, backfill: true, pending: batch() }, { type: "reserve", reservation: r },
        { type: "response", reservationId: r.id, settled: settled([known.id]), timeline: { userId: uid, backfill: true, posts: [{ source: "x", poster: "fixture_a", userId: uid, retrievedAt: iso(0), post: known }] } }]);
      const requested: string[] = [], fresh = post(4), options: XFeedOptions = { dataDir: g.root, settings, backfill: window(), wallNow: () => now + 200000, getToken: () => "synthetic-runner-credential",
        fetch: (async (input: any) => { const url = new URL(input); if (url.hostname === "console.x.com") return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } });
          const lo = BigInt(url.searchParams.get("since_id")!), hi = BigInt(url.searchParams.get("until_id")!);
          expect(lo < BigInt(known.id) && BigInt(known.id) < hi).toBe(false);
          const rows = lo < BigInt(fresh.id) && BigInt(fresh.id) < hi ? [fresh] : [];
          for (const p of rows) { expect(requested).not.toContain(p.id); requested.push(p.id); }
          return Response.json({ data: rows, meta: { result_count: rows.length } }); }) as typeof fetch };
      expect(await runXArchive(options, 4)).toMatchObject({ status: "complete", requests: 2, collected: 1, archiveUnits: 100 });
      expect(await runXArchive(options, 4)).toMatchObject({ status: "complete", requests: 0, collected: 0, archiveUnits: 100 });
    } finally { g.clean(); }
  } finally { f.clean(); }
});

test("switching lanes cannot waive holds; only ordinary new empty-cycle receipts prove disjoint work", async () => {
  for (const primary of [false, true]) {
    const f = await fixture(), w = window(primary);
    try {
      expect(await f.run(w, () => Response.json({ meta: { result_count: 0, next_token: "cycle" } }))).toMatchObject({ status: primary ? "unavailable" : "partial", requests: 2, uncertainUnits: primary ? 2500 : 5000, archiveUnits: primary ? 2500 : 5000 });
      const before = await journal(f.root);
      const heldId = (before.findLast(r => (r.event as any).type === "reserve")!.event as any).reservation.id;
      expect(before.some(r => (r.event as any).type === "media-observed" && (r.event as any).reservationId === heldId)).toBe(!primary);
      for (const mode of [false, true]) {
        expect((await f.plan(window(mode))).accounts[0]!.blocked).toBe("unreconciled_paid_response");
        expect(await f.run(window(mode), noRead)).toMatchObject({ status: "partial", requests: 0, uncertainUnits: primary ? 2500 : 5000, archiveUnits: primary ? 2500 : 5000 });
      }
      expect(await f.run(window(!primary, 9, 7), primary ? noRead : empty)).toMatchObject({ status: primary ? "partial" : "complete", requests: primary ? 0 : 1, uncertainUnits: primary ? 2500 : 5000, archiveUnits: primary ? 2500 : 5000 });
      expect((await f.plan(w)).accounts[0]!.blocked).toBe("unreconciled_paid_response");
      expect((await journal(f.root)).slice(0, before.length)).toEqual(before);
    } finally { f.clean(); }
  }
});

test("unexpected replies, reposts, included posts and foreign or missing authors retain a hold without filtered coverage", async () => {
  for (const extra of [{ referenced_posts: [{ id: "101", type: "replied_to" }] }, { referenced_tweets: [{ id: "101", type: "retweeted" }] }, { in_reply_to_user_id: "101" }, { author_id: "101" }, { author_id: undefined },
    { referenced_posts: [{ id: "101", type: "quoted" }], unexpectedIncludes: true }]) {
    const f = await fixture();
    try {
      const { unexpectedIncludes, ...fields } = extra as any, row = post(3, fields);
      const body = { data: [row], meta: { result_count: 1 }, ...(unexpectedIncludes ? { includes: { posts: [{ id: "101", text: "External quote", created_at: iso(3) }] } } : {}) };
      expect(await f.run(window(), () => Response.json(body))).toMatchObject({ status: "unavailable", collected: 0, uncertainUnits: 2500, archiveUnits: 2500 });
      const records = await journal(f.root);
      expect(records.some(r => (r.event as any).type === "primary-author-response")).toBe(false);
      expect(records.some(r => (r.event as any).type === "media-observed")).toBe(false);
      expect(await f.run(window(), noRead)).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2500 });
    } finally { f.clean(); }
  }
});

test("own articles, polls and original images survive projection; missing external context never triggers paid hydration", async () => {
  const f = await fixture(), w = window(), external = post(3.5, { author_id: "200", article: { plain_text: "External article", cover_media: "3_999" } });
  try {
    await importCapturedXPage({ dataDir: f.root, settings, handle: "fixture_a", raw: JSON.stringify({ data: [post(4, { referenced_posts: [{ id: external.id, type: "quoted" }] })], includes: { posts: [external] }, meta: { result_count: 1, next_token: "older-source" } }), retrievedAt: iso(0), startTime: w.startTime, endTime: w.archive!.endTime, archiveId: "fixture-retained-source", budgetUsd: 1, images: [] });
    const own = post(3, { text: "Article sharing caption", article: { plain_text: "Own complete article body", cover_media: "3_123", media_entities: ["3_124"] }, attachments: { media_keys: ["3_123"], poll_ids: ["500"] }, referenced_tweets: [{ id: "800", type: "quoted" }] });
    let searches = 0, downloads = 0;
    expect(await f.run(w, (url, init) => {
      if (url.hostname === "pbs.twimg.com") { downloads++; expect(url.searchParams.get("name")).toBe("orig"); expect(new Headers(init?.headers).has("authorization")).toBe(false); return new Response(png); }
      expect(url.pathname).toBe("/2/tweets/search/all"); searches++;
      const lo = BigInt(url.searchParams.get("since_id")!), hi = BigInt(url.searchParams.get("until_id")!);
      const rows = lo < BigInt(own.id) && BigInt(own.id) < hi ? [own] : [];
      return Response.json({ data: rows, ...(rows.length ? { includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png?name=small" }], polls: [{ id: "500", options: [{ position: 1, label: "Up", votes: 1 }, { position: 2, label: "Down", votes: 0 }], voting_status: "closed", duration_minutes: 5, end_datetime: iso(2.9) }] } } : {}), meta: { result_count: rows.length } });
    })).toMatchObject({ status: "complete", requests: 2, collected: 1, archiveUnits: 150, mediaUnavailable: 1 });
    expect(searches).toBe(2); expect(downloads).toBe(1);
    const records = await journal(f.root), retained = xPostsFromRecords(records).find(p => p.post.id === own.id)!;
    expect(retained.post).toEqual(own);
    expect(fullXTextFields(retained.post)).toEqual({ text: own.article.plain_text, articlePostText: own.text });
    const projected = projectXContext(retained.post, retained.includes, retained.images);
    expect(projected.missingReferencedIds).toEqual(["800"]);
    expect(projected.media!.find(m => m.mediaKey === "3_124")).toMatchObject({ status: "unavailable", reason: "missing_media_ref" });
    expect(projected.polls![0]!.raw.id).toBe("500");
    const image = xImagesFromRecords(records).find(r => r.mediaKey === "3_123")!;
    expect(image.status).toBe("saved"); expect(readFileSync(join(f.root, image.file!))).toEqual(png);
    // The existing audited rendition seam accepts the new source type without
    // rewriting the earlier capture or its source-qualified image arguments.
    expect(await importCapturedXOriginal({ dataDir: f.root, sourceSequence: image.sourceSequence, sourceDigest: image.sourceDigest, mediaKey: image.mediaKey, priorImageId: image.imageId!, requestedUrl: "https://pbs.twimg.com/media/own.png?name=orig", bytes: Buffer.concat([png, Buffer.from("original rendition")]), now: now + 2000000 })).toHaveProperty("imageId");
    const withOriginal = await journal(f.root), current = xPostsFromRecords(withOriginal).find(p => p.post.id === own.id)!;
    expect(current.images!.find(r => r.mediaKey === "3_123")!.imageId).not.toBe(image.imageId);
    expect(xPostsFromRecords(withOriginal, image.sourceSequence).find(p => p.post.id === own.id)!.images!.find(r => r.mediaKey === "3_123")!.imageId).toBe(image.imageId);
    expect(records.some(r => (r.event as any).type === "reference-response")).toBe(false);
    expect(await f.run(w, noRead)).toMatchObject({ status: "complete", requests: 0, mediaUnavailable: 1 });
  } finally { f.clean(); }
});

test("shared read paths expose new author records and source-bound images without network or acknowledgements", async () => {
  const f = await fixture(); let client: Client | undefined;
  try {
    expect(await f.run(window(), url => url.hostname === "pbs.twimg.com" ? new Response(png) : Response.json({ data: [post(3, { attachments: { media_keys: ["3_123"] } })], includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png" }] }, meta: { result_count: 1 } }))).toMatchObject({ status: "complete" });
    mkdirSync(join(f.root, "notes")); writeFileSync(join(f.root, "desk.config.json"), JSON.stringify({ xFeed: settings, marketdata: { dailyBudget: 0 } }));
    expect(await prepareXRead(f.root, new AbortController().signal)).toMatchObject({ totalPosts: 1, afterOffset: 0 });
    const transport = new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/x-feed-probe.ts", "mcp", f.root], cwd: resolve(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH! }, stderr: "pipe" });
    client = new Client({ name: "primary-author-fixture", version: "1" }); await client.connect(transport);
    const read = await client.callTool({ name: "read_x_feed", arguments: {} }), data = JSON.parse((read.content as any)[0].text);
    expect(data.posts).toHaveLength(1); expect(data.acknowledgement).toBe("none");
    const image = data.posts[0].media[0], boundary = data.sourceBoundary;
    expect((await client.callTool({ name: "read_x_image", arguments: { imageId: image.imageId, mediaKey: image.mediaKey, sourceSequence: image.sourceSequence, ...boundary } })).isError).toBeFalsy();
    expect((await client.callTool({ name: "read_x_image", arguments: { imageId: image.imageId, mediaKey: image.mediaKey, sourceSequence: image.sourceSequence - 1, ...boundary } })).isError).toBe(true);
    expect(existsSync(join(f.root, "idea-journal.jsonl"))).toBe(false);
    const unknown = [...await journal(f.root), { version: 1, sequence: 100, previous: "", digest: "", event: { type: "future-unknown-lane" } }] as XRecord[];
    for (const project of [xPostsFromRecords, xImagesFromRecords, xSkipsFromRecords]) expect(() => project(unknown)).toThrow("not supported");
  } finally { await client?.close(); f.clean(); }
});

test("permanent author retention and default expiry preserve new source associations and shared bytes", async () => {
  const f = await fixture();
  try {
    await f.run(window(), url => url.hostname === "pbs.twimg.com" ? new Response(png) : Response.json({ data: [post(3, { attachments: { media_keys: ["3_123"] } })], includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png" }] }, meta: { result_count: 1 } }));
    const before = await journal(f.root), image = xImagesFromRecords(before)[0]!;
    const maintenance = { dataDir: f.root, settings: { ...settings, handles: [], listId: "900", permanentImageRetentionHandles: ["fixture_a"] }, wallNow: () => now + 46 * day, getToken: () => "synthetic-maintenance-credential", fetch: (async () => { throw Error("Retention must not fetch."); }) as unknown as typeof fetch };
    const r = reservation({ kind: "user", maximum: 5, units: 500, backfillUserId: undefined, archive: undefined, at: now + 46 * day, months: ["2025-10"] });
    await journal(f.root, [{ type: "list-start", pending: { id: "900", startedAt: r.at, users: [], pages: 0, tokens: [] } }, { type: "reserve", reservation: r }, { type: "response", reservationId: r.id, settled: settled([], r.at), list: { complete: { id: "900", at: r.at, users: [] } } }]);
    expect(await collectX(maintenance)).toMatchObject({ status: "complete", requests: 0, expiredImages: 0, prunedFiles: 0 });
    expect(xImagesFromRecords(await journal(f.root))[0]!.status).toBe("saved");
    expect(await collectX({ ...maintenance, settings: { ...maintenance.settings, permanentImageRetentionHandles: [] }, wallNow: () => now + 46 * day + 3600001 })).toMatchObject({ status: "complete", expiredImages: 1, prunedFiles: 1 });
    expect(xImagesFromRecords(await journal(f.root))[0]!.status).toBe("expired"); expect(existsSync(join(f.root, image.file!))).toBe(false);
    expect((await journal(f.root)).slice(0, before.length)).toEqual(before);
  } finally { f.clean(); }
});

test("filtered positive-page media lifecycle leaves new malformed cursors held without disjoint proof", async () => {
  const f = await fixture(); let searches = 0;
  try {
    expect(await f.run(window(), url => {
      if (url.hostname === "pbs.twimg.com") return new Response(png);
      const rows = searches++ === 0 ? [post(3, { attachments: { media_keys: ["3_123"] } })] : [];
      return Response.json({ data: rows, ...(rows.length ? { includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png" }] } } : {}), meta: { result_count: rows.length, next_token: "cycle" } });
    })).toMatchObject({ status: "unavailable", requests: 2, collected: 1, archiveUnits: 2600, uncertainUnits: 2500 });
    const before = await journal(f.root);
    const heldId = (before.findLast(r => (r.event as any).type === "reserve")!.event as any).reservation.id;
    expect(before.some(r => (r.event as any).type === "media-observed" && (r.event as any).reservationId === heldId)).toBe(false);
    expect(await f.run(window(true, 9, 7), noRead)).toMatchObject({ status: "partial", requests: 0, archiveUnits: 2600, uncertainUnits: 2500 });
    for (const primary of [false, true]) expect(await f.run(window(primary, 2.8, 2.2), noRead)).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2500 });
    expect((await journal(f.root)).slice(0, before.length)).toEqual(before);
  } finally { f.clean(); }
});

test("already-retained legacy filtered empty-cycle evidence still permits only disjoint windows", async () => {
  const f = await fixture(), r = reservation({ primaryAuthorOnly: true });
  try {
    await journal(f.root, [
      { type: "primary-author-batch", userId: uid, pending: { ...batch(), next: "cycle", pages: 1, tokens: ["cycle"] } },
      { type: "reserve", reservation: r },
      { type: "media-observed", reservationId: r.id, count: 0, polls: 0, at: r.at, rawResponse: { meta: { result_count: 0, next_token: "cycle" } } },
    ]);
    const before = await journal(f.root);
    expect(await f.run(window(true, 9, 7), empty)).toMatchObject({ status: "complete", requests: 1, archiveUnits: 2000, uncertainUnits: 2000 });
    expect(await f.run(window(false, 12, 10), empty)).toMatchObject({ status: "complete", requests: 1, archiveUnits: 2000, uncertainUnits: 2000 });
    for (const primary of [false, true]) expect(await f.run(window(primary, 2.8, 2.2), noRead)).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2000 });
    expect((await journal(f.root)).slice(0, before.length)).toEqual(before);
  } finally { f.clean(); }
});

test("saved filtered source receipts cannot authorize pruning shared bytes while any source is fresh", async () => {
  const f = await fixture();
  try {
    await f.run(window(), url => url.hostname === "pbs.twimg.com" ? new Response(png) : Response.json({ data: [post(3, { attachments: { media_keys: ["3_123"] } })], includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png" }] }, meta: { result_count: 1 } }));
    const records = await journal(f.root), ref = xImagesFromRecords(records)[0]!, save = records.find(r => (r.event as any).type === "image-update")!, original = records[ref.sourceSequence - 1]!;
    const store = new XFeedStore(f.root), freshAt = now + 45 * day, r = reservation({ primaryAuthorOnly: true, at: freshAt, months: [new Date(freshAt).toISOString().slice(0, 7)] });
    try {
      expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {}, false);
      const append = (e: unknown) => store.append(e, () => {});
      append({ type: "primary-author-batch", userId: uid, pending: batch() }); append({ type: "reserve", reservation: r });
      const second = append({ type: "primary-author-response", reservationId: r.id, settled: settled([post(3.5).id], freshAt), timeline: { userId: uid, backfill: true, includes: { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/own.png" }] }, images: [{ ...ref, savedAt: freshAt }], posts: [{ source: "x", poster: "fixture_a", userId: uid, retrievedAt: new Date(freshAt).toISOString(), post: post(3.5, { attachments: { media_keys: ["3_123"] } }) }] } });
      append({ type: "image-expired", sourceSequence: original.sequence, sourceDigest: original.digest, keys: [{ mediaKey: ref.mediaKey, imageId: ref.imageId, savedSequence: save.sequence }], at: now + 46 * day });
      const name = ref.file!.split("/").at(-1)!;
      expect(() => store.pruneMedia(name, save, now + 46 * day, () => {})).toThrow();
      expect(existsSync(join(f.root, ref.file!))).toBe(true);
      append({ type: "image-expired", sourceSequence: second.sequence, sourceDigest: second.digest, keys: [{ mediaKey: ref.mediaKey, imageId: ref.imageId, savedSequence: second.sequence }], at: now + 91 * day });
      expect(store.pruneMedia(name, second, now + 91 * day, () => {})).toBe(true);
    } finally { await store.close(); }
    expect(xImagesFromRecords(await journal(f.root)).every(r => r.status === "expired")).toBe(true);
  } finally { f.clean(); }
});

test("replay keeps filtered response validation and rejects an unassociated or ordinary-lane receipt", async () => {
  const f = await fixture();
  try {
    await f.run(window(), () => Response.json({ data: [post(3)], meta: { result_count: 1 } }));
    const records = await journal(f.root);
    for (const change of [
      (e: any) => { e.timeline.posts[0].post.referenced_posts = [{ type: "replied_to", id: "101" }]; },
      (e: any) => { e.timeline.includes = { posts: [post(4)] }; },
      (e: any) => { e.timeline.since = "101"; },
      (e: any) => { delete e.timeline.backfill; },
      (e: any) => { e.settled.ids.push("101"); e.settled.units += 50; },
      (e: any) => { e.timeline.userId = "101"; },
      (e: any) => { e.type = "response"; },
    ]) {
      const modified = structuredClone(records), event = modified.find(r => (r.event as any).type === "primary-author-response")!.event;
      change(event); expect(() => xPostsFromRecords(modified)).toThrow();
    }
  } finally { f.clean(); }
});

test("ordinary captured-page repair cannot promote a held filtered response to full coverage", async () => {
  const f = await fixture(), w = window(), reply = post(3, { referenced_posts: [{ id: "101", type: "replied_to" }] });
  const raw = JSON.stringify({ data: [reply], meta: { result_count: 1 } });
  try {
    await journal(f.root, [{ type: "batch", userId: uid, backfill: true, pending: batch(w) }]);
    expect(await f.run(w, () => new Response(raw))).toMatchObject({ status: "unavailable", requests: 1, uncertainUnits: 2500 });
    const before = await journal(f.root);
    await expect(importCapturedXPage({ dataDir: f.root, settings, handle: "fixture_a", raw, retrievedAt: iso(0), startTime: w.startTime, endTime: w.archive!.endTime, archiveId: w.archive!.id, budgetUsd: 1, images: [] })).rejects.toThrow();
    expect(await journal(f.root)).toEqual(before);
    expect((await f.plan(window(false))).accounts[0]!.blocked).toBe("unreconciled_paid_response");
  } finally { f.clean(); }
});

test("ambiguous request-to-lane association cannot use the disjoint uncertain-window exception", async () => {
  for (const primaryBatch of [false, true]) {
    const f = await fixture(), r = reservation(primaryBatch ? {} : { primaryAuthorOnly: true }), pending = { ...batch(), next: "cycle", pages: 1, tokens: ["cycle"] };
    try {
      await journal(f.root, [primaryBatch ? { type: "primary-author-batch", userId: uid, pending } : { type: "batch", userId: uid, backfill: true, pending },
        { type: "reserve", reservation: r }, { type: "media-observed", reservationId: r.id, count: 0, at: r.at, rawResponse: { meta: { result_count: 0, next_token: "cycle" } } }]);
      const before = await journal(f.root);
      for (const primary of [false, true]) expect(await f.run(window(primary, 9, 7), noRead)).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2000, archiveUnits: 2000 });
      expect((await journal(f.root)).slice(0, before.length)).toEqual(before);
    } finally { f.clean(); }
  }
});

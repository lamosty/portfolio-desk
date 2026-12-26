import { collectX, countArchive, runArchiveRead, saveArchiveExport } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test, setDefaultTimeout } from "bun:test";
import {readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivePlan, archiveSettings, archiveWindows, exportArchivePosts, loadArchiveRecords, parseArchiveReadArgs, type ArchiveRead } from "../scripts/archive-x";

import { xArchiveAllowanceFromRecords, xBackfillPlanFromRecords, xAuthorPosts } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";
import { seedArchiveStore } from "../scripts/archive-x-store";

// These cases persist several journal and lock transitions on the shared test host.
setDefaultTimeout(30_000);

const now = Date.parse("2026-10-22T12:00:00Z"), uid = "12345";
const tariff = { defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 }, requestTypePricing: { CountsAll: .01 } };
const pricing = { status: 200, retrievedAt: "2026-10-22T10:10:39Z", body: tariff };
const sf = (date: string) => ((BigInt(Date.parse(date)) - 1288834974657n) << 22n).toString();
const post = (date: string, extra = {}) => ({ id: sf(date), text: "the top is in", author_id: uid, created_at: date, ...extra });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-full-archive-")), store = new XFeedStore(root), id = crypto.randomUUID();
  try {
    await store.lock(new AbortController().signal); store.load(() => {});
    store.append({ type: "reserve", reservation: { id, kind: "user", maximum: 1, units: 100, at: now - 60000, months: ["2026-10"] } }, () => {});
    store.append({ type: "response", reservationId: id, settled: { ids: [uid], units: 100, expectedUnits: 100, at: now - 60000 }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } }, () => {});
  } finally { await store.close(); }
  const read: ArchiveRead = { handle: "fixture_a", start: "2024-01-01T00:00:00Z", end: "2024-04-01T00:00:00Z", archiveId: "fixture-full-archive", maxSpendUsd: 10, exportFile: join(root, "proof/posts.jsonl") };
  let tick = 0;
  return { root, read, options: { dataDir: root, wallNow: () => now + ++tick * 2000, getToken: () => "synthetic-test-credential-only" }, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("historical planner and archive-only handles produce adjacent 60-day windows and refuse over $10", async () => {
  const f = await fixture();
  try {
    const windows = archiveWindows(f.read, now);
    expect(windows).toHaveLength(4);
    expect(windows[0]!.archive!.endTime).toBe(windows[2]!.startTime);
    const records = await loadArchiveRecords(f.root), plan = archivePlan(records, f.read, pricing, now);
    expect(plan).toMatchObject({ estimateAvailable: false, estimatedPosts: null, estimatedCostUsd: null });
    expect(plan.estimateUnavailableReason).toContain("No valid saved count basis");
    expect(plan.windows.map(w => w.lane)).toEqual(["originals", "self-replies", "originals", "self-replies"]);
    expect(plan.paidRequestsMade).toBe(0);
    expect(plan.queries).toEqual(["from:fixture_a -is:retweet -is:reply", "from:fixture_a to:fixture_a -is:retweet"]);
    expect(() => archiveWindows({ ...f.read, maxSpendUsd: 10.01 }, now)).toThrow();
    expect(() => xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), { ...windows[0]!, startTime: "2023-01-01T00:00:00Z" }, now)).toThrow();
    expect(() => parseArchiveReadArgs(["--execute", "--dry-run"])).toThrow();
    expect(() => archivePlan(records, { ...f.read, handle: "not_saved" }, pricing, now)).toThrow("saved author");
  } finally { f.clean(); }
});

for (const status of [401,403,429]) test(`known count refusal ${status} is recorded, released and requires deliberate recovery`, async () => {
  const f = await fixture(); let calls = 0, refuse = true;
  try {
    const wire = (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      calls++; if (refuse) return Response.json({ title: "Provider refused", detail: "See https://example.test/private; Bearer fixture-other" }, { status });
      return Response.json({ data: [], meta: { total_tweet_count: 0 } });
    }) as typeof fetch;
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, () => {});
    expect(result).toMatchObject({ status: "count_refused", httpStatus: status, spentUsd: 0 });
    expect(await countArchive(f.read, { ...f.options, fetch: wire })).toMatchObject({ status: "count_refused", httpStatus: status });
    expect(calls).toBe(1);
    let records = await loadArchiveRecords(f.root);
    const refusal = records.map(r => r.event as any).find(e => e.type === "archive-count-refused");
    expect(refusal).toMatchObject({ status, errorBody: { phase: "provider" } });
    expect(JSON.stringify(refusal)).not.toMatch(/example\.test|fixture-other/);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(0);
    refuse = false;
    expect(await countArchive({ ...f.read, recoverCountRefusals: true }, { ...f.options, fetch: wire })).toHaveLength(2);
    expect(calls).toBe(3);
    records = await loadArchiveRecords(f.root);
    expect(records.filter(r => (r.event as any).type === "archive-count-recovery")).toHaveLength(1);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(.02);
  } finally { f.clean(); }
});

test("archive estimates require this handle's own frozen-range counts, not another author's posting rate", async () => {
  const f = await fixture();
  try {
    const lookupId = crypto.randomUUID(), store = new XFeedStore(f.root);
    try {
      await store.lock(new AbortController().signal); store.load(() => {});
      store.append({ type: "reserve", reservation: { id: lookupId, kind: "user", maximum: 1, units: 100, at: now - 50000, months: ["2026-10"] } }, () => {});
      store.append({ type: "response", reservationId: lookupId, settled: { at: now - 50000, ids: ["777"], units: 100, expectedUnits: 100 }, resolved: { requested: "fixture_b", user: { id: "777", username: "fixture_b" } } }, () => {});
    } finally { await store.close(); }
    const wire = (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      const query = url.searchParams.get("query")!, n = query.startsWith("from:fixture_b ") ? query.includes(" to:") ? 4 : 2 : query.includes(" to:") ? 20 : 10;
      return Response.json({ data: [{ start: f.read.start, end: f.read.end, tweet_count: n }], meta: { total_tweet_count: n } });
    }) as typeof fetch;
    await countArchive(f.read, { ...f.options, fetch: wire });
    const other = { ...f.read, handle: "fixture_b" };
    expect(archivePlan(await loadArchiveRecords(f.root), other, pricing, now).estimateAvailable).toBe(false);
    expect(archivePlan(await loadArchiveRecords(f.root), f.read, pricing, now)).toMatchObject({ estimateAvailable: true, estimatedPosts: 30, estimatedCostUsd: .75 });
    await countArchive(other, { ...f.options, fetch: wire });
    expect(archivePlan(await loadArchiveRecords(f.root), other, pricing, now)).toMatchObject({ estimateAvailable: true, estimatedPosts: 6, estimatedCostUsd: .15 });
    expect(archivePlan(await loadArchiveRecords(f.root), { ...other, end: "2024-04-02T00:00:00Z" }, pricing, now).estimateAvailable).toBe(false);
    const args = ["--handle", "fixture_a", "--start", f.read.start, "--end", f.read.end, "--archive-id", f.read.archiveId, "--max-spend-usd", "10"];
    expect(() => parseArchiveReadArgs(args)).toThrow("required");
    expect(parseArchiveReadArgs([...args, "--pricing", "tariff.json", "--export", "posts.jsonl", "--recover-count-refusals"]).read.recoverCountRefusals).toBe(true);
  } finally { f.clean(); }
});

test("two mocked queries resume saved pages, retain long bodies and quote boundaries, and copy actual own images", async () => {
  const f = await fixture();
  const a = post("2024-01-10T00:00:00Z", { note_post: { text: "Full original without a bitcoin keyword" }, referenced_tweets: [{ type: "quoted", id: "9876543" }], attachments: { media_keys: ["3_777"] } });
  const b = post("2024-03-10T00:00:00Z", { text: "Own article caption", article: { plain_text: "Own complete article body" } });
  const c = post("2024-03-11T00:00:00Z", { in_reply_to_user_id: uid, referenced_posts: [{ type: "replied_to", id: b.id }] });
  const bought: string[] = []; let countCalls = 0;
  const wire = (async (input: any, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "console.x.com") { expect(new Headers(init?.headers).has("authorization")).toBe(false); return Response.json(tariff); }
    if (url.hostname === "pbs.twimg.com") { expect(new Headers(init?.headers).has("authorization")).toBe(false); return new Response(png, { headers: { "content-type": "image/png" } }); }
    if (url.pathname === "/2/tweets/counts/all") {
      countCalls++; const count = url.searchParams.get("query")!.includes(" to:") ? 1 : 2;
      return Response.json({ data: [{ start: f.read.start, end: f.read.end, post_count: count }], meta: { total_post_count: count } });
    }
    expect(url.pathname).toBe("/2/tweets/search/all");
    const query = url.searchParams.get("query")!;
    expect(url.searchParams.has("tweet.fields")).toBe(false);
    for (const field of ["referenced_tweets", "in_reply_to_user_id", "conversation_id"]) expect(url.searchParams.get("post.fields")!.split(",")).toContain(field);
    if (query.includes(" to:")) expect(url.searchParams.get("post.fields")).toContain("in_reply_to_user_id");
    expect(query.includes("bitcoin")).toBe(false);
    expect(url.searchParams.get("expansions")).not.toContain("referenced");
    const rows = (query.includes(" to:") ? [c] : [a, b]).filter(p => BigInt(p.id) > BigInt(url.searchParams.get("since_id")!) && BigInt(p.id) < BigInt(url.searchParams.get("until_id")!));
    for (const p of rows) { expect(bought).not.toContain(p.id); bought.push(p.id); }
    return Response.json({ data: rows, meta: { result_count: rows.length }, ...(rows.includes(a) ? { includes: { media: [{ media_key: "3_777", type: "photo", url: "https://pbs.twimg.com/media/test.png" }] } } : {}) });
  }) as typeof fetch;
  try {
    // Simulate stopping after a committed first window; the invocation below
    // must neither count nor buy that page again on its next restart.
    expect(await collectX({ ...f.options, settings: archiveSettings(f.read.handle), backfill: archiveWindows(f.read, now)[0], fetch: wire })).toMatchObject({ status: "complete", collected: 1 });
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, () => {})).toMatchObject({ status: "complete", completedWindows: 4, exportedPosts: 3, spentUsd: .04, images: 1, purchasedOriginals: 2, purchasedThreadContinuations: 1 });
    expect(countCalls).toBe(2);
    const output = readFileSync(f.read.exportFile, "utf8").trim().split("\n").map(s => JSON.parse(s));
    expect(output[0].text).toBe("Full original without a bitcoin keyword");
    expect(output[1]).toMatchObject({ text: "Own complete article body", articlePostText: "Own article caption", referenceIdsStatus: "unavailable" });
    expect(output[0].quoted[0]).toMatchObject({ authorId: null, text: null, status: "missing" });
    expect(readFileSync(output[0].media[0].file).equals(png)).toBe(true);
    expect(output[2]).toMatchObject({ threadContinuation: true, replyToId: b.id });
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async () => { throw Error("No provider call on completed restart"); }) as unknown as typeof fetch }, () => {})).toMatchObject({ status: "complete", spentUsd: .04 });
    expect(exportArchivePosts(await loadArchiveRecords(f.root), f.read)).toHaveLength(3);
  } finally { f.clean(); }
});

test("count gate includes both cents and stops before a post request; count receipts survive restarts", async () => {
  const f = await fixture(); let requests = 0;
  const wire = (async (input: any) => {
    const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
    expect(url.pathname).toBe("/2/tweets/counts/all"); requests++;
    return Response.json({ data: [{ start: f.read.start, end: f.read.end, tweet_count: 1000 }], meta: { total_tweet_count: 1000 } });
  }) as typeof fetch;
  try {
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, () => {})).toMatchObject({ status: "count_exceeds_cap", countedCostUsd: 50.02, spentUsd: .02 });
    expect(await countArchive(f.read, { ...f.options, fetch: wire })).toHaveLength(2);
    expect(requests).toBe(2);
    expect(xArchiveAllowanceFromRecords(await loadArchiveRecords(f.root), { id: f.read.archiveId, budgetUsd: 10 })).toBe(.02);
    await expect(collectX({ ...f.options, settings: archiveSettings(f.read.handle), backfill: { ...archiveWindows(f.read, now)[0]!, archive: { ...archiveWindows(f.read, now)[0]!.archive!, budgetUsd: .1 } }, fetch: wire })).rejects.toThrow("allowance changed");
  } finally { f.clean(); }
});

test("lost count is reserved and never repurchased; self replies reject replies to another author", async () => {
  const f = await fixture(); let requests = 0;
  try {
    const wire = (async (input: any) => { if (new URL(input).hostname === "console.x.com") return Response.json(tariff); requests++; throw Error("synthetic loss"); }) as typeof fetch;
    await expect(countArchive(f.read, { ...f.options, fetch: wire })).rejects.toThrow();
    await expect(countArchive(f.read, { ...f.options, fetch: wire })).rejects.toThrow("Unreconciled");
    expect(requests).toBe(1);
    const reply = post("2024-01-10T00:00:00Z", { in_reply_to_user_id: "999", referenced_posts: [{ type: "replied_to", id: "888" }] });
    const result = await collectX({ ...f.options, settings: archiveSettings(f.read.handle), backfill: archiveWindows(f.read, now)[1], fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ data: [reply], meta: { result_count: 1 } })) as typeof fetch });
    expect(result.status).toBe("unavailable");
    expect(exportArchivePosts(await loadArchiveRecords(f.root), f.read)).toHaveLength(0);
  } finally { f.clean(); }
});

test("isolated archive snapshot reuses local identity without modifying the live journal", async () => {
  const f = await fixture(), isolated = join(f.root, "archives/fixture");
  try {
    const before = await loadArchiveRecords(f.root);
    await seedArchiveStore(f.root, isolated, "fixture_a");
    expect(await loadArchiveRecords(isolated)).toEqual(before);
    await countArchive(f.read, { ...f.options, dataDir: isolated, fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ data: [], meta: { total_tweet_count: 0 } })) as typeof fetch });
    expect(await loadArchiveRecords(f.root)).toEqual(before);
    await seedArchiveStore(f.root, isolated, "fixture_a");
    expect((await loadArchiveRecords(isolated)).length).toBe(before.length + 4);
    await expect(seedArchiveStore(f.root, f.root, "fixture_a")).rejects.toThrow("separate store");
  } finally { f.clean(); }
});

test("count cents reduce the allowance before the next page's worst-case reservation", async () => {
  const f = await fixture(); f.read.maxSpendUsd = .21; let postRequests = 0;
  const wire = (async (input: any) => {
    const url = new URL(input);
    if (url.hostname === "console.x.com") return Response.json(tariff);
    if (url.pathname === "/2/tweets/counts/all") return Response.json({ data: [], meta: { total_tweet_count: 0 } });
    postRequests++; throw Error("Budget should refuse before dispatch.");
  }) as typeof fetch;
  try {
    await countArchive(f.read, { ...f.options, fetch: wire });
    expect(await collectX({ ...f.options, settings: archiveSettings(f.read.handle), backfill: archiveWindows(f.read, now)[0], fetch: wire })).toMatchObject({ status: "budget", requests: 0, archiveUnits: 200 });
    expect(postRequests).toBe(0);
  } finally { f.clean(); }
});

test("paginated counts are retained but cannot authorize searches or a third count", async () => {
  const f = await fixture(); let requests = 0;
  try {
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      expect(url.pathname).toBe("/2/tweets/counts/all"); requests++;
      return Response.json({ data: [], meta: { total_post_count: 0, next_token: "partial-count" } });
    }) as typeof fetch }, () => {});
    expect(result).toMatchObject({ status: "count_incomplete", spentUsd: .02 });
    expect(requests).toBe(2);
  } finally { f.clean(); }
});

test("a populated partial count estimates the full range and still refuses an estimate over the cap", async () => {
  const f = await fixture(); let requests = 0;
  try {
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      expect(url.pathname).toBe("/2/tweets/counts/all"); requests++;
      return Response.json({ data: [{ start: "2024-03-01T00:00:00Z", end: f.read.end, tweet_count: 1000 }], meta: { total_tweet_count: 1000, next_token: "partial-count" } });
    }) as typeof fetch }, () => {});
    expect(result.status).toBe("count_exceeds_cap");
    expect(requests).toBe(2);
  } finally { f.clean(); }
});

test("author posts bought as another author's quote are reused with their source media", () => {
  const held = post("2024-01-10T00:00:00Z"), quoted = post("2024-02-10T00:00:00Z", { attachments: { media_keys: ["3_777"] } });
  const rows = [
    { source: "x" as const, poster: "fixture_a", userId: uid, retrievedAt: "2026-10-22T00:00:00Z", post: held },
    { source: "x" as const, poster: "other", userId: "999", retrievedAt: "2026-10-22T00:00:00Z", post: { ...held, id: "777", author_id: "999" }, includes: { posts: [quoted], media: [{ media_key: "3_777", type: "photo", url: "https://pbs.twimg.com/media/test.png" }] } },
  ];
  const own = xAuthorPosts(rows, "fixture_a");
  expect(own.map(p => p.post.id)).toEqual([held.id, quoted.id]);
  expect(own[1]!.includes?.media?.[0].media_key).toBe("3_777");
  expect(xAuthorPosts([...rows, own[1]!], "fixture_a")).toHaveLength(2);
});

for (const mode of ["empty", "missing-parent", "expanded-parent"] as const) test(`first reference page stops before another search when ${mode}`, async () => {
  const f = await fixture(); let searches = 0;
  try {
    const child = post("2024-03-11T00:00:00Z", { in_reply_to_user_id: uid, ...(mode !== "missing-parent" ? { referenced_tweets: [{ type: "replied_to", id: sf("2024-03-10T00:00:00Z") }] } : {}) });
    const wire = (async (input: any) => {
      const url = new URL(input);
      if (url.hostname === "console.x.com") return Response.json(tariff);
      if (url.pathname === "/2/tweets/counts/all") return Response.json({ data: [], meta: { total_post_count: 0 } });
      expect(url.searchParams.get("query")).toContain(" to:fixture_a");
      expect(url.searchParams.has("tweet.fields")).toBe(false);
      for (const field of ["referenced_tweets", "in_reply_to_user_id", "conversation_id"]) expect(url.searchParams.get("post.fields")!.split(",")).toContain(field);
      expect(url.searchParams.get("expansions")).not.toContain("referenced");
      searches++;
      return Response.json({ data: mode === "empty" ? [] : [child], meta: { result_count: mode === "empty" ? 0 : 1 },
        ...(mode === "expanded-parent" ? { includes: { posts: [post("2024-03-10T00:00:00Z")] } } : {}) });
    }) as typeof fetch;
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, () => {})).toMatchObject({ status: "reference_fields_unconfirmed", requests: 1 });
    expect(searches).toBe(1);
    expect(xArchiveAllowanceFromRecords(await loadArchiveRecords(f.root), { id: f.read.archiveId, budgetUsd: 10 })).toBe(mode === "empty" ? .02 : .27);
    try { await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async () => { searches++; throw Error("No request after a failed reference probe"); }) as unknown as typeof fetch }, () => {}); } catch {}
    expect(searches).toBe(1);
  } finally { f.clean(); }
});

test("explicit archive image capture restores an expired cached photo using only the mocked public CDN", async () => {
  const f = await fixture(), a = post("2024-01-10T00:00:00Z", { attachments: { media_keys: ["3_777"] } });
  const settings = { ...archiveSettings(f.read.handle), permanentImageRetentionHandles: [] };
  const wire = (async (input: any, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "console.x.com") return Response.json(tariff);
    if (url.hostname === "pbs.twimg.com") { expect(new Headers(init?.headers).has("authorization")).toBe(false); return new Response(png); }
    return Response.json({ data: [a], meta: { result_count: 1 }, includes: { media: [{ media_key: "3_777", type: "photo", url: "https://pbs.twimg.com/media/test.png" }] } });
  }) as typeof fetch;
  try {
    const backfill = archiveWindows(f.read, now)[0]!;
    expect(await collectX({ ...f.options, settings, backfill, fetch: wire })).toMatchObject({ status: "complete", collected: 1 });
    const future = now + 61 * 86400000;
    expect(await collectX({ ...f.options, settings, backfill: { ...backfill, archive: { ...backfill.archive!, retainImagesForever: true } }, wallNow: () => future, fetch: wire })).toMatchObject({ status: "complete", expiredImages: 0 });
    expect(await collectX({ ...f.options, settings, backfill: { ...backfill, archive: { ...backfill.archive!, retainImagesForever: false } }, wallNow: () => future, fetch: wire })).toMatchObject({ status: "complete", expiredImages: 1 });
    const records = await loadArchiveRecords(f.root);
    expect(exportArchivePosts(records, f.read)[0]!.media[0].file).toBeNull();
    await saveArchiveExport(records, f.read, f.root, { getToken: f.options.getToken, fetch: (async (input: any, init?: RequestInit) => {
      expect(new URL(input).hostname).toBe("pbs.twimg.com"); expect(new Headers(init?.headers).has("authorization")).toBe(false); return new Response(png);
    }) as typeof fetch });
    const row = JSON.parse(readFileSync(f.read.exportFile, "utf8").trim());
    expect(readFileSync(row.media[0].file).equals(png)).toBe(true);
  } finally { f.clean(); }
});

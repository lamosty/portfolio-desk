import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { setDefaultTimeout, expect, test } from "bun:test";
import {readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { xBackfillPlanFromRecords, xPostsFromRecords, type XBackfill } from "../src/data/x-feed";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";

// Multi-record disk fixtures need room under the low-priority test runner.
setDefaultTimeout(30_000);

const now = Date.parse("2026-10-16T12:00:00Z"), day = 86400000, uid = "100";
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 60 };
const iso = (days: number) => new Date(now - days * day).toISOString();
const snowflake = (time: string) => ((BigInt(Date.parse(time)) - 1288834974657n) << 22n).toString();
const scope = { id: "fixture-window", limitUnits: 20000 };
const window = (from: number, to: number): XBackfill => ({ handles: ["fixture_a"], startTime: iso(from), archive: { id: scope.id, budgetUsd: 2, endTime: iso(to) } });
const old = window(3, 2), fresh = window(6, 4);
const batch = (w: XBackfill) => ({ since: (BigInt(snowflake(w.startTime)) - 1n).toString(), until: snowflake(w.archive!.endTime), start: w.startTime, end: w.archive!.endTime, pages: 0, tokens: [] as string[] });
const reserve = (archive = true) => ({ id: crypto.randomUUID(), kind: "post", maximum: 40, units: 2000, months: ["2026-10"], at: now - 60000, backfillUserId: uid, ...(archive ? { archive: { ...scope } } : {}) });
const raw = (reservationId: string) => ({ type: "media-observed", reservationId, count: 0, polls: 0, at: now - 60000, rawResponse: { data: [], meta: { result_count: 0, next_token: "fixture-cycle" } } });
const pageBatch = (pending: ReturnType<typeof batch> & { next?: string } = batch(old)) => ({ type: "batch", userId: uid, backfill: true, pending });
async function journal(root: string, events?: unknown[]) {
  const store = new XFeedStore(root);
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true);
    const records = store.load(() => {});
    if (events) for (const event of events) store.append(event, () => {});
    return records;
  } finally { await store.close(); }
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-window-")), lookup = crypto.randomUUID();
  await journal(root, [
    { type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, months: ["2026-10"], at: now - 60000 } },
    { type: "response", reservationId: lookup, settled: { units: 100, expectedUnits: 100, at: now - 60000, ids: [uid] }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } },
  ]);
  let tick = 0;
  const run = (backfill: XBackfill, fetcher: (url: URL) => Response, extra = {}) => collectX({ dataDir: root, settings, backfill,
    wallNow: () => now + ++tick * 2000, getToken: () => "synthetic-window-credential", fetch: (async (input: any) => {
      const url = new URL(input);
      return url.hostname === "console.x.com" ? Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } }) : fetcher(url);
    }) as typeof fetch, ...extra });
  const plan = async (backfill: XBackfill) => xBackfillPlanFromRecords(await journal(root), settings, backfill, now);
  const bytes = (records: XRecord[]) => records.map(r => readFileSync(join(root, "x-feed/records", `${String(r.sequence).padStart(10, "0")}.json`)).toString());
  return { root, run, plan, bytes, clean: () => rmSync(root, { recursive: true, force: true }) };
}
async function malformed(f: Awaited<ReturnType<typeof fixture>>, archiveUnits = 5000) {
  let requests = 0;
  const result = await f.run(old, url => {
    expect(url.pathname).toBe("/2/tweets/search/all");
    expect(url.searchParams.has("next_token")).toBe(requests++ === 1);
    return Response.json({ data: [], meta: { result_count: 0, next_token: "fixture-cycle" } });
  });
  expect(requests).toBe(2);
  expect(result).toMatchObject({ status: "partial", requests: 2, archiveUnits, uncertainUnits: 5000, collected: 0 });
  return journal(f.root);
}
async function assertBlocked(f: Awaited<ReturnType<typeof fixture>>, w: XBackfill, uncertainUnits = 2000) {
  expect((await f.plan(w)).accounts[0]).toMatchObject({ blocked: "unreconciled_paid_response", initialTimelineRequests: 0, timelineRequestsUpperBound: 0 });
  let requests = 0;
  const result = await f.run(w, () => { requests++; throw Error("Blocked work reached the provider seam."); });
  expect(result).toMatchObject({ status: "partial", requests: 0, uncertainUnits });
  expect(requests).toBe(0);
}

test("repeated empty cursor retains its raw page and worst-case hold without certifying coverage or retrying", async () => {
  const f = await fixture();
  try {
    const records = await malformed(f), retained = f.bytes(records), events = records.map(r => r.event as any);
    expect(events.filter(e => e.timeline?.coverage)).toHaveLength(0);
    const unsettled = events.filter(e => e.type === "reserve").at(-1).reservation.id;
    expect(events.some(e => e.type === "response" && e.reservationId === unsettled)).toBe(false);
    await assertBlocked(f, old, 5000);
    expect(JSON.stringify(f.bytes(records)) === JSON.stringify(retained)).toBe(true);
    expect((await f.plan(old)).completenessVerified).toBe(false);
    expect(xPostsFromRecords(await journal(f.root))).toHaveLength(0);
  } finally { f.clean(); }
});

test("fresh older and newer windows proceed, split around paid primary IDs, and replay without acquiring them again", async () => {
  const f = await fixture();
  try {
    // A paid primary is an isolated known ID, not proof that its surrounding range was read.
    const known = { id: snowflake(iso(5)), author_id: uid, text: "Already paid primary", created_at: iso(5) }, paid = reserve();
    await journal(f.root, [pageBatch(batch(fresh)), { type: "reserve", reservation: paid },
      { type: "media-observed", reservationId: paid.id, count: 0, at: paid.at, rawResponse: { data: [known], meta: { result_count: 1, next_token: "fixture-more" } } },
      { type: "response", reservationId: paid.id, settled: { units: 50, expectedUnits: 50, ids: [known.id], at: paid.at }, timeline: { backfill: true, userId: uid, pending: { ...batch(fresh), pages: 1, tokens: ["fixture-more"] }, posts: [{ source: "x", poster: "fixture_a", userId: uid, retrievedAt: new Date(paid.at).toISOString(), post: known }] } },
    ]);
    const original = await malformed(f, 5050), retained = f.bytes(original);
    for (const [w, age, expectedRequests] of [[fresh, 5.5, 2], [window(1.5, 1), 1.25, 1]] as const) {
      expect((await f.plan(w)).accounts[0]?.blocked).toBeUndefined();
      const post = { id: snowflake(iso(age)), author_id: uid, text: "Fresh disjoint primary", created_at: iso(age) }, urls: URL[] = [];
      expect(await f.run(w, url => {
        urls.push(url);
        expect(url.searchParams.has("next_token")).toBe(false);
        const lo = BigInt(url.searchParams.get("since_id")!), hi = BigInt(url.searchParams.get("until_id")!);
        expect(BigInt(known.id) <= lo || BigInt(known.id) >= hi).toBe(true);
        const rows = BigInt(post.id) > lo && BigInt(post.id) < hi ? [post] : [];
        return Response.json({ data: rows, meta: { result_count: rows.length } });
      })).toMatchObject({ status: "complete", requests: expectedRequests, collected: 1, uncertainUnits: 5000 });
      expect(urls).toHaveLength(expectedRequests);
      expect((await f.plan(w)).accounts[0]).toMatchObject({ uncoveredIntervals: 0, initialTimelineRequests: 0 });
      expect(await f.run(w, () => { throw Error("Paid primary acquired twice."); })).toMatchObject({ status: "complete", requests: 0, collected: 0, uncertainUnits: 5000 });
    }
    expect(JSON.stringify(f.bytes(original)) === JSON.stringify(retained)).toBe(true);
    expect(xPostsFromRecords(await journal(f.root))).toHaveLength(3);
    await assertBlocked(f, old, 5000); // Newer batches cannot replace the old request's bound proof.
    expect(await f.run(fresh, () => { throw Error("Unexpected paid read."); })).toMatchObject({ archiveUnits: 5150, uncertainUnits: 5000 });
  } finally { f.clean(); }
});

test("every overlap stays blocked, including a fresh-looking newest batch unrelated to the retained request", async () => {
  const f = await fixture();
  try {
    await malformed(f);
    await journal(f.root, [pageBatch(batch(fresh))]);
    for (const w of [old, window(2.8, 2.2), window(4, 1), window(4, 2.5), window(2.5, 1)]) await assertBlocked(f, w, 5000);
  } finally { f.clean(); }
});

test("a repeated empty token after a positive page retains the original conservative request bounds", async () => {
  const f = await fixture();
  try {
    const post = { id: snowflake(iso(2.5)), author_id: uid, text: "Paid positive page", created_at: iso(2.5) };
    let requests = 0;
    expect(await f.run(old, url => {
      expect(url.searchParams.has("next_token")).toBe(false);
      const rows = requests++ === 0 ? [post] : [];
      return Response.json({ data: rows, meta: { result_count: rows.length, next_token: "fixture-cycle" } });
    })).toMatchObject({ status: "partial", collected: 1, requests: 2, uncertainUnits: 5000, archiveUnits: 5050 });
    const before = await journal(f.root), retained = f.bytes(before);
    expect(before.filter(r => (r.event as any).timeline?.coverage)).toHaveLength(1);
    expect((await f.plan(fresh)).accounts[0]?.blocked).toBeUndefined();
    expect(await f.run(fresh, url => {
      expect(url.searchParams.has("next_token")).toBe(false);
      return Response.json({ data: [], meta: { result_count: 0 } });
    })).toMatchObject({ status: "complete", requests: 1, uncertainUnits: 5000, archiveUnits: 5050 });
    expect(JSON.stringify(f.bytes(before)) === JSON.stringify(retained)).toBe(true);
    await assertBlocked(f, old, 5000);
  } finally { f.clean(); }
});

test("missing, ambiguous, or unknown legacy request bounds fail closed despite a newer disjoint batch", async () => {
  for (const variant of ["missing_batch", "reserve_before_batch", "intervening_record", "missing_raw", "unrecognized_raw", "unknown_since", "unknown_until", "reversed_bounds", "changed_response_bounds"] as const) {
    const f = await fixture();
    try {
      const pending: any = { ...batch(old), next: "fixture-cycle", pages: 1, tokens: ["fixture-cycle"] }, r = reserve();
      if (variant === "unknown_since") delete pending.since;
      if (variant === "unknown_until") delete pending.until;
      if (variant === "reversed_bounds") [pending.since, pending.until] = [pending.until, pending.since];
      const events: unknown[] = [];
      if (variant !== "missing_batch" && variant !== "reserve_before_batch") events.push(pageBatch(pending));
      if (variant === "intervening_record") events.push({ type: "run", at: r.at });
      if (variant === "changed_response_bounds") {
        const previous = reserve();
        events.push({ type: "reserve", reservation: previous }, raw(previous.id),
          { type: "response", reservationId: previous.id, settled: { units: 0, expectedUnits: 0, ids: [], at: r.at }, timeline: { backfill: true, userId: uid, posts: [], pending: { ...batch(fresh), next: "fixture-other", pages: 1, tokens: ["fixture-other"] } } });
      }
      events.push({ type: "reserve", reservation: r });
      if (variant === "reserve_before_batch") events.push(pageBatch(pending));
      if (variant !== "missing_raw") events.push(variant === "unrecognized_raw" ? { ...raw(r.id), rawResponse: { meta: { result_count: 0, next_token: "fixture-new-cursor" } } } : raw(r.id));
      events.push(pageBatch(batch(fresh)));
      await journal(f.root, events);
      await assertBlocked(f, fresh);
    } finally { f.clean(); }
  }
});

test("a disjoint exception never resumes an overlapping cursor continuation", async () => {
  const f = await fixture();
  try {
    await malformed(f);
    await journal(f.root, [pageBatch({ ...batch(fresh), next: "fixture-unfinished", pages: 1, tokens: ["fixture-unfinished"] })]);
    await assertBlocked(f, fresh, 5000);
    const reversed = batch(old);
    [reversed.since, reversed.until] = [reversed.until, reversed.since];
    await journal(f.root, [pageBatch({ ...reversed, next: "fixture-unfinished", pages: 1, tokens: ["fixture-unfinished"] })]);
    await assertBlocked(f, fresh, 5000);
  } finally { f.clean(); }
});

test("all uncertain reservations are checked, not only the last request or latest batch", async () => {
  const f = await fixture();
  try {
    await malformed(f);
    const r = reserve();
    await journal(f.root, [pageBatch(batch(fresh)), { type: "reserve", reservation: r }, raw(r.id), pageBatch(batch(window(1.5, 1)))]);
    expect((await f.plan(fresh)).accounts[0]?.blocked).toBe("unreconciled_paid_response");
    expect(await f.run(fresh, () => { throw Error("Overlapping uncertainty was ignored."); })).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 7000, archiveUnits: 7000 });
  } finally { f.clean(); }
});

test("fresh work cannot spend the uncertain reservation's unchanged monthly or archive hold", async () => {
  for (const archived of [false, true]) {
    const f = await fixture();
    try {
      const r = reserve(archived);
      if (archived) r.archive!.limitUnits = 2000;
      await journal(f.root, [pageBatch({ ...batch(old), next: "fixture-cycle", pages: 1, tokens: ["fixture-cycle"] }), { type: "reserve", reservation: r }, raw(r.id)]);
      const w: XBackfill = archived ? { ...fresh, archive: { ...fresh.archive!, budgetUsd: .2 } } : { handles: ["fixture_a"], startTime: iso(1) };
      expect((await f.plan(w)).accounts[0]?.blocked).toBeUndefined();
      expect(await f.run(w, () => { throw Error("The existing hold was released."); }, { completeCapture: true, settings: { ...settings, monthlyBudgetUsd: .21 } })).toMatchObject({ status: "budget", requests: 0, uncertainUnits: 2000, ...(archived ? { archiveUnits: 2000 } : { conservativeUnits: 2100 }) });
      if (!archived) expect((await f.plan(w)).currentMonthKnownCostUsd).toBe(.21);
    } finally { f.clean(); }
  }
});

test("resource-bearing, erroneous, or malformed retained empty responses never qualify for disjoint work", async () => {
  const empty = { data: [], meta: { result_count: 0, next_token: "fixture-cycle" } };
  // This included post lies outside the uncertain author window and inside the
  // requested fresh window. It must not evade the existing paid-ID subtraction.
  const included = { id: snowflake(iso(5)), author_id: "999", text: "Unsettled included post", created_at: iso(5) };
  const bodies: unknown[] = [
    { ...empty, includes: { posts: [included] } }, { ...empty, includes: { tweets: [included] } },
    { ...empty, includes: { media: [{ media_key: "3_123", type: "photo" }] } },
    { ...empty, includes: { polls: [{ id: "123" }] } },
    ...[null, [], "invalid", { posts: null }, { tweets: {} }, { media: null }, { polls: "invalid" }, { users: [] }, { posts: [], tweets: [] }].map(includes => ({ ...empty, includes })),
    ...[[], null, {}, [{ type: "https://api.x.com/problems/resource-not-found" }]].map(errors => ({ ...empty, errors })),
    ...[null, [], "invalid", 0].map(meta => ({ ...empty, meta })),
    { ...empty, meta: { ...empty.meta, result_count: "0" } },
    { ...empty, meta: { ...empty.meta, next_token: {} } },
    { ...empty, meta: { ...empty.meta, errors: [] } },
    { ...empty, data: null }, { ...empty, title: "Provider error" }, null, [], "invalid",
  ];
  for (const body of bodies) {
    const f = await fixture();
    try {
      const r = reserve();
      await journal(f.root, [pageBatch({ ...batch(old), next: "fixture-cycle", pages: 1, tokens: ["fixture-cycle"] }),
        { type: "reserve", reservation: r }, { ...raw(r.id), rawResponse: body }]);
      const before = await journal(f.root), retained = f.bytes(before);
      await assertBlocked(f, fresh);
      const after = await journal(f.root);
      expect(JSON.stringify(f.bytes(before)) === JSON.stringify(retained)).toBe(true);
      expect(after.some(record => (record.event as any).type === "response" && (record.event as any).reservationId === r.id)).toBe(false);
      expect(after.some(record => (record.event as any).timeline?.coverage)).toBe(false);
      expect(await f.run(fresh, () => { throw Error("Malformed retained page was retried."); })).toMatchObject({ requests: 0, archiveUnits: 2000, uncertainUnits: 2000 });
    } finally { f.clean(); }
  }
});

test("ordinary non-archive author timeline accepts a fresh window while preserving its original unsettled hold", async () => {
  const f = await fixture();
  try {
    const r = reserve(false), observation = raw(r.id);
    // Zero-result API pages can omit data and supply valid empty include arrays.
    const { data: _data, ...empty } = observation.rawResponse;
    await journal(f.root, [pageBatch({ ...batch(old), next: "fixture-cycle", pages: 1, tokens: ["fixture-cycle"] }),
      { type: "reserve", reservation: r }, { ...observation, rawResponse: { ...empty, includes: { posts: [], media: [], polls: [] } } }]);
    const before = await journal(f.root), retained = f.bytes(before), w: XBackfill = { handles: ["fixture_a"], startTime: iso(1) };
    expect((await f.plan(w)).accounts[0]).toMatchObject({ initialTimelineRequests: 1 });
    expect((await f.plan(w)).accounts[0]?.blocked).toBeUndefined();
    const post = { id: snowflake(iso(.5)), author_id: uid, text: "Fresh original author post", created_at: iso(.5) };
    expect(await f.run(w, url => {
      expect(url.pathname).toBe(`/2/users/${uid}/tweets`);
      expect(url.searchParams.has("next_token") || url.searchParams.has("pagination_token")).toBe(false);
      expect(url.searchParams.get("start_time")).toBe(w.startTime);
      expect(BigInt(url.searchParams.get("since_id")!)).toBeLessThan(BigInt(post.id));
      expect(BigInt(url.searchParams.get("until_id")!)).toBeGreaterThan(BigInt(post.id));
      return Response.json({ data: [post], meta: { result_count: 1 } });
    }, { wallNow: () => now + 2000 })).toMatchObject({ status: "complete", requests: 1, collected: 1, uncertainUnits: 2000, conservativeUnits: 2150 });
    expect(JSON.stringify(f.bytes(before)) === JSON.stringify(retained)).toBe(true);
    expect(xPostsFromRecords(await journal(f.root))).toHaveLength(1);
    expect((await f.plan(w)).accounts[0]).toMatchObject({ uncoveredIntervals: 0, initialTimelineRequests: 0 });
    expect(await f.run(w, () => { throw Error("The paid original author was requested again."); }, { wallNow: () => now + 2000 }))
      .toMatchObject({ status: "complete", requests: 0, collected: 0, uncertainUnits: 2000, conservativeUnits: 2150 });
    await assertBlocked(f, old);
  } finally { f.clean(); }
});

const mediaPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
async function retainedMediaPage(f: Awaited<ReturnType<typeof fixture>>, userId = uid) {
  const reservation = { ...reserve(), backfillUserId: userId }, at = reservation.at, mediaKey = "3_123";
  const created = iso(userId === uid ? 2.5 : userId === "200" ? 2.6 : 2.7);
  const post = { id: snowflake(created), author_id: userId, text: "Paid page with image", created_at: created, attachments: { media_keys: [mediaKey] } };
  const includes = { media: [{ media_key: mediaKey, type: "photo", url: "https://pbs.twimg.com/media/fixture.png" }] };
  const store = new XFeedStore(f.root);
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {});
    store.append({ ...pageBatch(), userId }, () => {});
    store.append({ type: "reserve", reservation }, () => {});
    store.append({ ...raw(reservation.id), count: 1, rawResponse: { data: [post], includes, meta: { result_count: 1, next_token: "fixture-cycle" } } }, () => {});
    const response = store.append({ type: "response", reservationId: reservation.id, settled: { units: 50, expectedUnits: 50, ids: [post.id], at }, timeline: {
      backfill: true, userId, deferredImages: true, includes, images: [{ mediaKey, status: "bounded" }],
      pending: { ...batch(old), pages: 1, tokens: ["fixture-cycle"] }, coverage: { since: post.id, until: batch(old).until },
      posts: [{ source: "x", poster: userId === uid ? "fixture_a" : "fixture_b", userId, retrievedAt: new Date(at).toISOString(), post }],
    } }, () => {});
    const imageId = createHash("sha256").update(mediaPng).digest("hex");
    expect(store.putMedia(imageId, "png", mediaPng, () => {})).toBe(true);
    return {
      reservation, response,
      turn: { type: "image-turn", sourceSequence: response.sequence, sourceDigest: response.digest, mediaKey, at },
      update: { type: "image-update", sourceSequence: response.sequence, sourceDigest: response.digest, at, images: [{ mediaKey, status: "saved", imageId, file: `x-feed/media/${imageId}.png`, mimeType: "image/png", bytes: mediaPng.length, savedAt: at }] },
      checked: { type: "media-checked", reservationId: reservation.id, at },
    };
  } finally { await store.close(); }
}

test("exact source-bound media chain connects the next malformed page without shrinking its frozen outer bounds", async () => {
  const f = await fixture();
  try {
    await journal(f.root, [{ type: "turn", key: "handle:fixture_a", at: now - 60000 }]);
    const page = await retainedMediaPage(f), r = reserve();
    await journal(f.root, [page.turn, page.update, page.checked, { type: "reserve", reservation: r }, raw(r.id),
      { type: "account-skip", skip: { key: "handle:fixture_a", reason: "timeline_unavailable", at: r.at } }]);
    const before = await journal(f.root), retained = f.bytes(before);
    expect((await f.plan(fresh)).accounts[0]?.blocked).toBeUndefined();
    expect(await f.run(fresh, url => {
      expect(url.pathname).toBe("/2/tweets/search/all");
      expect(url.searchParams.has("next_token")).toBe(false);
      return Response.json({ data: [], meta: { result_count: 0 } });
    })).toMatchObject({ status: "complete", requests: 1, collected: 0, uncertainUnits: 2000, archiveUnits: 2050 });
    expect(await f.run(fresh, () => { throw Error("Fresh coverage was acquired again."); })).toMatchObject({ status: "complete", requests: 0, uncertainUnits: 2000, archiveUnits: 2050 });
    expect(JSON.stringify(f.bytes(before)) === JSON.stringify(retained)).toBe(true);
    // The uncertain request uses a smaller in-memory upper ID after the positive
    // page; the guard must still block even the recorded upper covered portion.
    await assertBlocked(f, window(2.25, 2.1));
    await assertBlocked(f, old);
    const after = await journal(f.root);
    expect(after.some(record => (record.event as any).type === "response" && (record.event as any).reservationId === r.id)).toBe(false);
    expect(after.filter(record => (record.event as any).timeline?.coverage)).toHaveLength(2);
  } finally { f.clean(); }
});

test("media traversal refuses unrelated sources, wrong reservations, reordered lifecycle and intervening records", async () => {
  for (const variant of ["turn_other_source", "update_other_source", "wrong_checked_reservation", "wrong_digest", "missing_checked", "update_before_turn", "checked_before_turn", "duplicate_turn", "intervening_run", "intervening_request", "intervening_batch", "intervening_other_author"] as const) {
    const f = await fixture();
    try {
      const other = await retainedMediaPage(f, "200"), page = await retainedMediaPage(f), r = reserve();
      let events: unknown[] = [page.turn, page.update, page.checked];
      if (variant === "turn_other_source") events = [other.turn, page.update, page.checked];
      if (variant === "update_other_source") events = [page.turn, other.update, page.checked];
      if (variant === "wrong_checked_reservation") events = [page.turn, page.update, other.checked];
      if (variant === "wrong_digest") events = [{ ...page.turn, sourceDigest: other.response.digest }, page.update, page.checked];
      if (variant === "missing_checked") events = [page.turn, page.update];
      if (variant === "update_before_turn") events = [{ ...page.update, images: [{ mediaKey: page.turn.mediaKey, status: "bounded" }] }, page.turn, page.update, page.checked];
      if (variant === "checked_before_turn") events = [page.checked, page.turn, page.update];
      if (variant === "duplicate_turn") events = [page.turn, page.turn, page.update, page.checked];
      if (variant === "intervening_run") events.splice(1, 0, { type: "run", at: r.at });
      if (variant === "intervening_request") {
        const lookup = crypto.randomUUID();
        events.splice(1, 0, { type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, months: ["2026-10"], at: r.at } },
          { type: "response", reservationId: lookup, settled: { units: 100, expectedUnits: 0, ids: [uid], at: r.at }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } });
      }
      if (variant === "intervening_batch") events.splice(1, 0, pageBatch());
      if (variant === "intervening_other_author") await retainedMediaPage(f, "300");
      await journal(f.root, [...events, { type: "reserve", reservation: r }, raw(r.id)]);
      const before = await journal(f.root), retained = f.bytes(before);
      if (variant === "wrong_digest") expect(() => xBackfillPlanFromRecords(before, settings, fresh, now)).toThrow();
      else expect((await f.plan(fresh)).accounts[0]).toMatchObject({ blocked: "unreconciled_paid_response", initialTimelineRequests: 0 });
      let paidRequests = 0;
      const result = await f.run(fresh, url => {
        if (url.hostname === "pbs.twimg.com") return new Response(mediaPng);
        paidRequests++; throw Error("Unproved lineage reached paid acquisition.");
      });
      expect(result.requests).toBe(0); expect(paidRequests).toBe(0);
      if (variant !== "wrong_digest") expect(result.uncertainUnits).toBe(2000);
      expect(JSON.stringify(f.bytes(before)) === JSON.stringify(retained)).toBe(true);
      const after = await journal(f.root);
      expect(after.some(record => (record.event as any).type === "response" && (record.event as any).reservationId === r.id)).toBe(false);
      expect(after.filter(record => (record.event as any).timeline?.coverage)).toHaveLength(variant === "intervening_other_author" ? 3 : 2);
    } finally { f.clean(); }
  }
});

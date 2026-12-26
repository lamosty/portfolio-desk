import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { xFeedSettings, xImagesFromRecords, xPostsFromRecords } from "../src/data/x-feed";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";
import type { XImageRef } from "../src/data/x-feed-media";

const savedAt = Date.parse("2026-08-01T12:00:00Z"), day = 86400000, maintenanceAt = savedAt + 46 * day;
const settings = { enabled: true, handles: [], listId: "900", monthlyBudgetUsd: 1, cadenceMinutes: 5 };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
async function storeWork<T>(root: string, work: (store: XFeedStore) => T) {
  const store = new XFeedStore(root);
  try { expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {}); return work(store); }
  finally { await store.close(); }
}
async function load(root: string) {
  const store = new XFeedStore(root, true);
  try { expect(await store.lock(new AbortController().signal)).toBe(true); return store.load(() => {}, false); }
  finally { await store.close(); }
}
const reservation = (kind: "post" | "user", at = savedAt, maximum = kind === "post" ? 40 : 1) => ({ id: crypto.randomUUID(), kind, at, maximum, units: maximum * (kind === "post" ? 50 : 100), months: [new Date(at).toISOString().slice(0, 7)] });
const paid = (ids: string[], kind = "post", at = savedAt) => ({ ids, units: ids.length * (kind === "post" ? 50 : 100), expectedUnits: ids.length * (kind === "post" ? 50 : 100), at });
const pending = { since: "1", until: "99999", start: new Date(savedAt - 60000).toISOString(), end: new Date(savedAt + 1000).toISOString(), pages: 0, tokens: [] };
function image(store: XFeedStore, mediaKey: string, label: string, at = savedAt): XImageRef {
  const bytes = label === "shared" ? png : Buffer.concat([png, Buffer.from(label)]), imageId = createHash("sha256").update(bytes).digest("hex");
  expect(store.putMedia(imageId, "png", bytes, () => {})).toBe(true);
  return { mediaKey, status: "saved", imageId, file: `x-feed/media/${imageId}.png`, mimeType: "image/png", bytes: bytes.length, savedAt: at };
}
async function fixture(enrichment = false) {
  const root = mkdtempSync(join(tmpdir(), "desk-x-retention-"));
  const sources = await storeWork(root, store => {
    const append = (event: unknown) => store.append(event, () => {});
    const sources = ["fixture_a", "fixture_b"].map((author, i) => {
      const userId = String(100 + i), postId = String(1000 + i), lookup = reservation("user");
      append({ type: "reserve", reservation: lookup });
      append({ type: "response", reservationId: lookup.id, settled: paid([userId], "user"), resolved: { requested: author, user: { id: userId, username: author.toUpperCase() } } });
      const photo = `3_${101 + i * 10}`, article = `3_${102 + i * 10}`, quoted = `3_${103 + i * 10}`;
      const parent = { id: String(2000 + i), text: "Quoted article", created_at: new Date(savedAt - 1000).toISOString(), article: { cover_media: quoted, plain_text: "Quoted full article" } };
      // A different author's text and URL mention the configured name. Neither
      // supplies author identity; the stored poster and user association do.
      const post = { id: postId, text: "fixture_a in external text", created_at: new Date(savedAt - 1000).toISOString(), attachments: { media_keys: [photo] }, article: { cover_media: article, plain_text: "Own full article" }, ...(enrichment && i === 0 ? { referenced_posts: [{ type: "quoted", id: parent.id }] } : {}) };
      const includes = { media: [photo, article].map(media_key => ({ media_key, type: "photo", url: "https://pbs.twimg.com/media/fixture_a.png" })), ...(enrichment && i === 0 ? { posts: [parent] } : {}) };
      const images = [image(store, photo, "shared"), image(store, article, `${author}-article`)];
      if (enrichment && i === 0) images.push(image(store, quoted, `${author}-quote`));
      const r = reservation("post"), ids = [postId, ...(enrichment && i === 0 ? [parent.id] : [])];
      append({ type: "batch", userId, backfill: true, pending }); append({ type: "reserve", reservation: r });
      append({ type: "media-observed", reservationId: r.id, count: includes.media.length, at: savedAt, rawResponse: { data: [post], includes, meta: { result_count: 1 } } });
      const source = append({ type: "response", reservationId: r.id, settled: paid(ids), timeline: { userId, backfill: true, coverage: { since: pending.since, until: pending.until }, includes, images, posts: [{ source: "x", poster: author, userId, retrievedAt: new Date(savedAt).toISOString(), post }] } });
      const original = image(store, photo, `${author}-original`, savedAt + 1);
      const originalSource = append({ type: "image-original", sourceSequence: source.sequence, sourceDigest: source.digest, mediaKey: photo, priorImageId: images[0]!.imageId, requestedUrl: "https://pbs.twimg.com/media/fixture_a.png?name=orig", image: original, at: savedAt + 1 });
      let referenceSource: XRecord | undefined;
      if (enrichment && i === 0) {
        const refReservation = { ...reservation("post", savedAt + 2, 1), referencePostId: parent.id };
        append({ type: "reserve", reservation: refReservation });
        referenceSource = append({ type: "reference-response", reservationId: refReservation.id, requestedId: parent.id, sourceSequence: source.sequence, sourceDigest: source.digest, settled: paid([parent.id], "post", savedAt + 2), rows: [parent], includes: { media: [{ media_key: quoted, type: "photo", url: "https://pbs.twimg.com/media/quoted.png" }] } });
        const retained = image(store, quoted, `${author}-quote`, savedAt + 2);
        append({ type: "image-update", sourceSequence: referenceSource.sequence, sourceDigest: referenceSource.digest, at: savedAt + 2, images: [retained] });
        append({ type: "media-checked", reservationId: refReservation.id, at: savedAt + 2 });
      }
      return { author, userId, post, source, images, original, originalSource, referenceSource };
    });
    // Ordinary pending work and an unknown old charge must survive maintenance.
    append({ type: "batch", userId: sources[0]!.userId, pending });
    append({ type: "reserve", reservation: { ...reservation("post"), backfillUserId: sources[0]!.userId } });
    // A fresh, complete empty list lets normal housekeeping run with zero accounts,
    // demonstrating that retention is independent of the followed-handle list.
    const list = reservation("user", maintenanceAt, 5);
    append({ type: "list-start", pending: { id: settings.listId, startedAt: maintenanceAt, users: [], pages: 0, tokens: [] } });
    append({ type: "reserve", reservation: list });
    append({ type: "response", reservationId: list.id, settled: paid([], "user", maintenanceAt), list: { complete: { id: settings.listId, at: maintenanceAt, users: [] } } });
    return sources;
  });
  let requests = 0;
  const run = (permanentImageRetentionHandles?: string[], now = maintenanceAt) => collectX({ dataDir: root, settings: { ...settings, ...(permanentImageRetentionHandles === undefined ? {} : { permanentImageRetentionHandles }) }, wallNow: () => now,
    getToken: () => "synthetic-retention-credential", fetch: (async () => { requests++; throw Error("Retention must never acquire resources."); }) as unknown as typeof fetch });
  return { root, sources, run, requests: () => requests, clean: () => rmSync(root, { recursive: true, force: true }) };
}
function assertOnlyRetention(before: XRecord[], after: XRecord[]) {
  expect(JSON.stringify(before) === JSON.stringify(after.slice(0, before.length))).toBe(true);
  expect(after.slice(before.length).every(r => ["run", "enabled", "image-expired"].includes((r.event as any).type))).toBe(true);
  expect(after.slice(before.length).every(r => (r.event as any).type !== "run" || (r.event as any).historyCovered === undefined)).toBe(true);
}

test("permanent image handles validate and normalize independently of followed handles", () => {
  expect(xFeedSettings(settings)!.permanentImageRetentionHandles).toEqual([]);
  expect(xFeedSettings({ ...settings, permanentImageRetentionHandles: [] })!.permanentImageRetentionHandles).toEqual([]);
  expect(xFeedSettings({ ...settings, permanentImageRetentionHandles: ["Fixture_A", "fixture_B"] })!.permanentImageRetentionHandles).toEqual(["fixture_a", "fixture_b"]);
  for (const value of [null, "fixture_a", {}, [""], ["@fixture_a"], ["bad/path"], ["way_too_long_handle"], [42], ["fixture_a", "FIXTURE_A"]]) {
    expect(() => xFeedSettings({ ...settings, permanentImageRetentionHandles: value } as any)).toThrow("X feed settings are invalid.");
  }
  const defaults = JSON.parse(readFileSync(join(import.meta.dir, "../desk.config.json"), "utf8"));
  expect(defaults.xFeed?.permanentImageRetentionHandles ?? []).toEqual([]);
});

test("configured author keeps photos, articles, original and earlier variants; shared bytes survive other author expiry", async () => {
  const f = await fixture();
  try {
    const before = await load(f.root), originalBytes = before.map(r => readFileSync(join(f.root, "x-feed/records", `${String(r.sequence).padStart(10, "0")}.json`)).toString());
    expect(await f.run(["FiXtUrE_A"])).toMatchObject({ status: "complete", requests: 0, collected: 0, uncertainUnits: 2000, conservativeUnits: 2000, expiredImages: 3, prunedFiles: 2 });
    expect(f.requests()).toBe(0);
    const after = await load(f.root), all = xImagesFromRecords(after), a = f.sources[0]!, b = f.sources[1]!;
    expect(all.filter(r => [a.source.sequence, a.originalSource.sequence].includes(r.sourceSequence)).every(r => r.status === "saved")).toBe(true);
    expect(all.filter(r => [b.source.sequence, b.originalSource.sequence].includes(r.sourceSequence)).every(r => r.status === "expired")).toBe(true);
    for (const ref of [...a.images, a.original]) expect(existsSync(join(f.root, ref.file!))).toBe(true);
    expect(existsSync(join(f.root, b.images[0]!.file!))).toBe(true);
    expect(existsSync(join(f.root, b.images[1]!.file!))).toBe(false); expect(existsSync(join(f.root, b.original.file!))).toBe(false);
    const current = xPostsFromRecords(after)[0]!, earlier = xPostsFromRecords(after, a.source.sequence)[0]!;
    expect(current.images!.find(r => r.mediaKey === a.images[0]!.mediaKey)!.imageId === a.original.imageId).toBe(true);
    expect(earlier.images!.find(r => r.mediaKey === a.images[0]!.mediaKey)!.imageId === a.images[0]!.imageId).toBe(true);
    expect(earlier.images!.every(r => r.status === "saved")).toBe(true);
    await storeWork(f.root, store => { for (const ref of [...a.images, a.original]) expect(store.readMedia(ref.file!.split("/").at(-1)!, () => {}).length).toBe(ref.bytes!); });
    expect(before.every((r, i) => readFileSync(join(f.root, "x-feed/records", `${String(r.sequence).padStart(10, "0")}.json`)).toString() === originalBytes[i])).toBe(true);
    assertOnlyRetention(before, after);
    expect(await f.run(["fixture_a"], maintenanceAt + 300001)).toMatchObject({ requests: 0, expiredImages: 0, prunedFiles: 0, uncertainUnits: 2000 });
  } finally { f.clean(); }
});

test("absent or empty policy preserves normal source-dated expiry for every author and variant", async () => {
  for (const policy of [undefined, []]) {
    const f = await fixture();
    try {
      const before = await load(f.root);
      expect(await f.run(policy)).toMatchObject({ status: "complete", requests: 0, uncertainUnits: 2000, expiredImages: 6, prunedFiles: 5 });
      const after = await load(f.root); expect(xImagesFromRecords(after).every(r => r.status === "expired")).toBe(true);
      for (const source of f.sources) for (const ref of [...source.images, source.original]) expect(existsSync(join(f.root, ref.file!))).toBe(false);
      expect(f.requests()).toBe(0); assertOnlyRetention(before, after);
    } finally { f.clean(); }
  }
});

test("reference-only article images inherit their validated originating author without new hydration", async () => {
  const f = await fixture(true);
  try {
    const before = await load(f.root), source = f.sources[0]!;
    expect(await f.run(["fixture_a"])).toMatchObject({ status: "complete", requests: 0, expiredImages: 3, prunedFiles: 2, uncertainUnits: 2000 });
    const after = await load(f.root), images = xImagesFromRecords(after);
    expect(images.filter(r => r.sourceSequence === source.referenceSource!.sequence).every(r => r.status === "saved")).toBe(true);
    expect(images.filter(r => [source.source.sequence, source.originalSource.sequence].includes(r.sourceSequence)).every(r => r.status === "saved")).toBe(true);
    expect(f.requests()).toBe(0); assertOnlyRetention(before, after);
  } finally { f.clean(); }
});

test("legacy repeated-row sources retain the author established by their validated user lookup", async () => {
  const f = await fixture();
  try {
    const a = f.sources[0]!;
    const repeated = await storeWork(f.root, store => {
      const append = (event: unknown) => store.append(event, () => {}), r = reservation("post");
      append({ type: "batch", userId: a.userId, backfill: true, pending }); append({ type: "reserve", reservation: r });
      return append({ type: "response", reservationId: r.id, settled: paid([a.post.id]), timeline: { userId: a.userId, backfill: true, rows: [a.post], posts: [], images: a.images, includes: (a.source.event as any).timeline.includes } });
    });
    const before = await load(f.root);
    expect(await f.run(["FIXTURE_A"])).toMatchObject({ status: "complete", requests: 0, expiredImages: 3, prunedFiles: 2, uncertainUnits: 2000 });
    const after = await load(f.root), images = xImagesFromRecords(after).filter(r => r.sourceSequence === repeated.sequence);
    expect(images).toHaveLength(2); expect(images.every(r => r.status === "saved")).toBe(true);
    assertOnlyRetention(before, after); expect(f.requests()).toBe(0);
  } finally { f.clean(); }
});

test("adding retention never revives expired references or reacquires deleted image bytes", async () => {
  const f = await fixture();
  try {
    await f.run(); const before = await load(f.root);
    expect(await f.run(["fixture_a"], maintenanceAt + 300001)).toMatchObject({ status: "complete", requests: 0, expiredImages: 0, prunedFiles: 0 });
    const after = await load(f.root); expect(xImagesFromRecords(after).every(r => r.status === "expired")).toBe(true);
    expect(f.requests()).toBe(0); assertOnlyRetention(before, after);
  } finally { f.clean(); }
  const missing = await fixture();
  try {
    const ref = missing.sources[0]!.original; rmSync(join(missing.root, ref.file!));
    expect(await missing.run(["fixture_a"])).toMatchObject({ status: "complete", requests: 0, mediaDownloadAttempts: 0 });
    expect(existsSync(join(missing.root, ref.file!))).toBe(false);
    await storeWork(missing.root, store => expect(() => store.readMedia(ref.file!.split("/").at(-1)!, () => {})).toThrow());
    expect(missing.requests()).toBe(0);
  } finally { missing.clean(); }
});

test("removing an author resumes expiry from the original save time without touching old cursors or holds", async () => {
  const f = await fixture();
  try {
    await f.run(["fixture_a"]); const before = await load(f.root);
    expect(await f.run([], maintenanceAt + 300001)).toMatchObject({ status: "complete", requests: 0, expiredImages: 3, prunedFiles: 3, uncertainUnits: 2000 });
    const after = await load(f.root); assertOnlyRetention(before, after);
    expect(xImagesFromRecords(after).every(r => r.status === "expired")).toBe(true); expect(f.requests()).toBe(0);
  } finally { f.clean(); }
});

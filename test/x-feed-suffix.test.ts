import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localX } from "../src/black-swan/collect";
import { xPostsFromRecords, xTextPostsFromRecords } from "../src/data/x-feed";
import { XFeedStore, XSnapshotBusyError, XSnapshotChangedError, X_STORE_LIMITS, type XRecord } from "../src/data/x-feed-store";

const now = Date.parse("2026-10-29T15:00:00Z"), hour = 3600000, cutoff = now - 26 * hour;
const iso = (at: number) => new Date(at).toISOString(), guard = () => {};
const snowflake = (at: number) => ((BigInt(at) - 1288834974657n) << 22n).toString();
const post = (id: string, at = now - hour, userId = "100") => ({ source: "x", poster: `fixture_${userId}`, userId, retrievedAt: iso(now), post: { id, text: "Synthetic publication", created_at: iso(at) } });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-suffix-")), writer = new XFeedStore(root), dir = join(root, "x-feed/records");
  expect(await writer.lock(new AbortController().signal)).toBe(true); writer.load(guard);
  const file = (sequence: number) => join(dir, `${String(sequence).padStart(10, "0")}.json`);
  const append = (event: any) => {
    const record = writer.append(event, guard);
    // Synthetic commits represent their historical event times, rather than
    // the wall clock of this test. Clockless commits default to the fixture now.
    const at = event.at ?? event.settled?.at ?? event.reservation?.at ?? now;
    utimesSync(file(record.sequence), new Date(at), new Date(at));
    return record;
  };
  const reserve = (maximum: number, at: number, extra = {}) => {
    const id = crypto.randomUUID(); append({ type: "reserve", reservation: { id, kind: "post", maximum, units: maximum * 50, months: ["2026-10"], at, ...extra } }); return id;
  };
  const settled = (ids: string[]) => ({ at: now, ids, units: ids.length * 50, expectedUnits: ids.length * 50 });
  append({ type: "enabled", at: now - 30 * hour });
  append({ type: "batch", userId: "100", pending: { end: iso(now), pages: 0, tokens: [] } });
  // The cutoff splits this reservation from its response; no writer-state seed
  // is available to the text projection. The extra row is context, not a post.
  const reservationId = reserve(2, cutoff - 1);
  append({ type: "response", reservationId, settled: settled(["200", "201"]), timeline: { userId: "100", since: "201", rows: [post("201").post], posts: [post("200")] } });
  append({ type: "batch", backfill: true, userId: "101", pending: { end: iso(now), pages: 0, tokens: [] } });
  const backfill = reserve(2, now);
  append({ type: "response", reservationId: backfill, settled: settled(["202", "203"]), timeline: { backfill: true, userId: "101", posts: [post("202", now - hour, "101"), post("203", now - 30 * hour, "101")] } });
  const primary = post(snowflake(now - 2 * hour), now - 2 * hour, "102");
  append({ type: "primary-author-batch", userId: "102", pending: { since: snowflake(now - 3 * hour), until: snowflake(now), start: iso(now - 3 * hour), end: iso(now), pages: 0, tokens: [] } });
  const primaryReservation = reserve(1, now, { primaryAuthorOnly: true, backfillUserId: "102", archive: { id: "synthetic-archive", limitUnits: 10000 } });
  append({ type: "primary-author-response", reservationId: primaryReservation, settled: settled([primary.post.id]), timeline: { backfill: true, userId: "102", posts: [{ ...primary, post: { ...primary.post, author_id: "102" } }] } });
  // An outstanding batch/reservation and a raw provider body must not leak into
  // the watch. The full fold accepts already settled pages of a pending batch.
  append({ type: "batch", userId: "103", pending: { end: iso(now), pages: 0, tokens: [] } });
  const pending = reserve(1, now);
  append({ type: "media-observed", reservationId: pending, count: 0, at: now, rawResponse: { data: [post("204").post] } });
  const page = reserve(1, now);
  append({ type: "response", reservationId: page, settled: settled(["205"]), timeline: { userId: "103", pending: { end: iso(now), next: "next", pages: 1, tokens: ["next"] }, posts: [post("205", now - hour, "103")] } });
  append({ type: "run", at: now });
  const read = async (suffix: boolean, check = guard) => {
    const reader = new XFeedStore(root, true);
    try { return suffix ? reader.readSnapshotSuffix(cutoff, check) : reader.readSnapshot(check); }
    finally { await reader.close(); }
  };
  return { root, dir, writer, append, file, read, clean: async () => { await writer.close(); rmSync(root, { recursive: true, force: true }); } };
}
const recent = (posts: ReturnType<typeof xTextPostsFromRecords>) => posts.filter(p => now - Date.parse(p.created_at) >= 0 && now - Date.parse(p.created_at) < 24 * hour);

test("suffix text equals the full fold across a split reservation, backfills, primary authors, accounts and pending pages", async () => {
  const f = await fixture();
  try {
    const full = await f.read(false), suffix = await f.read(true);
    expect(suffix[0]!.sequence).toBe(4); expect(suffix.every(r => r.sequence >= 4)).toBe(true);
    const expected = recent(xPostsFromRecords(full).map(({ post: p }) => ({ id: p.id, text: p.text, created_at: p.created_at })));
    expect(expected).toHaveLength(4); expect(recent(xTextPostsFromRecords(suffix))).toEqual(expected);
    expect(xTextPostsFromRecords(suffix).map(p => p.id)).not.toContain("201");
    expect(xTextPostsFromRecords(suffix).map(p => p.id)).not.toContain("204");
    const before = readdirSync(f.dir);
    const live = await localX(f.root, AbortSignal.timeout(5000), { now });
    const replay = await localX(f.root, AbortSignal.timeout(5000), { full: true });
    expect(live).toEqual(replay); expect(readdirSync(f.dir)).toEqual(before);
    // The boundary record must be decoded to learn its own age. Records before
    // it are never opened: corrupting them cannot affect the suffix read.
    writeFileSync(f.file(2), "unread historical bytes\n");
    expect(recent(xTextPostsFromRecords(await f.read(true)))).toEqual(expected);
    await expect(f.read(false)).rejects.toThrow();
  } finally { await f.clean(); }
});

test("text projection deduplicates post ids and ignores context-only response types", async () => {
  const f = await fixture();
  try {
    const records = await f.read(true), projected = xTextPostsFromRecords(records);
    expect(xTextPostsFromRecords([...records, ...records])).toEqual(projected);
    expect(xTextPostsFromRecords([{ event: { type: "reference-response", rows: [post("300").post] } } as XRecord])).toEqual([]);
  } finally { await f.clean(); }
});

test("an old event clock with a fresh commit mtime keeps reading", async () => {
  const f = await fixture();
  try {
    expect(statSync(f.file(3)).mtimeMs).toBeLessThan(cutoff);
    expect((await f.read(true))[0]!.sequence).toBe(4);
    utimesSync(f.file(3), new Date(now), new Date(now));
    const records = await f.read(true);
    expect(records[0]!.sequence).toBe(2);
    expect(records.some(r => r.sequence === 3)).toBe(true);
  } finally { await f.clean(); }
});

test("a clockless record uses commit mtime rather than its historical batch range", async () => {
  const f = await fixture();
  try {
    f.append({ type: "batch", userId: "104", pending: { start: iso(now - 100 * hour), end: iso(now - 80 * hour), pages: 0, tokens: [] } });
    expect((await f.read(true)).at(-1)!.sequence).toBe(17);
    utimesSync(f.file(17), new Date(cutoff - 1), new Date(cutoff - 1));
    expect(await f.read(true)).toEqual([]);
  } finally { await f.clean(); }
});

test("run recovery metadata uses its operation time rather than inherited lastRun", async () => {
  const f = await fixture();
  try {
    f.append({ type: "run", at: cutoff - 1, transportFailure: { at: now } });
    expect((await f.read(true))[0]!.sequence).toBe(4);
    f.append({ type: "run", at: cutoff - 1, operatorAcknowledgement: { at: now } });
    expect((await f.read(true))[0]!.sequence).toBe(4);
    f.append({ type: "run", at: cutoff - 1, historyCovered: { userId: "100", since: "201" } });
    expect(await f.read(true)).toEqual([]); // no operation clock, and mtime is old
    utimesSync(f.file(19), new Date(now), new Date(now));
    expect((await f.read(true))[0]!.sequence).toBe(4);
  } finally { await f.clean(); }
});

test("suffix freezes the listing while the writer appends and ignores uncommitted bytes", async () => {
  const f = await fixture(); let calls = 0;
  try {
    const pending = join(f.dir, ".pending-0000000017-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    writeFileSync(pending, "half-written", { mode: 0o600 });
    const records = await f.read(true, () => { if (++calls === 2) f.append({ type: "run", at: now }); });
    expect(records.at(-1)!.sequence).toBe(16); expect(readFileSync(pending, "utf8")).toBe("half-written");
  } finally { await f.clean(); }
});

test("a linked suffix commit is busy and is never recovered or unlinked", async () => {
  const f = await fixture();
  try {
    const pending = join(f.dir, ".pending-0000000016-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"); linkSync(f.file(16), pending);
    await expect(f.read(true)).rejects.toBeInstanceOf(XSnapshotBusyError);
    expect(statSync(f.file(16)).nlink).toBe(2); expect(readFileSync(pending)).toEqual(readFileSync(f.file(16)));
  } finally { await f.clean(); }
});

for (const change of ["replace", "truncate", "rewrite", "remove", "directory"] as const) test(`suffix snapshot detects ${change} during the read`, async () => {
  const f = await fixture(); let calls = 0;
  try {
    await expect(f.read(true, () => {
      if (++calls !== 5) return; // newest commit closed, next not yet opened
      const latest = f.file(16);
      if (change === "replace") { const replacement = join(f.root, "replacement"); writeFileSync(replacement, readFileSync(latest), { mode: 0o600 }); renameSync(replacement, latest); }
      if (change === "truncate") writeFileSync(latest, "");
      if (change === "rewrite") writeFileSync(latest, readFileSync(latest));
      if (change === "remove") unlinkSync(latest);
      if (change === "directory") { renameSync(f.dir, `${f.dir}-old`); mkdirSync(f.dir, { mode: 0o700 }); }
    })).rejects.toBeInstanceOf(XSnapshotChangedError);
  } finally { await f.clean(); }
});

test("suffix refuses changed previous-digest links, including the cutoff boundary", async () => {
  const f = await fixture();
  try {
    const r = JSON.parse(readFileSync(f.file(3), "utf8")) as XRecord;
    r.event = { type: "run", at: cutoff - 2 };
    r.digest = createHash("sha256").update(JSON.stringify([r.version, r.sequence, r.previous, r.event])).digest("hex");
    writeFileSync(f.file(3), JSON.stringify(r) + "\n");
    utimesSync(f.file(3), new Date(cutoff - 2), new Date(cutoff - 2));
    await expect(f.read(true)).rejects.toThrow();
  } finally { await f.clean(); }
});

test("suffix enforces record and aggregate byte limits", async () => {
  const f = await fixture(), limits = X_STORE_LIMITS as { recordBytes: number; totalBytes: number };
  const originalRecord = limits.recordBytes, originalTotal = limits.totalBytes;
  try {
    limits.recordBytes = statSync(f.file(16)).size - 1;
    await expect(f.read(true)).rejects.toThrow(); limits.recordBytes = originalRecord;
    limits.totalBytes = statSync(f.file(16)).size + 1;
    await expect(f.read(true)).rejects.toThrow();
  } finally { limits.recordBytes = originalRecord; limits.totalBytes = originalTotal; await f.clean(); }
});

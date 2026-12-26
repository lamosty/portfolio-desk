import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordExternalXCharge, xPostsFromRecords, X_LIMITS } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";
import { parseXBackfillArgs } from "../scripts/backfill-x";

const now = Date.parse("2026-10-15T08:00:00Z"), uid = "12345", token = "synthetic-backfill-credential";
const settings = { enabled: true, handles: ["fixture_a", "fixture_b"], monthlyBudgetUsd: 5, cadenceMinutes: 60 };
test("originals-only history requires an archive allowance and preserves the sixty-day limit", () => {
  const args = ["--handles", "fixture_a", "--days", "60", "--archive-id", "fixture-originals", "--max-spend-usd", "1", "--originals-only"];
  expect(parseXBackfillArgs(args, now)).toMatchObject({ archive: { id: "fixture-originals", budgetUsd: 1, originalsOnly: true } });
  expect(parseXBackfillArgs([...args, "--dry-run"], now).archive!.originalsOnly).toBe(true);
  expect(parseXBackfillArgs(args.slice(0, -1), now).archive!.originalsOnly).toBeUndefined();
  expect(() => parseXBackfillArgs([...args, "--originals-only"], now)).toThrow();
  expect(() => parseXBackfillArgs(args.map(a => a === "60" ? "61" : a), now)).toThrow();
  expect(() => parseXBackfillArgs(["--handles", "fixture_a", "--days", "7", "--originals-only"], now)).toThrow();
});
const post = (days: number, sequence = 0) => { const at = now - days * 86400000 - 60000; return { id: (((BigInt(at) - 1288834974657n) << 22n) + BigInt(sequence)).toString(), author_id: uid, text: "Synthetic market post.", created_at: new Date(at).toISOString(), entities: { urls: [] }, public_metrics: { like_count: 4 } }; };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-history-")), calls: URL[] = [];
  let rows = [post(0)], fail = false;
  const run = (extra: any = {}) => collectX({ dataDir: root, settings, getToken: () => token, wallNow: () => now, fetch: (async (input: any) => {
    const url = new URL(input); calls.push(url);
    if (url.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
    if (fail) throw Error("Synthetic response loss.");
    const eligible = rows.filter(p => (!url.searchParams.has("since_id") || BigInt(p.id) > BigInt(url.searchParams.get("since_id")!)) && (!url.searchParams.has("until_id") || BigInt(p.id) < BigInt(url.searchParams.get("until_id")!)) && Date.parse(p.created_at) >= Date.parse(url.searchParams.get("start_time") ?? "1970-01-01") && Date.parse(p.created_at) <= Date.parse(url.searchParams.get("end_time")!)).sort((a,b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
    const page = eligible.slice(0, X_LIMITS.postPage);
    return Response.json({ data: page, meta: { result_count: page.length, ...(eligible.length > page.length ? { next_token: page.at(-1)!.id } : {}) } });
  }) as typeof fetch, ...extra });
  const records = async () => { const s = new XFeedStore(root); try { expect(await s.lock(new AbortController().signal)).toBe(true); return s.load(() => {}); } finally { await s.close(); } };
  const history = { handles: ["fixture_a"], startTime: new Date(now - 7 * 86400000).toISOString() };
  return { root, calls, run, history, records, rows: (r: typeof rows) => rows = r, fail: () => fail = true, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("explicit bounded history skips stored IDs before requesting, retains normal watermark and bypasses cadence only for named handles", async () => {
  const f = fixture(); try {
    expect(await f.run({ settings: { ...settings, handles: ["fixture_a"] } })).toMatchObject({ status: "complete", collected: 1 });
    const original = await f.records(), forward = original.filter(r => (r.event as any).timeline).at(-1)!.event as any;
    f.calls.length = 0; f.rows([post(0), post(2), post(4), post(8)]);
    expect(await f.run({ backfill: f.history })).toMatchObject({ status: "complete", collected: 2, uncertainUnits: 0 });
    expect(f.calls.every(u => u.pathname === `/2/users/${uid}/tweets`)).toBe(true);
    for (const url of f.calls) {
      expect(url.searchParams.get("expansions")).toBe("attachments.media_keys");
      expect(url.searchParams.get("post.fields")).toContain("public_metrics"); expect(url.searchParams.has("user.fields")).toBe(false);
      expect(BigInt(post(0).id) <= BigInt(url.searchParams.get("since_id")!) || BigInt(post(0).id) >= BigInt(url.searchParams.get("until_id")!)).toBe(true);
    }
    const saved = await f.records(); expect(xPostsFromRecords(saved)).toHaveLength(3);
    expect(saved.filter(r => (r.event as any).timeline && !(r.event as any).timeline.backfill).at(-1)!.event).toEqual(forward);
    f.calls.length = 0; expect(await f.run({ backfill: f.history })).toMatchObject({ collected: 0 });
    expect(f.calls.every(url => [post(0), post(2), post(4)].every(p => BigInt(p.id) <= BigInt(url.searchParams.get("since_id")!) || BigInt(p.id) >= BigInt(url.searchParams.get("until_id")!)))).toBe(true);
    expect((await f.run()).status).toBe("cadence");
    expect(JSON.stringify(saved)).not.toContain(token);
  } finally { f.clean(); }
});

test("multiple historical pages settle existing reservations and resume without fetching a stored page", async () => {
  const f = fixture(); try {
    f.rows(Array.from({ length: 43 }, (_, i) => post(2, i)));
    expect(await f.run({ backfill: f.history })).toMatchObject({ status: "complete", collected: 43, conservativeUnits: 2250, uncertainUnits: 0 });
    const urls = f.calls.filter(u => u.pathname.endsWith("/tweets")); expect(urls).toHaveLength(3);
    expect(BigInt(urls[1]!.searchParams.get("until_id")!)).toBeLessThan(BigInt(urls[0]!.searchParams.get("until_id")!));
    const records = await f.records(); expect(xPostsFromRecords(records)).toHaveLength(43);
    expect(records.filter(r => (r.event as any).type === "reserve")).toHaveLength(4);
    f.calls.length = 0;
    expect(await f.run({ settings: { ...settings, handles: ["fixture_a"] }, wallNow: () => now + 3600001 })).toMatchObject({ status: "complete", collected: 0 });
    expect(f.calls.filter(u => u.pathname.endsWith("/tweets")).every(u => u.searchParams.get("since_id") === post(2, 42).id)).toBe(true);
  } finally { f.clean(); }
});

test("invalid/unnamed history never uses a credential or network; normal invocation does not backfill", async () => {
  const f = fixture(); try {
    for (const backfill of [{ ...f.history, handles: [] }, { ...f.history, handles: ["not_configured"] }, { ...f.history, handles: ["fixture_a", "FIXTURE_A"] }, { ...f.history, startTime: new Date(now - 8 * 86400000).toISOString() }, { ...f.history, startTime: new Date(now).toISOString() }]) {
      await expect(f.run({ backfill, getToken: () => { throw Error("Must not load credential."); } })).rejects.toThrow("X backfill settings are invalid.");
    }
    expect(f.calls).toHaveLength(0);
    expect(() => parseXBackfillArgs([])).toThrow(); expect(() => parseXBackfillArgs(["--handles", "fixture_a", "--days", "8"])).toThrow();
    expect(parseXBackfillArgs(["--handles", "fixture_a", "--days", "7"], now).handles).toEqual(["fixture_a"]);
    f.rows([post(3)]); expect(await f.run({ settings: { ...settings, handles: ["fixture_a"] } })).toMatchObject({ collected: 0 });
    expect(f.calls.at(-1)!.searchParams.has("until_id")).toBe(false);
  } finally { f.clean(); }
});

test("monthly cap includes prior external charges; lost historical response retains reservation and is never retried", async () => {
  const f = fixture(); try {
    await recordExternalXCharge(f.root, { id: "fixture-charge", sourceSha256: "a".repeat(64), month: "2026-10", units: 50, postResources: 1, recordedAt: now });
    expect(await f.run({ backfill: f.history, settings: { ...settings, monthlyBudgetUsd: .015 } })).toMatchObject({ status: "budget", requests: 1, collected: 0, conservativeUnits: 150 });
    f.calls.length = 0; f.fail(); expect(await f.run({ backfill: f.history })).toMatchObject({ status: "partial", uncertainUnits: 5000 });
    const count = f.calls.length; expect(await f.run({ backfill: f.history })).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 5000 }); expect(f.calls).toHaveLength(count);
  } finally { f.clean(); }
});

test("backfilled charts and polls replay through the ordinary shared-store reader", async () => {
  const f = fixture(); try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
    const row = { ...post(3), attachments: { media_keys: ["3_101"], poll_ids: ["123"] } };
    expect(await f.run({ backfill: f.history, fetch: (async (input: any, init?: RequestInit) => {
      const u = new URL(input);
      if (u.hostname === "pbs.twimg.com") { expect(new Headers(init?.headers).has("authorization")).toBe(false); return new Response(png); }
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
      return Response.json({ data: [row], includes: { media: [{ media_key: "3_101", type: "photo", url: "https://pbs.twimg.com/media/fixture.png" }], polls: [{ id: "123", voting_status: "closed", duration_minutes: 60, end_datetime: "2026-10-12T09:00:00Z", options: [{ position: 1, label: "Up", votes: 2 }, { position: 2, label: "Down", votes: 1 }] }] }, meta: { result_count: 1 } });
    }) as typeof fetch })).toMatchObject({ status: "complete", collected: 1, uncertainUnits: 0 });
    const saved = xPostsFromRecords(await f.records()); expect(saved[0]!.post).toEqual(row); expect(saved[0]!.images![0]!.status).toBe("saved"); expect(saved[0]!.includes!.polls).toHaveLength(1);
  } finally { f.clean(); }
});

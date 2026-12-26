import { expect, test, setDefaultTimeout } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget } from "./fixtures/x-budget";
import { XFeedStore } from "../src/data/x-feed-store";
import { xPostsFromRecords } from "../src/data/x-feed";
import { readXCollectorStatus } from "../src/data/x-feed-status";

// Replaying a pricing stop persists several account journals on the shared host.
setDefaultTimeout(30_000);

const at = Date.parse("2026-10-30T16:49:00Z");
const tariff = { defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } };
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 100, cadenceMinutes: 5 };
const snowflake = (time: number, suffix = 0) => (((BigInt(time) - 1288834974657n) << 22n) + BigInt(suffix)).toString();
async function records(root: string) { const s = new XFeedStore(root, true); try { return s.readSnapshot(() => {}); } finally { await s.close(); } }

test("every changed relevant tariff stops before paid work and saves a visible failure", async () => {
  for (const key of ["defaultCost", "Post", "User", "Media", "Poll", "Place", "Article"]) {
    const root = mkdtempXBudget(join(tmpdir(), "desk-x-tariff-")); let paid = 0;
    try {
      const changed: any = structuredClone(tariff); if (key === "defaultCost") changed.defaultCost = .001; else changed.eventTypePricing[key] = .006;
      const result = await collectX({ dataDir: root, settings, completeCapture: true, wallNow: () => at, getToken: () => "synthetic-tariff-bearer", fetch: (async input => { if (new URL(String(input)).hostname === "console.x.com") return Response.json(changed); paid++; throw Error("Paid work forbidden"); }) as typeof fetch });
      expect(result).toMatchObject({ status: "partial", stopReason: "pricing_unverified", requests: 0 }); expect(paid).toBe(0);
      expect(readXCollectorStatus(root)).toMatchObject({ status: "partial", stopReason: "pricing_unverified", collected: 0, lastCompletedAt: null });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
test("returned media, poll and place resources settle conservatively and deduplicate softly", async () => {
  const root = mkdtempXBudget(join(tmpdir(), "desk-x-priced-")); let now = at, count = 0;
  try {
    const run = () => collectX({ dataDir: root, settings, wallNow: () => now, getToken: () => "synthetic-tariff-bearer", fetch: (async input => {
      const u = new URL(String(input)); if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: "100", username: "fixture_a" } });
      expect(u.searchParams.get("expansions")).not.toMatch(/article\.|poll/);
      const post = { id: snowflake(now - 60000), text: "Synthetic resource accounting.", created_at: new Date(now - 60000).toISOString(), attachments: { media_keys: ["3_101"], poll_ids: ["501"] }, geo: { place_id: "abc123" } };
      count++;
      // Polls/places are not requested; if returned nevertheless they still cost.
      return Response.json({ data: [post], includes: { media: [{ media_key: "3_101", type: "video" }], polls: [{ id: "501", options: [{ position: 1, label: "A", votes: 0 }, { position: 2, label: "B", votes: 0 }], end_datetime: "2026-10-31T12:00:00Z", voting_status: "open", duration_minutes: 1440 }], places: [{ id: "abc123", name: "Synthetic place" }] }, meta: { result_count: 1 } });
    }) as typeof fetch });
    expect(await run()).toMatchObject({ status: "complete", conservativeUnits: 300, expectedSoftDedupUnits: 300, pricedMediaResources: 1, pricedPollResources: 1, pricedPlaceResources: 1 });
    now += 300001;
    expect(await run()).toMatchObject({ status: "complete", conservativeUnits: 500, expectedSoftDedupUnits: 350 });
    const saved = await records(root), holds = saved.filter(r => (r.event as any).type === "reserve").map(r => (r.event as any).reservation);
    expect(holds.filter(r => r.kind === "post").map(r => r.units)).toEqual([10000, 10000]); expect(count).toBe(2);
    expect(xPostsFromRecords(saved)).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("pricing stops preserve each account's cursor and first repaired run catches the missing hours", async () => {
  const root = mkdtempXBudget(join(tmpdir(), "desk-x-catchup-")); let now = at, stopped = false, phase = 0;
  const names = ["fixture_a", "fixture_b"], ids = ["100", "200"];
  const cursors: { account: number; since: string }[] = [];
  try {
    const run = () => collectX({ dataDir: root, settings: { ...settings, handles: names }, completeCapture: true, wallNow: () => now, getToken: () => "synthetic-tariff-bearer", fetch: (async input => {
      const u = new URL(String(input));
      if (u.hostname === "console.x.com") return Response.json(stopped ? { ...tariff, defaultCost: .001 } : tariff);
      if (u.pathname.includes("/by/username/")) { const i = names.indexOf(u.pathname.split("/").at(-1)!); return Response.json({ data: { id: ids[i], username: names[i] } }); }
      const i = u.searchParams.get("query")!.includes("fixture_a") ? 0 : 1;
      const since = u.searchParams.get("since_id")!; if (phase) cursors.push({ account: i, since });
      const times = phase ? [at + 60000 + i * 1000, at + 120000 + i * 1000] : [at - (i + 1) * 60000];
      const posts = times.map(t => ({ id: snowflake(t), text: "Synthetic catch-up source.", article: { plain_text: "Synthetic complete article body.", cover_media: "3_999", media_entities: ["3_998"] }, created_at: new Date(t).toISOString(), author_id: ids[i] })).filter(p => BigInt(p.id) > BigInt(since) && BigInt(p.id) < BigInt(u.searchParams.get("until_id")!));
      return Response.json({ data: posts, meta: { result_count: posts.length } });
    }) as typeof fetch });
    expect(await run()).toMatchObject({ status: "complete", collected: 2 });
    const before = await records(root);
    const savedCursors = new Map(before.flatMap(r => { const e = r.event as any; return e.historyCovered ? [[e.historyCovered.userId, e.historyCovered.since] as const] : []; }));
    expect(savedCursors.size).toBe(2);
    now = at + 3 * 3600000; stopped = true;
    expect(await run()).toMatchObject({ stopReason: "pricing_unverified", requests: 0, collected: 0 });
    expect(await records(root)).toEqual(before);
    stopped = false; phase = 1;
    expect(await run()).toMatchObject({ status: "complete", collected: 4 });
    expect(new Set(cursors.map(c => c.account)).size).toBe(2);
    for (const c of cursors) expect(c.since).toBe(savedCursors.get(ids[c.account]!));
    expect(xPostsFromRecords(await records(root))).toHaveLength(6);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

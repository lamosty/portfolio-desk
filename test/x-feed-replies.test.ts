import { collectX, runXArchive } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { xBackfillPlanFromRecords, xPostsFromRecords, type XFeedOptions } from "../src/data/x-feed";
import { X_EXPANSIONS } from "../src/data/x-feed-media";
import { XFeedStore } from "../src/data/x-feed-store";
import { parseXBackfillArgs } from "../scripts/backfill-x";

const now = Date.parse("2026-10-18T12:00:00Z");
const settings = { enabled: true, handles: ["fixture_a", "fixture_b"], monthlyBudgetUsd: 5, cadenceMinutes: 5 };
const post = (at = now - 60000, sequence = 0) => ({ id: (((BigInt(at) - 1288834974657n) << 22n) + BigInt(sequence)).toString(), author_id: "100", text: "Synthetic publication", created_at: new Date(at).toISOString() });
const empty = () => Response.json({ data: [], meta: { result_count: 0 } });
async function records(root: string) {
  const store = new XFeedStore(root, true);
  try { expect(await store.lock(new AbortController().signal)).toBe(true); return store.load(() => {}, false); }
  finally { await store.close(); }
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-replies-")), calls: URL[] = [];
  let time = now;
  let handler: (url: URL) => Response = empty;
  const options: XFeedOptions = { completeCapture: true, dataDir: root, settings, wallNow: () => time, getToken: () => "synthetic-replies-credential",
    fetch: (async (input: any) => {
      const url = new URL(input);
      if (url.hostname === "console.x.com") return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } });
      if (url.pathname.includes("/by/username/")) return Response.json({ data: { id: url.pathname.endsWith("fixture_a") ? "100" : "200", username: url.pathname.split("/").at(-1) } });
      expect(url.pathname).toBe("/2/tweets/search/all"); calls.push(url); return handler(url);
    }) as typeof fetch };
  return { root, calls, options, handler: (fn: typeof handler) => { handler = fn; }, advance: () => { time += 300001; }, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("live queries include replies only for named accounts, without changing complete expansions or reservations", async () => {
  const f = fixture(), own = post(), quote = { ...post(now - 120000), author_id: "300" };
  try {
    f.handler(url => {
      expect(url.searchParams.get("max_results")).toBe("10");
      expect(url.searchParams.get("expansions")).toBe(X_EXPANSIONS);
      expect(url.searchParams.has("exclude")).toBe(false);
      expect(url.searchParams.has("start_time")).toBe(false);
      expect(url.searchParams.has("end_time")).toBe(false);
      const query = url.searchParams.get("query");
      if (query!.startsWith("from:fixture_a")) {
        expect(query).toBe("from:fixture_a -is:retweet -is:reply");
        return Response.json({ data: [{ ...own, referenced_posts: [{ type: "quoted", id: quote.id }] }], includes: { posts: [quote] }, meta: { result_count: 1 } });
      }
      expect(query).toBe("from:fixture_b -is:retweet"); return empty();
    });
    const result = await collectX({ ...f.options, settings: { ...settings, replyHandles: ["FIXTURE_B"] } });
    expect(result).toMatchObject({ status: "complete", requests: 4, collected: 1, conservativeUnits: 300, expectedSoftDedupUnits: 300, uncertainUnits: 0 });
    const saved = await records(f.root);
    expect(saved.filter(r => (r.event as any).reservation?.kind === "post").map(r => (r.event as any).reservation.maximum)).toEqual([20, 20]);
    expect(xPostsFromRecords(saved)[0]!.includes!.posts![0]!.id).toBe(quote.id);
    expect(saved.some(r => (r.event as any).type === "primary-author-response")).toBe(false);
  } finally { f.clean(); }
});

test("adding and removing reply handles advances empty windows without re-fetching completed coverage", async () => {
  const f = fixture();
  try {
    for (const replyHandles of [undefined, ["FIXTURE_A"], []]) {
      const cfg = { ...settings, handles: ["fixture_a"], ...(replyHandles ? { replyHandles } : {}) };
      expect(await collectX({ ...f.options, settings: cfg })).toMatchObject({ status: "complete", collected: 0 });
      expect(f.calls.at(-1)!.searchParams.get("query")).toBe(`from:fixture_a -is:retweet${replyHandles?.length ? "" : " -is:reply"}`);
      if (f.calls.length > 1) expect(BigInt(f.calls.at(-1)!.searchParams.get("since_id")!)).toBe(BigInt(f.calls.at(-2)!.searchParams.get("until_id")!) - 1n);
      f.advance();
    }
    expect(f.calls).toHaveLength(3);
    const saved = await records(f.root), backfill = parseXBackfillArgs(["--handles", "fixture_a", "--days", "60", "--archive-id", "fixture-plan", "--max-spend-usd", "1"], now);
    const before = xBackfillPlanFromRecords(saved, settings, backfill, now);
    expect(xBackfillPlanFromRecords(saved, { ...settings, replyHandles: ["fixture_a"] }, backfill, now)).toEqual(before);
  } finally { f.clean(); }
});

test("changing reply policy mid-window resumes decreasing ID gaps and preserves all paid posts", async () => {
  const f = fixture(), rows = Array.from({ length: 25 }, (_, i) => post(now - 60000, i)).reverse(), seen = new Set<string>();
  try {
    f.handler(url => {
      const eligible = rows.filter(p => BigInt(p.id) > BigInt(url.searchParams.get("since_id")!) && BigInt(p.id) < BigInt(url.searchParams.get("until_id")!));
      const page = eligible.slice(0, 10);
      for (const p of page) { expect(seen.has(p.id)).toBe(false); seen.add(p.id); }
      return Response.json({ data: page, meta: { result_count: page.length, ...(eligible.length > page.length ? { next_token: "older-" + page.at(-1)!.id } : {}) } });
    });
    expect(await collectX({ ...f.options, settings: { ...settings, handles: ["fixture_a"], replyHandles: ["fixture_a"] } })).toMatchObject({ status: "partial", collected: 20 });
    f.advance();
    expect(await collectX({ ...f.options, settings: { ...settings, handles: ["fixture_a"] } })).toMatchObject({ status: "complete", collected: 5, conservativeUnits: 1350, expectedSoftDedupUnits: 1350, uncertainUnits: 0 });
    expect(f.calls.map(url => url.searchParams.get("query"))).toEqual(["from:fixture_a -is:retweet", "from:fixture_a -is:retweet", "from:fixture_a -is:retweet -is:reply"]);
    f.advance();
    expect(await collectX({ ...f.options, settings: { ...settings, handles: ["fixture_a"], replyHandles: ["fixture_a"] } })).toMatchObject({ status: "complete", collected: 0 });
    expect(xPostsFromRecords(await records(f.root))).toHaveLength(25);
  } finally { f.clean(); }
});

test("originals-only history uses ordinary search, existing archive allowance and coverage, independently of live reply handles", async () => {
  const f = fixture();
  try {
    const backfill = parseXBackfillArgs(["--handles", "fixture_a", "--days", "60", "--archive-id", "fixture-originals", "--max-spend-usd", "0.51", "--originals-only"], now);
    const own = post(now - 20 * 86400000), quote = { ...post(now - 21 * 86400000), author_id: "300" };
    f.handler(url => {
      expect(url.searchParams.get("query")).toBe("from:fixture_a -is:retweet -is:reply");
      expect(url.searchParams.get("expansions")).toBe(X_EXPANSIONS);
      return Response.json({ data: [{ ...own, referenced_posts: [{ type: "quoted", id: quote.id }] }], includes: { posts: [quote] }, meta: { result_count: 1, next_token: "older" } });
    });
    const options = { ...f.options, settings: { ...settings, replyHandles: ["fixture_a"] }, backfill };
    expect(await runXArchive(options)).toMatchObject({ status: "budget", collected: 1, archiveUnits: 200, conservativeUnits: 0, uncertainUnits: 0, expectedSoftDedupUnits: 200 });
    expect(f.calls).toHaveLength(1);
    const saved = await records(f.root);
    expect(saved.filter(r => (r.event as any).type === "response" && (r.event as any).timeline?.coverage)).toHaveLength(1);
    expect(saved.some(r => (r.event as any).type.startsWith("primary-author"))).toBe(false);
    expect((saved.find(r => (r.event as any).reservation?.kind === "post")!.event as any).reservation).toMatchObject({ maximum: 20, archive: { id: "fixture-originals", limitUnits: 5100 } });
    expect(xBackfillPlanFromRecords(saved, settings, backfill, now).endpoint).toBe("/2/tweets/search/all");
  } finally { f.clean(); }
});

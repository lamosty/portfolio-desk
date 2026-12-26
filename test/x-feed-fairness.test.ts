import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { setDefaultTimeout, expect, test } from "bun:test";
import {rmSync, readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X_LIMITS, xFeedSettings, xPostsFromRecords, xSkipsFromRecords } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";

// Multi-account disk and media fixtures exceed five seconds under the low-priority runner.
setDefaultTimeout(30_000);

const token = "synthetic-fairness-bearer", user = (i: number) => (9007199254740993n + BigInt(i)).toString();
const handles = (n: number) => Array.from({ length: n }, (_, i) => `fixture_${i}`);
const cfg = (n = 17) => ({ enabled: true, handles: handles(n), monthlyBudgetUsd: 100, cadenceMinutes: 5 });
function fixture(n = 17) {
  const root = mkdtempSync(join(tmpdir(), "desk-x-fair-")); let wall = Date.parse("2026-10-14T12:00:00Z");
  const calls: URL[] = [];
  const row = (i: number, u: URL, page = 0) => ({ id: (9100000000000000000n + BigInt(i * 1000 + 100 - page)).toString(), text: "Synthetic short prefix.", note_post: { text: "Synthetic complete long text. ".repeat(30) }, created_at: new Date(Date.parse(u.searchParams.get("end_time")!) - 1000).toISOString() });
  const index = (u: URL) => u.pathname.includes("/by/username/") ? Number(u.pathname.split("_").at(-1)) : Array.from({ length: 26 }, (_, i) => i).find(i => user(i) === u.pathname.split("/")[3])!;
  const normal = (u: URL): Response => u.pathname.includes("/by/username/") ? Response.json({ data: { id: user(index(u)), username: `fixture_${index(u)}` } }) : Response.json(u.searchParams.has("since_id") ? { meta: { result_count: 0 } } : { data: [row(index(u), u)], meta: { result_count: 1 } });
  let handler: (u: URL) => Response | Promise<Response> = normal;
  const run = (settings = cfg(n), extra: any = {}) => collectX({ dataDir: root, settings, getToken: () => token, wallNow: () => wall, fetch: (async (u: any) => { const url = new URL(u); calls.push(url); return handler(url); }) as typeof fetch, ...extra });
  const records = async () => { const s = new XFeedStore(root); try { expect(await s.lock(new AbortController().signal)).toBe(true); return s.load(() => {}); } finally { await s.close(); } };
  return { root, run, calls, row, index, normal, records, handler: (h: typeof handler) => { handler = h; }, advance: (ms = 300001) => { wall += ms; }, clean: () => rmSync(root, { recursive: true, force: true }) };
}
test("17 good accounts and full25 supported; one failed lookup is skipped once while later accounts collect", async () => {
  expect(xFeedSettings(cfg(25))!.handles).toHaveLength(25); expect(() => xFeedSettings(cfg(26))).toThrow("X feed settings are invalid.");
  const f = fixture(); try {
    f.handler(u => u.pathname.endsWith("fixture_7") ? new Response("Synthetic unavailable", { status: 404 }) : f.normal(u));
    const result = await f.run(); expect(result).toMatchObject({ status: "partial", collected: 16, requests: 33, skippedAccounts: 1, skipReasons: { lookup_unavailable: 1 }, uncertainUnits: 100 });
    expect(f.calls.filter(u => u.pathname.endsWith("fixture_7"))).toHaveLength(1); expect(f.calls.some(u => u.pathname === `/2/users/${user(16)}/tweets`)).toBe(true);
    const saved = await f.records(); expect(xPostsFromRecords(saved)).toHaveLength(16); expect(xSkipsFromRecords(saved)).toEqual([{ source: "x", poster: "fixture_7", reason: "lookup_unavailable", attemptedAt: "2026-10-14T12:00:00.000Z" }]);
    expect(JSON.stringify(result)).not.toContain("fixture_"); expect(JSON.stringify(saved)).not.toContain(token); expect((await f.run()).status).toBe("cadence"); expect(f.calls).toHaveLength(33);
    f.advance(); f.handler(f.normal); expect((await f.run()).status).toBe("complete"); expect(xSkipsFromRecords(await f.records())).toEqual([]);
  } finally { f.clean(); }
});
test("one failed timeline retains its frozen pending window, no paid retry, and later good accounts progress", async () => {
  const f = fixture(); try {
    f.handler(u => u.pathname === `/2/users/${user(7)}/tweets` ? new Response("Synthetic unavailable", { status: 404 }) : f.normal(u));
    const result = await f.run(); expect(result).toMatchObject({ status: "partial", collected: 16, skippedAccounts: 1, uncertainUnits: 10000, skipReasons: { timeline_unavailable: 1 } });
    const failed = f.calls.filter(u => u.pathname === `/2/users/${user(7)}/tweets`); expect(failed).toHaveLength(1); expect(f.calls.some(u => u.pathname === `/2/users/${user(16)}/tweets`)).toBe(true);
    f.advance(); f.handler(f.normal); expect((await f.run()).status).toBe("complete");
    const retried = f.calls.filter(u => u.pathname === failed[0]!.pathname); expect(retried).toHaveLength(2); expect(retried[1]!.searchParams.get("end_time")).toBe(failed[0]!.searchParams.get("end_time")); expect(retried[1]!.searchParams.get("start_time")).toBe(failed[0]!.searchParams.get("start_time"));
    expect(xPostsFromRecords(await f.records())).toHaveLength(17); expect(xSkipsFromRecords(await f.records())).toEqual([]);
  } finally { f.clean(); }
});
test("prolific first account gets two pages, all later accounts progress; exact cursor/window resumes without high-water skip", async () => {
  const f = fixture(); try {
    f.handler(u => {
      if (u.pathname !== `/2/users/${user(0)}/tweets` || u.searchParams.has("since_id")) return f.normal(u);
      const page = Number(u.searchParams.get("pagination_token")?.split("-")[1] ?? 0);
      return Response.json({ data: [f.row(0, u, page)], meta: { result_count: 1, ...(page < 3 ? { next_token: `cursor-${page + 1}` } : {}) } });
    });
    const first = await f.run(); expect(first).toMatchObject({ status: "partial", collected: 18, requests: 35, skipReasons: { timeline_slice_pending: 1 } });
    const initial = f.calls.filter(u => u.pathname === `/2/users/${user(0)}/tweets`); expect(initial).toHaveLength(2); expect(f.calls.some(u => u.pathname === `/2/users/${user(16)}/tweets`)).toBe(true);
    f.advance(); expect((await f.run()).status).toBe("complete");
    const second = f.calls.filter(u => u.pathname === initial[0]!.pathname); expect(second).toHaveLength(4); expect(second[2]!.searchParams.get("pagination_token")).toBe("cursor-2");
    for (const u of second) { expect(u.searchParams.get("end_time")).toBe(initial[0]!.searchParams.get("end_time")); expect(u.searchParams.get("start_time")).toBe(initial[0]!.searchParams.get("start_time")); expect(u.searchParams.has("since_id")).toBe(false); }
    const saved = await f.records(); expect(xPostsFromRecords(saved)).toHaveLength(20); expect(xPostsFromRecords(saved)[0]!.post.note_post!.text.length).toBeGreaterThan(280);
    f.advance(); expect((await f.run()).status).toBe("complete"); const next = f.calls.filter(u => u.pathname === initial[0]!.pathname).at(-1)!; expect(next.searchParams.get("since_id")).toBe(f.row(0, initial[0]!).id); expect(next.searchParams.has("pagination_token")).toBe(false);
  } finally { f.clean(); }
});
test("durable turn advances after overall timeout; later accounts start first on a fresh run", async () => {
  const f = fixture(3); let monotonic = 0; try {
    f.handler(u => { if (u.pathname === `/2/users/${user(0)}/tweets`) monotonic = X_LIMITS.runMs + 1; return f.normal(u); });
    expect((await f.run(cfg(3), { monotonicNow: () => monotonic })).status).toBe("bounded"); expect(f.calls).toHaveLength(2);
    expect((await f.records()).filter(r => (r.event as any).type === "turn").at(-1)!.event).toMatchObject({ key: "handle:fixture_0" });
    f.advance(); monotonic = 0; f.handler(f.normal); f.calls.length = 0; expect((await f.run(cfg(3), { monotonicNow: () => monotonic })).status).toBe("complete");
    expect(f.calls[0]!.pathname).toBe("/2/users/by/username/fixture_1"); expect(f.calls.some(u => u.pathname === `/2/users/${user(2)}/tweets`)).toBe(true);
  } finally { f.clean(); }
});
test("complete25-member list fits bounded pagination; no username lookup and cached membership remains reusable", async () => {
  const f = fixture(25); try {
    f.handler(u => {
      if (!u.pathname.includes("/lists/")) return f.normal(u);
      const page = Number(u.searchParams.get("pagination_token") ?? 0), users = Array.from({ length: 5 }, (_, j) => ({ id: user(page * 5 + j), username: `fixture_${page * 5 + j}` }));
      return Response.json({ data: users, meta: { result_count: 5, ...(page < 4 ? { next_token: String(page + 1) } : {}) } });
    });
    const settings = { ...cfg(0), listId: "999" }; expect(await f.run(settings)).toMatchObject({ status: "complete", requests: 30, collected: 25 });
    expect(f.calls.filter(u => u.pathname.includes("/lists/"))).toHaveLength(5); expect(f.calls.some(u => u.pathname.includes("/by/username/"))).toBe(false);
    f.advance(); expect((await f.run(settings)).status).toBe("complete"); expect(f.calls.filter(u => u.pathname.includes("/lists/"))).toHaveLength(5);
    expect(xPostsFromRecords(await f.records())).toHaveLength(25);
  } finally { f.clean(); }
});
test("decoded secret, cancelled ownership, storage damage and exhausted budget stop globally, not as account skips", async () => {
  for (const mode of ["secret", "cancel", "storage", "budget"]) {
    const f = fixture(3), controller = new AbortController(); try {
      f.handler(u => {
        if (mode === "cancel") controller.abort();
        if (mode === "storage") { renameSync(join(f.root, "x-feed/records"), join(f.root, "x-feed/old-records")); mkdirSync(join(f.root, "x-feed/records"), { mode: 0o700 }); }
        if (mode === "secret" && u.pathname.includes("/by/username/")) { const escaped = Array.from(token).map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join(""); return new Response(`{"data":{"id":"${user(0)}","username":"fixture_0","nested":{"value":"${escaped}"}}}`); }
        return f.normal(u);
      });
      const result = await f.run({ ...cfg(3), monthlyBudgetUsd: mode === "budget" ? .0001 : 100 }, { signal: controller.signal });
      expect(result.status).toBe(mode === "budget" ? "budget" : "unavailable"); expect(result.skippedAccounts).toBe(0); expect(f.calls).toHaveLength(mode === "budget" ? 0 : 1);
      expect(JSON.stringify(result)).not.toContain(token); expect(f.calls.some(u => u.pathname.endsWith("fixture_1"))).toBe(false);
    } finally { f.clean(); }
  }
});
test("old response records without fairness fields replay unchanged, then accept additive new turns", async () => {
  const original = fixture(1), target = fixture(1); try {
    await original.run(cfg(1)); const old = (await original.records()).filter(r => !["turn", "account-skip"].includes((r.event as any).type)).map(r => { const e = structuredClone(r.event) as any; delete e.accountKey; return e; });
    const s = new XFeedStore(target.root); try { await s.lock(new AbortController().signal); s.load(() => {}); for (const e of old) s.append(e, () => {}); } finally { await s.close(); }
    const before = await target.records(), bytes = readdirSync(join(target.root, "x-feed/records")).sort().map(n => readFileSync(join(target.root, "x-feed/records", n), "utf8"));
    expect(xPostsFromRecords(before)).toHaveLength(1); expect(xSkipsFromRecords(before)).toEqual([]); target.advance(); expect((await target.run(cfg(1))).status).toBe("complete");
    const after = readdirSync(join(target.root, "x-feed/records")).sort().slice(0, bytes.length).map(n => readFileSync(join(target.root, "x-feed/records", n), "utf8")); expect(after).toEqual(bytes);
  } finally { original.clean(); target.clean(); }
});

test("25 configured handles finish within the bounded run; IDs remain exact strings", async () => {
  const f = fixture(25); try {
    expect(await f.run(cfg(25))).toMatchObject({ status: "complete", requests: 50, collected: 25, skippedAccounts: 0 });
    expect(f.calls.length).toBeLessThanOrEqual(X_LIMITS.requests); const raw = xPostsFromRecords(await f.records());
    expect(raw.map(p => p.userId)).toEqual(Array.from({ length: 25 }, (_, i) => user(i))); expect(raw.every(p => typeof p.post.id === "string")).toBe(true);
  } finally { f.clean(); }
});
test("initial20-page ceiling stays quarantined per account while later good sources continue", async () => {
  const f = fixture(3); try {
    f.handler(u => {
      if (u.pathname !== `/2/users/${user(0)}/tweets`) return f.normal(u);
      const page = Number(u.searchParams.get("pagination_token") ?? 0);
      return Response.json({ data: [f.row(0, u, page)], meta: { result_count: 1, next_token: String(page + 1) } });
    });
    for (let run = 0; run < 10; run++) { expect((await f.run(cfg(3))).status).toBe("partial"); f.advance(); }
    expect(f.calls.filter(u => u.pathname === `/2/users/${user(0)}/tweets`)).toHaveLength(20);
    const before = f.calls.length; expect(await f.run(cfg(3))).toMatchObject({ status: "partial", requests: 2, skippedAccounts: 1, skipReasons: { timeline_page_limit: 1 } });
    expect(f.calls.slice(before).map(u => u.pathname)).toEqual([`/2/users/${user(1)}/tweets`, `/2/users/${user(2)}/tweets`]);
    expect(f.calls.filter(u => u.pathname === `/2/users/${user(0)}/tweets`)).toHaveLength(20);
    expect((await f.records()).filter(r => (r.event as any).timeline?.userId === user(0)).at(-1)!.event).toMatchObject({ timeline: { pending: { pages: 20 } } });
  } finally { f.clean(); }
});
test("26-member refresh is refused without replacing the prior complete25-member cache", async () => {
  const f = fixture(25); let excess = false; try {
    f.handler(u => {
      if (!u.pathname.includes("/lists/")) return f.normal(u);
      const page = Number(u.searchParams.get("pagination_token") ?? 0), count = page === 5 ? 1 : 5;
      return Response.json({ data: Array.from({ length: count }, (_, j) => ({ id: user(page * 5 + j), username: `fixture_${page * 5 + j}` })), meta: { result_count: count, ...(page < (excess ? 5 : 4) ? { next_token: String(page + 1) } : {}) } });
    });
    const settings = { ...cfg(0), listId: "999" }; expect((await f.run(settings)).status).toBe("complete"); excess = true; f.advance(X_LIMITS.listReuseMs + 300001);
    const before = f.calls.length, result = await f.run(settings); expect(result).toMatchObject({ status: "partial", collected: 0, uncertainUnits: 500 });
    const later = f.calls.slice(before); expect(later.filter(u => u.pathname.includes("/lists/"))).toHaveLength(6); expect(later.filter(u => u.pathname.includes("/tweets"))).toHaveLength(25); expect(later.some(u => u.pathname === `/2/users/${user(25)}/tweets`)).toBe(false);
    const complete = (await f.records()).filter(r => (r.event as any).list?.complete); expect(complete).toHaveLength(1); expect((complete[0]!.event as any).list.complete.users).toHaveLength(25);
  } finally { f.clean(); }
});

import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { setDefaultTimeout, expect, test } from "bun:test";
import {rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { X_TIMELINE_FIELDS, X_EXPANSIONS } from "../src/data/x-feed-media";
import { xFeedSettings, X_LIMITS, X_PRICES, xPostsFromRecords } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";

// Lock/fsync and child-process fixtures need room under the low-priority test runner.
setDefaultTimeout(30_000);

const token = "synthetic-x-bearer-never-log", uid = "9007199254740993", pid = "9007199254740995";
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 5 };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-test-")); let now = Date.parse("2026-10-14T12:00:00Z");
  const calls: { url: URL; init: RequestInit }[] = [];
  let handler = (u: URL): Response | Promise<Response> => u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: u.pathname.split("/").at(-1) } }) : Response.json({ data: [post(pid, u)], meta: { result_count: 1 } });
  const fake = (async (input: any, init: any) => { const url = new URL(input); calls.push({ url, init }); return handler(url); }) as unknown as typeof fetch;
  const run = (cfg: any = settings, extra: any = {}) => collectX({ dataDir: root, settings: cfg, getToken: () => token, fetch: fake, wallNow: () => now, ...extra });
  return { root, calls, run, advance: (ms = 300001) => { now += ms; }, setNow: (at: string) => { now = Date.parse(at); }, handler: (h: typeof handler) => { handler = h; }, clean: () => rmSync(root, { recursive: true, force: true }) };
}
function post(id: string, u: URL, text = "Synthetic original post.") { return { id, text, created_at: new Date(Date.parse(u.searchParams.get("end_time")!) - 1000).toISOString(), edit_history_tweet_ids: [id] }; }
async function records(root: string) { const s = new XFeedStore(root); try { expect(await s.lock(new AbortController().signal)).toBe(true); return s.load(() => {}); } finally { await s.close(); } }
test("absent/disabled settings do zero network/storage/token work; enabled settings are bounded and fixed errors never echo", async () => {
  const f = fixture(); try {
    for (const cfg of [undefined, { enabled: false, handles: ["invalid/private"] }]) expect((await collectX({dataDir:f.root,settings:cfg,getToken:()=>{throw Error("must not read");},fetch:(()=>{throw Error("must not fetch");}) as unknown as typeof fetch})).status).toBe("disabled");
    expect(f.calls).toHaveLength(0); expect(existsSync(join(f.root, "x-feed/records"))).toBe(false);
    expect(xFeedSettings({ ...settings, monthlyBudgetUsd: .1001 })!.budgetUnits).toBe(1001);
    for (const bad of [{ ...settings, handles: [] }, { ...settings, handles: ["bad/path"] }, { ...settings, handles: ["same", "SAME"] }, { ...settings, handles: Array(11).fill("x") }, { ...settings, listId: "9007199254740993x" }, { ...settings, monthlyBudgetUsd: NaN }, { ...settings, monthlyBudgetUsd: 0 }, { ...settings, monthlyBudgetUsd: .00001 }, { ...settings, monthlyBudgetUsd: 1001 }, { ...settings, cadenceMinutes: 4 }, { ...settings, cadenceMinutes: 10081 }, { ...settings, cadenceMinutes: 5.5 }]) expect(() => xFeedSettings(bad)).toThrow("X feed settings are invalid.");
  } finally { f.clean(); }
});
test("reply handles are optional, case-insensitive, unique and drawn only from explicit follows", () => {
  expect(xFeedSettings(settings)!.replyHandles).toEqual([]);
  expect(xFeedSettings({ ...settings, handles: ["Fixture_A"], replyHandles: ["FIXTURE_A"] })!.replyHandles).toEqual(["fixture_a"]);
  for (const replyHandles of ["fixture_a", null, ["not_followed"], ["fixture_a", "FIXTURE_A"], ["bad/path"], [42]]) {
    expect(() => xFeedSettings({ ...settings, replyHandles } as any)).toThrow("X feed settings are invalid.");
  }
  expect(() => xFeedSettings({ ...settings, handles: [], listId: "123", replyHandles: ["fixture_a"] })).toThrow("X feed settings are invalid.");
});
test("exact official GET query/auth, integer charges, cached user IDs, raw original evidence and cadence", async () => {
  const f = fixture(); try {
    const result = await f.run(); expect(result).toMatchObject({ status: "complete", requests: 2, collected: 1, conservativeUnits: 150, uncertainUnits: 0, expectedSoftDedupUnits: 150 });
    expect(f.calls.map(c => c.url.pathname)).toEqual(["/2/users/by/username/fixture_a", `/2/users/${uid}/tweets`]);
    expect(Object.fromEntries(f.calls[1]!.url.searchParams)).toMatchObject({ exclude: "replies,retweets", "post.fields": X_TIMELINE_FIELDS, max_results: "20" });
    expect(f.calls.every(c => c.init.method === "GET" && c.init.redirect === "manual" && new Headers(c.init.headers).get("authorization") === `Bearer ${token}` && (c.url.pathname.includes("/tweets") ? c.url.searchParams.get("expansions") === X_EXPANSIONS : !c.url.searchParams.has("expansions")))).toBe(true);
    expect((await f.run()).status).toBe("cadence"); expect(f.calls).toHaveLength(2);
    const raw = xPostsFromRecords(await records(f.root)); expect(raw).toHaveLength(1); expect(raw[0]).toMatchObject({ source: "x", poster: "fixture_a", userId: uid, post: { id: pid, text: "Synthetic original post.", edit_history_tweet_ids: [pid] } });
    expect(readdirSync(join(f.root, "x-feed/records")).every(n => !readFileSync(join(f.root, "x-feed/records", n), "utf8").includes(token))).toBe(true);
    f.advance(); f.handler(u => { expect(u.pathname).toBe(`/2/users/${uid}/tweets`); expect(u.searchParams.get("since_id")).toBe(pid); return Response.json({ meta: { result_count: 0 } }); });
    expect((await f.run()).status).toBe("complete"); expect(f.calls).toHaveLength(3);
  } finally { f.clean(); }
});
test("worst-case reservation is durable before paid start, stops at cap; pagination resumes ORIGINAL window without skipping", async () => {
  const f = fixture(); try {
    let timeline = 0;
    f.handler(u => {
      const files = readdirSync(join(f.root, "x-feed/records")), last = JSON.parse(readFileSync(join(f.root, "x-feed/records", files.sort().at(-1)!), "utf8")); expect(last.event.type).toBe("reserve");
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
      timeline++; return Response.json({ data: [post(pid, u)], meta: { result_count: 1, next_token: "page2" } });
    });
    const first = await f.run({ ...settings, monthlyBudgetUsd: 1.01 }); expect(first).toMatchObject({ status: "budget", requests: 2, collected: 1, conservativeUnits: 150 }); expect(timeline).toBe(1);
    const original = f.calls[1]!.url; f.advance();
    f.handler(u => { expect(u.searchParams.get("pagination_token")).toBe("page2"); expect(u.searchParams.has("since_id")).toBe(false); expect(u.searchParams.get("start_time")).toBe(original.searchParams.get("start_time")); expect(u.searchParams.get("end_time")).toBe(original.searchParams.get("end_time")); return Response.json({ data: [post("9007199254740994", u)], meta: { result_count: 1 } }); });
    // Owner explicitly raises the finite cap for the next one-shot invocation.
    expect((await f.run({ ...settings, monthlyBudgetUsd: 1.03 })).status).toBe("complete");
    f.advance(); f.handler(u => { expect(u.searchParams.get("since_id")).toBe(pid); expect(u.searchParams.has("pagination_token")).toBe(false); return Response.json({ meta: { result_count: 0 } }); });
    expect((await f.run()).status).toBe("complete"); expect(xPostsFromRecords(await records(f.root)).map(p => p.post.id)).toEqual([pid, "9007199254740994"]);
  } finally { f.clean(); }
});
test("unknown response loss keeps full reservation on restart/month rollover; no retry in run and no overspend", async () => {
  const f = fixture(); try {
    f.handler(() => { throw Error(`${token} fixture_a private response`); });
    const first = await f.run({ ...settings, monthlyBudgetUsd: .015 }); expect(first).toMatchObject({ status: "partial", requests: 1, conservativeUnits: 100, uncertainUnits: 100, skippedAccounts: 1 }); expect(JSON.stringify(first)).not.toContain(token); expect(JSON.stringify(first)).not.toContain("fixture_a");
    f.advance(); expect((await f.run({ ...settings, monthlyBudgetUsd: .015 })).status).toBe("budget"); expect(f.calls).toHaveLength(1);
    f.setNow("2026-11-01T12:00:00Z"); expect((await f.run({ ...settings, monthlyBudgetUsd: .015 })).status).toBe("budget"); expect(f.calls).toHaveLength(1);
  } finally { f.clean(); }
});
test("raw global dedup is distinct from conservative paid duplicate cost and daily expected soft dedup", async () => {
  const f = fixture(); try {
    let n = 0; f.handler(u => u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [post(pid, u)], meta: { result_count: 1, ...(++n === 1 ? { next_token: "next" } : {}) } }));
    const first = await f.run(); expect(first).toMatchObject({ status: "complete", collected: 1, conservativeUnits: 200, expectedSoftDedupUnits: 150 }); expect(xPostsFromRecords(await records(f.root))).toHaveLength(1);
    // A different timeline can return the already globally retained post.
    f.advance(); f.handler(u => u.pathname.includes("/by/username/") ? Response.json({ data: { id: "9007199254740996", username: "fixture_b" } }) : Response.json({ data: [post(pid, u)], meta: { result_count: 1 } }));
    const second = await f.run({ ...settings, handles: ["fixture_b"] }); expect(second).toMatchObject({ collected: 0, conservativeUnits: 350, expectedSoftDedupUnits: 250 });
    f.setNow("2026-10-15T12:00:00Z"); f.handler(u => u.pathname.includes("/by/username/") ? Response.json({ data: { id: "9007199254740997", username: "fixture_c" } }) : Response.json({ data: [post(pid, u)], meta: { result_count: 1 } })); const third = await f.run({ ...settings, handles: ["fixture_c"] }); expect(third).toMatchObject({status:"complete",collected:0,conservativeUnits:500,expectedSoftDedupUnits:400});
    expect(xPostsFromRecords(await records(f.root))).toHaveLength(1);
  } finally { f.clean(); }
});
test("literal UTC-month edge reserves both possible charge months and settled state remains conservative",async()=>{
  const f=fixture();try{
    f.setNow("2026-10-31T23:59:55Z");f.handler(u=>{
      if(u.pathname.includes("/by/username/")){f.setNow("2026-11-01T00:00:01Z");return Response.json({data:{id:uid,username:"fixture_a"}});}
      return Response.json({data:[post(pid,u)],meta:{result_count:1}});
    });
    const r=await f.run();expect(r).toMatchObject({status:"complete",conservativeUnits:150,uncertainUnits:0});
    const events=(await records(f.root)).map(r=>r.event as any),reserve=events.find(e=>e.type==="reserve").reservation;
    expect(reserve.months).toEqual(["2026-10","2026-11"]);expect(events.find(e=>e.type==="response").settled.at).toBe(Date.parse("2026-11-01T00:00:01Z"));
  }finally{f.clean();}
});
test("per-account two-page slice leaves original backfill/since cursor pending instead of advancing",async()=>{
  for(const initial of [true,false]){
    const f=fixture();try{
      if(!initial){await f.run();f.advance();f.calls.length=0;}
      let page=0;f.handler(u=>u.pathname.includes("/by/username/")?Response.json({data:{id:uid,username:"fixture_a"}}):Response.json({data:[],meta:{result_count:0,next_token:`page-${++page}`}}));
      const r=await f.run({...settings,monthlyBudgetUsd:10});expect(r.status).toBe("partial");expect(r.requests).toBe(initial?3:2);expect(page).toBe(2);expect(r.skipReasons).toEqual({timeline_slice_pending:1});
      const events=(await records(f.root)).map(r=>r.event as any),last=events.filter(e=>e.timeline).at(-1).timeline;
      expect(last.pending.pages).toBe(2);expect(last.pending.since).toBe(initial?undefined:pid);expect(last.since).toBeUndefined();
    }finally{f.clean();}
  }
});
test("list fully paginated weekly cache, partial refresh failure keeps only previous complete membership", async () => {
  const f = fixture(); const cfg = { ...settings, handles: [], listId: "999" }; try {
    let cycle = 0;
    f.handler(u => {
      if (u.pathname.includes("/lists/")) return Response.json(u.searchParams.has("pagination_token") ? { data: [{ id: uid, username: "fixture_a" }], meta: { result_count: 1 } } : { data: [], meta: { result_count: 0, next_token: "123" } });
      return Response.json({ meta: { result_count: 0 } });
    });
    expect((await f.run(cfg)).status).toBe("complete"); const paidLists = f.calls.filter(c => c.url.pathname.includes("/lists/")); expect(paidLists).toHaveLength(2); expect(paidLists[0]!.url.searchParams.get("max_results")).toBe("5");
    f.advance(); expect((await f.run(cfg)).status).toBe("complete"); expect(f.calls.filter(c => c.url.pathname.includes("/lists/")).length).toBe(2);
    f.advance(X_LIMITS.listReuseMs); f.handler(u => {
      if (u.pathname.includes("/lists/")) { if (++cycle === 1) return Response.json({ data: [{ id: "888", username: "fixture_b" }], meta: { result_count: 1, next_token: "456" } }); throw Error("synthetic response lost"); }
      expect(u.pathname).toBe(`/2/users/${uid}/tweets`); return Response.json({ meta: { result_count: 0 } });
    });
    const last = await f.run(cfg); expect(last.uncertainUnits).toBe(500); expect(xPostsFromRecords(await records(f.root))).toEqual([]);
    f.advance(); expect((await f.run(cfg)).requests).toBe(1); expect(cycle).toBe(2);
  } finally { f.clean(); }
});
test("same process/cross process lock admits only one run; cancelled held request owns no late writes", async () => {
  const f = fixture(), controller = new AbortController(); let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(r => { entered = r; }); try {
    f.handler(async () => { entered(); await new Promise<void>(r => { release = r; }); return Response.json({ data: { id: uid, username: "fixture_a" } }); });
    const run = f.run(settings, { signal: controller.signal }); await ready; expect((await f.run()).status).toBe("busy"); expect(f.calls).toHaveLength(1);
    controller.abort(); const result = await run; expect(result).toMatchObject({ status: "unavailable", uncertainUnits: 100 }); const before = readdirSync(join(f.root, "x-feed/records")).length; release(); await new Promise(r => setTimeout(r, 20)); expect(readdirSync(join(f.root, "x-feed/records"))).toHaveLength(before);
  } finally { f.clean(); }
});
test("redirect/secret-bearing/malformed/oversized/partial/error responses stay uncertain without echo", async () => {
  for (const mode of ["redirect", "secret", "malformed", "large", "wrong", "errors"]) {
    const f = fixture(); try {
      f.handler(() => mode === "redirect" ? new Response("private", { status: 302, headers: { location: "https://other.invalid" } }) : mode === "secret" ? Response.json({ data: { id: uid, username: "fixture_a", name: token } }) : mode === "malformed" ? new Response("{") : mode === "large" ? new Response("x".repeat(X_LIMITS.responseBytes + 1)) : mode === "wrong" ? Response.json({ data: { id: Number(uid), username: "fixture_a" } }) : Response.json({ data: { id: uid, username: "fixture_a" }, errors: [{ detail: token }] }));
      expect(await f.run()).toMatchObject({ status: mode === "secret" || mode === "errors" ? "unavailable" : "partial", requests: 1, uncertainUnits: 100 }); expect(f.calls).toHaveLength(1);
    } finally { f.clean(); }
  }
});
test("bounded run/request/page work; month/day rollover keeps settled costs dated and reserves both possible months", async () => {
  const f = fixture(); try {
    let monotonic = 0; f.handler(() => { monotonic = X_LIMITS.runMs + 1; return Response.json({ data: { id: uid, username: "fixture_a" } }); });
    expect((await f.run(settings, { monotonicNow: () => monotonic })).status).toBe("bounded"); expect(f.calls).toHaveLength(1);
    f.setNow("2026-11-01T12:00:00Z"); f.handler(u => u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ meta: { result_count: 0 } })); expect((await f.run()).conservativeUnits).toBe(200); // prior unknown carried conservatively, plus new user
    expect(X_PRICES.post).toBe(50); expect(X_PRICES.user).toBe(100);
  } finally { f.clean(); }
});

test("decoded Unicode-escaped bearer in post text, nested values or keys never settles or persists", async () => {
  for (const mode of ["text", "nested-value", "nested-key", "note-text", "ordinary"]) {
    const f = fixture(); try {
      f.handler(u => {
        if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
        const row: any = post(pid, u);
        if (mode === "note-text") row.note_post = { text: `before ${token} after` };
        if (mode === "text") row.text = `before ${token} after`;
        if (mode === "nested-value") row.evidence = [{ nested: { value: `before ${token} after` } }];
        if (mode === "nested-key") row.evidence = [{ nested: { [`before ${token} after`]: "ordinary" } }];
        // Escape only in the mocked wire bytes, preserving the exact decoded bearer.
        const escaped = Array.from(token).map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
        const raw = JSON.stringify({ data: [row], meta: { result_count: 1 } }).replaceAll(token, escaped);
        expect(raw).not.toContain(token); return new Response(raw);
      });
      const result = await f.run(), saved = await records(f.root);
      expect(result).toMatchObject(mode === "ordinary" ? { status: "complete", requests: 2, collected: 1, uncertainUnits: 0 } : { status: "unavailable", requests: 2, collected: 0, conservativeUnits: 10100, uncertainUnits: 10000 });
      expect(saved.filter(r => (r.event as any).type === "response")).toHaveLength(mode === "ordinary" ? 2 : 1);
      expect(xPostsFromRecords(saved)).toHaveLength(mode === "ordinary" ? 1 : 0);
      expect(JSON.stringify(saved)).not.toContain(token); expect(JSON.stringify(result)).not.toContain(token);
    } finally { f.clean(); }
  }
});
test("failed initial list stays partial inside weekly gate and starts trial only after complete membership", async () => {
  for (const withHandle of [false, true]) {
    const f = fixture(), cfg = { ...settings, handles: withHandle ? ["fixture_a"] : [], listId: "999" }; try {
      f.handler(u => {
        if (u.pathname.includes("/lists/")) throw Error("synthetic lost list response");
        return u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ meta: { result_count: 0 } });
      });
      expect((await f.run(cfg)).status).toBe("partial"); f.advance();
      expect(await f.run(cfg)).toMatchObject({ status: "partial", requests: withHandle ? 1 : 0, uncertainUnits: 500 });
      expect(f.calls.filter(c => c.url.pathname.includes("/lists/"))).toHaveLength(1);
      expect((await records(f.root)).some(r => (r.event as any).type === "enabled")).toBe(false);
      f.advance(X_LIMITS.listReuseMs); f.handler(u => u.pathname.includes("/lists/") ? Response.json({ data: [{ id: uid, username: "fixture_a" }], meta: { result_count: 1 } }) : Response.json({ meta: { result_count: 0 } }));
      expect((await f.run(cfg)).status).toBe("complete");
      const enabled = (await records(f.root)).filter(r => (r.event as any).type === "enabled"); expect(enabled).toHaveLength(1);
      f.advance(); expect((await f.run(cfg)).status).toBe("complete");
      expect((await records(f.root)).filter(r => (r.event as any).type === "enabled")).toEqual(enabled);
    } finally { f.clean(); }
  }
});

test("optional long-post text is bounded and validated before settlement while raw original is retained", async () => {
  for (const note of [undefined, { text: "Synthetic long text. ".repeat(30) }, { text: "x".repeat(40000) }, null, [], {}, { text: 9 }, { text: "" }, { text: "x".repeat(40001) }] as any[]) {
    const f = fixture(); try {
      const valid = note === undefined || typeof note?.text === "string" && note.text.length > 0 && note.text.length <= 40000;
      f.handler(u => u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [{ ...post(pid, u, "Synthetic short prefix."), ...(note === undefined ? {} : { note_post: note }) }], meta: { result_count: 1 } }));
      const result = await f.run(), saved = await records(f.root);
      expect(result).toMatchObject(valid ? { status: "complete", collected: 1, uncertainUnits: 0 } : { status: "partial", collected: 0, uncertainUnits: 10000 });
      const raw = xPostsFromRecords(saved); expect(raw).toHaveLength(valid ? 1 : 0);
      if (valid) { expect(raw[0]!.post.text).toBe("Synthetic short prefix."); expect(raw[0]!.post.note_post).toEqual(note); }
      expect(f.calls[1]!.url.searchParams.get("post.fields")).toBe(X_TIMELINE_FIELDS);
    } finally { f.clean(); }
  }
});

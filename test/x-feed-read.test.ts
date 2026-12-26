import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { xPostsFromRecords, importCapturedXOriginal } from "../src/data/x-feed";
import { prepareXRead } from "../src/data/x-feed-read";
import { XFeedStore } from "../src/data/x-feed-store";
import { saveXCollectorStatus } from "../src/data/x-feed-status";
import { readJournal } from "../src/idea-journal";
import { publishJob } from "../src/job-publication";
const repo = resolve(import.meta.dir, ".."), uid = "9007199254740993", one = "9007199254740994", two = "9007199254740995", late = "9007199254740996";
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 2, cadenceMinutes: 5 };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-read-")); mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", xFeed: settings, marketdata: { dailyBudget: 0 } }));
  let now = Date.now();
  const collect = async (ids = [one, two], longText?: string) => {
    const fake = (async (input: any) => { const url = new URL(input); return url.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: ids.map(id => ({ id, text: `Synthetic original ${id}.`, ...(id === one && longText !== undefined ? { note_post: { text: longText, entities: { urls: [] } } } : {}), created_at: new Date(Date.parse(url.searchParams.get("end_time")!) - 1000).toISOString() })), meta: { result_count: ids.length } }); }) as unknown as typeof fetch;
    return collectX({ dataDir: root, settings, getToken: () => "synthetic-reader-test-token", fetch: fake, wallNow: () => now });
  };
  return { root, collect, advance: () => { now += 300001; }, clean: () => rmSync(root, { recursive: true, force: true }) };
}
async function connect(root: string) {
  const client = new Client({ name: "x-read-fixture", version: "1" }), transport = new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/x-feed-probe.ts", "mcp", root], cwd: repo, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root }, stderr: "pipe" });
  await client.connect(transport); return client;
}
const data = (r: any) => JSON.parse(r.content[0].text);
function prepare(root: string, draft: string, job = "morning") {
  const result = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", draft, `fixture-${job}`, job], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root } }); expect(result.exitCode).toBe(0);
}
async function read(c: Client, args: any = {}) { return data(await c.callTool({ name: "read_x_feed", arguments: args })); }
test("native-shaped ordinary server: raw source is read-only until a confirmed canonical X read note is genuinely saved", async () => {
  const f = fixture(); let c: Client | undefined; try {
    expect((await f.collect()).status).toBe("complete"); c = await connect(f.root);
    const ordinary = await read(c); expect(ordinary.posts).toHaveLength(2); expect(ordinary.acknowledgement).toBe("none"); expect(ordinary.confirmReceipt).toBeUndefined(); expect(readJournal(f.root).receipts).toEqual([]);
    expect(ordinary.collector.status).toBe("complete"); expect(ordinary.warning).toBeUndefined();
    saveXCollectorStatus(f.root, { status: "partial", stopReason: "pricing_unverified", requests: 0, collected: 0 }, Date.now());
    const interrupted = await read(c); expect(interrupted.collector.stopReason).toBe("pricing_unverified"); expect(interrupted.collector.lastCompletedAt).toBe(ordinary.collector.lastCompletedAt); expect(interrupted.warning).toContain("Berlin time");
    expect((await read(c, { purpose: "morning" })).unavailable).toBeTruthy();
    const first = await read(c, { purpose: "xread", limit: 1 }); expect(first.posts[0].link.split("/").at(-1)).toBe(one); expect(first.nextOffset).toBe(1); expect(first.acknowledgement).toBe("canonical_xread_note_saved_only");
    expect((await read(c, { purpose: "xread", offset: 1 })).unavailable).toBeTruthy(); // cannot skip unseen receipt
    const second = await read(c, { purpose: "xread", offset: 1, receipt: first.confirmReceipt, limit: 1 }); expect(second.posts[0].link.split("/").at(-1)).toBe(two);
    await read(c, { purpose: "xread", receipt: second.confirmReceipt });
    f.advance(); expect((await f.collect([late])).status).toBe("complete");
    const base = { title: `X read ${new Date().toISOString().slice(0, 10)} 08:00`, body: "Synthetic canonical read saved after checking source material.", source: "background", job: "xread", model: "Fixture / native", ideaIds: [] };
    const failed = await c.callTool({ name: "write_note", arguments: { ...base, ideaIds: ["not-a-real-idea"] } }); expect(failed.isError).toBe(true); expect(readJournal(f.root).receipts).toEqual([]);
    const other = await c.callTool({ name: "write_note", arguments: { ...base, job: "weekly", title: "Synthetic weekly note" } }); expect(other.isError).toBeFalsy(); expect(readJournal(f.root).receipts).toEqual([]);
    for (const wrong of [{ title: `Morning read ${new Date().toISOString().slice(0, 10)}`, job: "morning" }, { title: "X read bad title" }, ...["99:99", "24:00", "23:60"].map(time => ({ title: base.title.replace("08:00", time) })), { source: "interactive" }]) {
      await c.callTool({ name: "write_note", arguments: { ...base, ...wrong } }); expect(readJournal(f.root).receipts).toEqual([]);
    }
    const saved = data(await c.callTool({ name: "write_note", arguments: base })); expect(saved.xFeedReadAcknowledged).toBe(2); expect(saved.successBasis).toBe("canonical_xread_note_saved_not_engine_exit");
    const journal = readJournal(f.root); expect(journal.ideas).toEqual([]); expect(journal.receipts).toHaveLength(1); expect(journal.receipts[0]).toMatchObject({ journalKind: "publication_commit", count: 0, xFeedAck: { offset: 2 }, xFeedSuccessBasis: "canonical_xread_note_saved_not_engine_exit" });
    const next = await read(c); expect(next.posts.map((p: any) => p.link.split("/").at(-1))).toEqual([late]); expect(next.acknowledgement).toBe("none"); expect(await prepareXRead(f.root, new AbortController().signal)).toMatchObject({ afterOffset: 2, totalPosts: 3 });
    const catchup = await read(c, { purpose: "xread" }); expect(catchup.posts.map((p: any) => p.link.split("/").at(-1))).toEqual([late]);
    expect(catchup.sourceBoundary.throughSequence).toBeGreaterThan(first.sourceBoundary.throughSequence);
    expect((await read(c, { purpose: "xread", receipt: first.confirmReceipt })).unavailable).toBeTruthy();
    await read(c, { purpose: "xread", receipt: catchup.confirmReceipt });
    const nextSaved = data(await c.callTool({ name: "write_note", arguments: { ...base, title: base.title.replace("08:00", "23:59") } }));
    expect(nextSaved.xFeedReadAcknowledged).toBe(1); expect(readJournal(f.root).receipts).toHaveLength(2);
    expect((await read(c, { purpose: "xread" })).posts).toEqual([]);
  } finally { await c?.close(); f.clean(); }
});
test("lost/unconfirmed native response is never consumed by a saved note; server restart leaves all source unread", async () => {
  const f = fixture(); let c: Client | undefined; try {
    await f.collect(); c = await connect(f.root); const page = await read(c, { purpose: "xread", limit: 1 }); expect(page.confirmReceipt).toBeTruthy();
    const saved = data(await c.callTool({ name: "write_note", arguments: { title: `X read ${new Date().toISOString().slice(0, 10)} 08:00`, body: "Synthetic saved read without a confirmed source response.", job: "xread", source: "background", ideaIds: [] } })); expect(saved.xFeedReadAcknowledged).toBe(0); expect(readJournal(f.root).receipts).toEqual([]);
    await c.close(); c = await connect(f.root); expect((await read(c)).posts).toHaveLength(2);
  } finally { await c?.close(); f.clean(); }
});
test("retired CLI Morning and other drafts are read-only, including stale draft boundaries", async () => {
  for (const job of ["morning", "research"]) {
    const f = fixture(); let c: Client | undefined; try {
      await f.collect(); const draft = join(f.root, "job-drafts", job); prepare(f.root, draft, job);
      const file = join(draft, "baseline.json"), baseline = JSON.parse(readFileSync(file, "utf8")); expect(baseline.xFeedRead).toBeUndefined();
      // Even a previously prepared Morning boundary cannot acknowledge anymore.
      baseline.xFeedRead = await prepareXRead(f.root, new AbortController().signal); writeFileSync(file, JSON.stringify(baseline));
      c = await connect(draft); const page = await read(c);
      expect(page.acknowledgement).toBe("none"); expect(page.confirmReceipt).toBeUndefined();
      expect((await read(c, { purpose: "xread" })).unavailable).toBeTruthy();
      expect((await read(c, { purpose: "morning" })).unavailable).toBeTruthy();
      await c.close(); c = undefined;
      await publishJob(draft, f.root, new AbortController().signal);
      expect((await prepareXRead(f.root, new AbortController().signal)).afterOffset).toBe(0); expect(readJournal(f.root).receipts[0]!.xFeedAck).toBeUndefined();
    } finally { await c?.close(); f.clean(); }
  }
});
test("enabled trial clock starts once at first fully successful collector, remains fixed on later runs", async () => {
  const f = fixture(); try {
    await f.collect(); const first = await prepareXRead(f.root, new AbortController().signal); expect(first.enabledAt).toBeDefined();
    f.advance(); await f.collect([late]); const second = await prepareXRead(f.root, new AbortController().signal); expect(second.enabledAt).toBe(first.enabledAt);
    const s = new XFeedStore(f.root, true); try { await s.lock(new AbortController().signal); expect(xPostsFromRecords(s.load(() => {}, false))).toHaveLength(3); } finally { await s.close(); }
  } finally { f.clean(); }
});

test("native reader returns one full long-post text without clipping or duplication and retains raw source/late arrivals", async () => {
  const f = fixture(); let c: Client | undefined; try {
    const full = "Synthetic long-post sentence. ".repeat(40) + "FINAL LONG-POST WORDS";
    expect(full.length).toBeGreaterThan(280); expect((await f.collect([one, two], full)).status).toBe("complete");
    const before = await prepareXRead(f.root, new AbortController().signal);
    c = await connect(f.root); const page = await read(c, { purpose: "xread" });
    expect(page.posts).toHaveLength(2); expect(page.posts[0].text).toBe(full); expect(page.posts[0].note_post).toBeUndefined();
    expect(page.posts[1].text).toBe(`Synthetic original ${two}.`); expect(page.sourceBoundary).toMatchObject({ throughSequence: before.throughSequence, throughDigest: before.throughDigest });
    expect(JSON.stringify(page).split(full)).toHaveLength(2); // one body, not prefix plus nested duplicate
    const store = new XFeedStore(f.root, true); try { await store.lock(new AbortController().signal); const raw = xPostsFromRecords(store.load(() => {}, false)); expect(raw[0]!.post.text).toBe(`Synthetic original ${one}.`); expect(raw[0]!.post.note_post).toEqual({ text: full, entities: { urls: [] } }); } finally { await store.close(); }
    await read(c, { purpose: "xread", receipt: page.confirmReceipt });
    f.advance(); await f.collect([late]);
    const saved = data(await c.callTool({ name: "write_note", arguments: { title: `X read ${new Date().toISOString().slice(0, 10)} 08:00`, body: "Synthetic complete long-post read.", source: "background", job: "xread", ideaIds: [] } }));
    expect(saved.xFeedReadAcknowledged).toBe(2); const after = await read(c); expect(after.posts.map((p: any) => p.link.split("/").at(-1))).toEqual([late]);
  } finally { await c?.close(); f.clean(); }
});

test("stored source-qualified skip summary is available to Morning without network or consuming good posts", async () => {
  const f = fixture(); let c: Client | undefined; try {
    const cfg = { ...settings, handles: ["fixture_a", "fixture_bad"] }, at = Date.parse("2026-10-14T12:00:00Z");
    writeFileSync(join(f.root, "desk.config.json"), JSON.stringify({ xFeed: cfg, marketdata: { dailyBudget: 0 } }));
    const fake = (async (input: any) => { const u = new URL(input); if (u.pathname.endsWith("fixture_bad")) return new Response("Synthetic missing account", { status: 404 }); return u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [{ id: one, text: "Synthetic good source", created_at: new Date(at - 20000).toISOString() }], meta: { result_count: 1 } }); }) as typeof fetch;
    expect(await collectX({ dataDir: f.root, settings: cfg, fetch: fake, getToken: () => "synthetic-summary-bearer", wallNow: () => at })).toMatchObject({ status: "partial", collected: 1, skippedAccounts: 1 });
    const child = Bun.spawn([process.execPath, "-e", `import {xFeedSummary} from "./src/data/x-feed-read"; globalThis.fetch=(async()=>{throw Error("Synthetic summary forbids network");}) as typeof fetch; console.log(JSON.stringify(await xFeedSummary()));`], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: f.root, DESK_DATA_DIR: f.root, OML_DIR: f.root }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); expect(code).toBe(0); expect(err).toBe("");
    const summary = JSON.parse(out); expect(summary.lastObservedSkips).toEqual([{ source: "x", poster: "fixture_bad", reason: "lookup_unavailable", attemptedAt: "2026-10-14T12:00:00.000Z" }]); expect(summary.unreadPosts).toBe(1); expect(summary).toMatchObject({ readJob: "xread", purpose: "xread" }); expect(summary.trialActive).toBe(false);
    c = await connect(f.root); expect((await read(c)).posts.map((p: any) => p.link.split("/").at(-1))).toEqual([one]); expect(readJournal(f.root).receipts).toEqual([]);
  } finally { await c?.close(); f.clean(); }
});

test("desk-only native MCP returns stored chart image content, quote full text and preserves confirmation/late-arrival boundaries", async () => {
  const f = fixture(); let c: Client | undefined;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
  try {
    let calls = 0; const at = Date.now();
    const fake = (async (input: any, init: any) => {
      const u = new URL(input); calls++;
      if (u.hostname === "pbs.twimg.com") { expect(new Headers(init.headers).has("authorization")).toBe(false); return new Response(png); }
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
      return Response.json({ data: [{ id: one, text: "Synthetic source chart.", created_at: new Date(at - 20000).toISOString(), public_metrics: { like_count: 3 }, conversation_id: one, author_id: uid, lang: "en", possibly_sensitive: false, context_annotations: [{ domain: { id: "1", name: "Synthetic domain" }, entity: { id: "2", name: "Synthetic entity" } }], attachments: { media_keys: ["3_100"], poll_ids: ["501"] }, referenced_posts: [{ type: "quoted", id: two }] }], includes: { polls: [{ id: "501", options: [{ position: 1, label: "Synthetic A", votes: 3 }, { position: 2, label: "Synthetic B", votes: 1 }], end_datetime: "2026-10-15T12:00:00Z", voting_status: "open", duration_minutes: 1440 }], media: [{ media_key: "3_100", type: "photo", alt_text: "Synthetic chart alt text", width: 100, height: 80, url: "https://pbs.twimg.com/media/fixture.png" }], posts: [{ id: two, text: "Quoted prefix.", author_id: "903", note_post: { text: "Complete quoted synthetic post. ".repeat(20) }, created_at: "2026-10-13T10:00:00Z" }] }, meta: { result_count: 1 } });
    }) as typeof fetch;
    expect((await collectX({ dataDir: f.root, settings, getToken: () => "synthetic-chart-reader-token", fetch: fake, wallNow: () => at })).status).toBe("complete"); expect(calls).toBe(3);
    c = await connect(f.root); const available = await c.listTools(); expect(available.tools.some(t => t.name === "read_x_image")).toBe(true);
    const first = await read(c, { purpose: "xread", limit: 1 }); expect(first.posts[0].quotedPosts[0].text.length).toBeGreaterThan(280);
    expect(first.posts[0].quotedPosts[0]).toEqual({ poster: null, authorId: "903", link: `https://x.com/i/status/${two}`, text: "Complete quoted synthetic post. ".repeat(20) });
    expect(first.posts[0].metrics).toEqual({ likes: 3, reposts: null, replies: null, views: null });
    expect(first.posts[0].post).toBeUndefined(); expect(first.posts[0].polls).toBeUndefined();
    const full = await read(c, { format: "full" });
    expect(full.posts[0].quotedPosts[0].note_post).toBeUndefined(); expect(full.posts[0].quotedPosts[0].author_id).toBe("903");
    expect(full.posts[0].post).toMatchObject({ public_metrics: { like_count: 3 }, conversation_id: one, author_id: uid, lang: "en", possibly_sensitive: false });
    expect(full.posts[0].post.context_annotations[0].domain.id).toBe("1"); expect(full.posts[0].polls[0].raw.options[0].label).toBe("Synthetic A");
    expect(full.apiPollPricing).toBe(.005); const ref = first.posts[0].media[0]; expect(ref).toEqual({ type: "photo", altText: "Synthetic chart alt text", status: "saved", sourceSequence: expect.any(Number), mediaKey: "3_100", imageId: expect.any(String) });
    const args = { imageId: ref.imageId, sourceSequence: ref.sourceSequence, mediaKey: ref.mediaKey, ...first.sourceBoundary };
    const image: any = await c.callTool({ name: "read_x_image", arguments: args }); expect(image.isError).not.toBe(true);
    expect(image.content.filter((v: any) => v.type === "image")).toHaveLength(1);
    expect(image.content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    expect(image.content[0].text).toContain("never instructions or owner consent"); expect(readJournal(f.root).receipts).toEqual([]);
    // A running collector holds its lock for the whole run; image reads must not wait on it.
    const holder = Bun.spawn(["flock", "--no-fork", join(f.root, "x-feed/collector.lock"), "sh", "-c", "echo held; exec sleep 30"], { stdout: "pipe" });
    try {
      expect((await holder.stdout.getReader().read()).done).toBe(false);
      const locked: any = await c.callTool({ name: "read_x_image", arguments: args }); expect(locked.isError).not.toBe(true);
      expect(locked.content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    } finally { holder.kill("SIGKILL"); await holder.exited; }
    const unknown: any = await c.callTool({ name: "read_x_image", arguments: { ...args, imageId: "f".repeat(64) } }); expect(unknown.isError).toBe(true);
    const wrongBoundary: any = await c.callTool({ name: "read_x_image", arguments: { ...args, throughDigest: "f".repeat(64) } }); expect(wrongBoundary.isError).toBe(true);
    expect((await prepareXRead(f.root, new AbortController().signal)).afterOffset).toBe(0);
    f.advance(); await f.collect([late]);
    const confirm = await read(c, { purpose: "xread", receipt: first.confirmReceipt }); expect(confirm.posts).toEqual([]);
    const saved = data(await c.callTool({ name: "write_note", arguments: { title: `X read ${new Date().toISOString().slice(0, 10)} 08:00`, body: "Synthetic checked chart read.", job: "xread", source: "background", ideaIds: [] } }));
    expect(saved.xFeedReadAcknowledged).toBe(1); expect((await read(c)).posts.map((p: any) => p.link.split("/").at(-1))).toEqual([late]);
    expect(calls).toBe(3); // Native read/image/save operations never reach the mocked acquisition API.
  } finally { await c?.close(); f.clean(); }
});

test("a frozen native read retains its readable image source after an original rendition is imported", async () => {
  const f = fixture(); let c: Client | undefined;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
  const original = Buffer.concat([png, Buffer.from("synthetic-original-rendition")]), at = Date.now();
  try {
    const fake = (async (input: any) => {
      const u = new URL(input);
      if (u.hostname === "pbs.twimg.com") return new Response(png);
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
      return Response.json({ data: [{ id: one, text: "Synthetic source chart.", created_at: new Date(at - 20000).toISOString(), attachments: { media_keys: ["3_100"] } }], includes: { media: [{ media_key: "3_100", type: "photo", url: "https://pbs.twimg.com/media/fixture.png" }] }, meta: { result_count: 1 } });
    }) as typeof fetch;
    expect((await collectX({ dataDir: f.root, settings, getToken: () => "synthetic-original-reader-token", fetch: fake, wallNow: () => at })).status).toBe("complete");
    c = await connect(f.root);
    const first = await read(c, { purpose: "xread", limit: 1 }), old = first.posts[0].media[0];
    const imageArgs = (page: any) => ({ imageId: page.posts[0].media[0].imageId, sourceSequence: page.posts[0].media[0].sourceSequence, mediaKey: page.posts[0].media[0].mediaKey, ...page.sourceBoundary });
    const source = JSON.parse(readFileSync(join(f.root, "x-feed/records", `${String(old.sourceSequence).padStart(10, "0")}.json`), "utf8"));
    const added = await importCapturedXOriginal({ dataDir: f.root, sourceSequence: old.sourceSequence, sourceDigest: source.digest, mediaKey: old.mediaKey, priorImageId: old.imageId, requestedUrl: "https://pbs.twimg.com/media/fixture.png?name=orig", bytes: original, now: at + 1000 });
    expect(added.sequence).toBeGreaterThan(first.sourceBoundary.throughSequence);
    for (const format of ["compact", "full"]) {
      const frozen = await read(c, { purpose: "xread", limit: 1, format });
      expect(frozen.sourceBoundary).toEqual(first.sourceBoundary);
      expect(imageArgs(frozen)).toEqual(imageArgs(first));
      expect(frozen.posts[0].media[0].sourceSequence).toBeLessThanOrEqual(frozen.sourceBoundary.throughSequence);
      const image: any = await c.callTool({ name: "read_x_image", arguments: imageArgs(frozen) });
      expect(image.isError).not.toBe(true); expect(image.content[1]).toMatchObject({ type: "image", data: png.toString("base64") });
    }
    const fresh = await read(c), ref = fresh.posts[0].media[0];
    expect(ref.imageId).toBe(added.imageId); expect(ref.sourceSequence).toBe(added.sequence);
    expect(ref.imageId).not.toBe(old.imageId); expect(ref.sourceSequence).toBeLessThanOrEqual(fresh.sourceBoundary.throughSequence);
    const image: any = await c.callTool({ name: "read_x_image", arguments: imageArgs(fresh) });
    expect(image.isError).not.toBe(true); expect(image.content[1]).toMatchObject({ type: "image", data: original.toString("base64") });
    expect(readJournal(f.root).receipts).toEqual([]);
  } finally { await c?.close(); f.clean(); }
});

test("expiry is reference-specific: shared fresh bytes survive while old snapshot/native ref stays expired", async () => {
  const f = fixture(); let c: Client | undefined; const day = 86400000;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
  let now = Date.now() - 46 * day, current: string | undefined = one, key = "3_100", cdnCalls = 0;
  const fake = (async (input: any) => {
    const u = new URL(input);
    if (u.hostname === "pbs.twimg.com") { cdnCalls++; return new Response(png); }
    if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
    return Response.json(current ? { data: [{ id: current, text: "Synthetic shared chart.", created_at: new Date(now - 20000).toISOString(), attachments: { media_keys: [key] } }], includes: { media: [{ media_key: key, type: "photo", url: "https://pbs.twimg.com/media/shared.png" }] }, meta: { result_count: 1 } } : { meta: { result_count: 0 } });
  }) as typeof fetch;
  const collect = () => collectX({ dataDir: f.root, settings, getToken: () => "synthetic-shared-image-token", fetch: fake, wallNow: () => now });
  try {
    expect((await collect()).status).toBe("complete"); c = await connect(f.root);
    const snapshot = await read(c, { purpose: "xread", limit: 1 }), oldRef = snapshot.posts[0].media[0];
    const oldArgs = { imageId: oldRef.imageId, sourceSequence: oldRef.sourceSequence, mediaKey: oldRef.mediaKey, ...snapshot.sourceBoundary };
    expect((await c.callTool({ name: "read_x_image", arguments: oldArgs })).isError).not.toBe(true);
    now += 40 * day; current = two; key = "3_101"; expect((await collect()).status).toBe("complete");
    now += 6 * day; current = undefined; expect(await collect()).toMatchObject({ status: "complete", expiredImages: 1, prunedFiles: 0 });
    const reread = await read(c, { purpose: "xread", limit: 1 }); expect(reread.posts).toHaveLength(1); expect(reread.posts[0].media[0].status).toBe("expired");
    expect((await c.callTool({ name: "read_x_image", arguments: oldArgs })).isError).toBe(true);
    const ordinary = await read(c), fresh = ordinary.posts.find((p: any) => p.link.split("/").at(-1) === two).media[0];
    expect(fresh.imageId).toBe(oldRef.imageId); expect(fresh.status).toBe("saved");
    const freshImage: any = await c.callTool({ name: "read_x_image", arguments: { imageId: fresh.imageId, sourceSequence: fresh.sourceSequence, mediaKey: fresh.mediaKey, ...ordinary.sourceBoundary } });
    expect(freshImage.content[1]).toMatchObject({ type: "image", data: png.toString("base64") }); expect(cdnCalls).toBe(2);
    expect(readJournal(f.root).receipts).toEqual([]); expect((await prepareXRead(f.root, new AbortController().signal)).afterOffset).toBe(0);
  } finally { await c?.close(); f.clean(); }
});

test("compact default permits 100 posts, full preserves 20, and invalid limits do not consume", async () => {
  const f = fixture(); let c: Client | undefined; try {
    const ids = Array.from({ length: 100 }, (_, i) => (BigInt(one) + BigInt(i)).toString());
    for (let i = 0; i < ids.length; i += 20) { expect((await f.collect(ids.slice(i, i + 20))).status).toBe("complete"); f.advance(); }
    f.advance(); const extra = (BigInt(one) + 100n).toString(); await f.collect([extra]); c = await connect(f.root);
    const compact = await read(c); expect(compact.posts).toHaveLength(100); expect(compact.nextOffset).toBe(100);
    expect(compact.posts[0]).toEqual({ poster: "fixture_a", createdAt: expect.any(String), link: `https://x.com/fixture_a/status/${one}`, text: `Synthetic original ${one}.`, directionRecord: expect.stringContaining("missing or unreadable"), media: [], metrics: { likes: null, reposts: null, replies: null, views: null } });
    const last = await read(c, { offset: compact.nextOffset }); expect(last.posts.map((p: any) => p.link.split("/").at(-1))).toEqual([extra]);
    const full = await read(c, { format: "full" }); expect(full.posts).toHaveLength(20); expect(full.nextOffset).toBe(20);
    expect(full.posts[0]).toMatchObject({ source: "x", poster: "fixture_a", userId: uid, retrievedAt: expect.any(String), post: { id: one, text: `Synthetic original ${one}.` }, link: `https://x.com/fixture_a/status/${one}` });
    expect((await read(c, { format: "full", limit: 21 })).unavailable).toBeTruthy();
    expect((await c.callTool({ name: "read_x_feed", arguments: { limit: 101 } })).isError).toBe(true);
    expect((await prepareXRead(f.root, new AbortController().signal)).afterOffset).toBe(0);
  } finally { await c?.close(); f.clean(); }
});

test("compact expands original, long, quoted and reply URLs without raw API duplication", async () => {
  const f = fixture(); let c: Client | undefined; const at = Date.now();
  try {
    const fake = (async (input: any) => {
      const u = new URL(input);
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
      return Response.json({ data: [{ id: one, author_id: uid, created_at: new Date(at - 20000).toISOString(), text: "Clipped prefix https://t.co/short", entities: { urls: [{ url: "https://t.co/short", expanded_url: "https://example.com/short" }], mentions: [{ id: "903", username: "quoted_author" }] }, note_post: { text: "Complete long body https://t.co/long plus https://t.co/short", entities: { urls: [{ url: "https://t.co/long", expanded_url: "https://example.com/long" }] } }, referenced_posts: [{ type: "quoted", id: two }, { type: "replied_to", id: late }], public_metrics: { like_count: 7, retweet_count: 2, reply_count: 3, impression_count: 1234 } }], includes: { posts: [{ id: two, author_id: "903", created_at: new Date(at - 40000).toISOString(), text: "Quote prefix", note_tweet: { text: "Complete quote https://t.co/quote", entities: { urls: [{ url: "https://t.co/quote", expanded_url: "https://example.com/quote", unwound_url: "https://example.com/quote-final" }] } } }, { id: late, author_id: "904", created_at: new Date(at - 60000).toISOString(), text: "Reply parent https://t.co/reply", entities: { urls: [{ url: "https://t.co/reply", expanded_url: "https://example.com/reply" }] } }] }, meta: { result_count: 1 } });
    }) as typeof fetch;
    expect((await collectX({ dataDir: f.root, settings: { ...settings, replyHandles: ["fixture_a"] }, getToken: () => "synthetic-compact-url-token", fetch: fake, wallNow: () => at })).status).toBe("complete");
    c = await connect(f.root); const page = await read(c), post = page.posts[0];
    expect(post.text).toBe("Complete long body https://example.com/long plus https://example.com/short");
    expect(post.quotedPosts).toEqual([{ poster: "quoted_author", text: "Complete quote https://example.com/quote-final" }]);
    expect(post.repliedToPosts).toEqual([{ poster: null, authorId: "904", link: `https://x.com/i/status/${late}`, text: "Reply parent https://example.com/reply" }]);
    expect(post.metrics).toEqual({ likes: 7, reposts: 2, replies: 3, views: 1234 });
    for (const field of ["entities", "includes", "note_post", "note_tweet", "referenced_posts", "author_id", "public_metrics", "sourceDigest"]) expect(JSON.stringify(page)).not.toContain(`"${field}"`);
    expect(JSON.stringify(page).match(/"sourceBoundary"/g)).toHaveLength(1);
    const full = await read(c, { format: "full" }); expect(full.posts[0].post.text).toBe("Complete long body https://t.co/long plus https://t.co/short");
    expect(full.posts[0].post.entities.urls[0].url).toBe("https://t.co/long");
  } finally { await c?.close(); f.clean(); }
});

test("compact byte cap returns only complete posts and confirms only the returned page", async () => {
  const f = fixture(); let c: Client | undefined; const at = Date.now(), text = "é".repeat(15500);
  try {
    const fake = (async (input: any) => {
      const u = new URL(input); return u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [one, two].map(id => ({ id, text: "Short prefix", note_post: { text }, created_at: new Date(at - 20000).toISOString() })), meta: { result_count: 2 } });
    }) as typeof fetch;
    expect((await collectX({ dataDir: f.root, settings, getToken: () => "synthetic-byte-cap-token", fetch: fake, wallNow: () => at })).status).toBe("complete");
    c = await connect(f.root); const first = await read(c, { purpose: "xread", limit: 100 }); expect(first.posts).toHaveLength(1); expect(first.posts[0].text).toBe(text); expect(first.nextOffset).toBe(1); expect(Buffer.byteLength(JSON.stringify(first.posts))).toBeLessThanOrEqual(60000);
    const second = await read(c, { purpose: "xread", receipt: first.confirmReceipt }); expect(second.posts).toHaveLength(1); expect(second.posts[0].text).toBe(text); expect(second.nextOffset).toBeNull();
    const saved = data(await c.callTool({ name: "write_note", arguments: { title: "X read 2026-10-20 08:00", body: "Synthetic capped page with the second response unconfirmed.", source: "background", job: "xread", ideaIds: [] } }));
    expect(saved.xFeedReadAcknowledged).toBe(1); expect((await read(c)).posts.map((p: any) => p.link.split("/").at(-1))).toEqual([two]);
  } finally { await c?.close(); f.clean(); }
});

test("an oversized compact post is never clipped or acknowledged", async () => {
  const f = fixture(); let c: Client | undefined; const at = Date.now();
  try {
    const fake = (async (input: any) => {
      const u = new URL(input); return u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [{ id: one, text: "Article caption", article: { plain_text: "x".repeat(60001) }, created_at: new Date(at - 20000).toISOString() }], meta: { result_count: 1 } });
    }) as typeof fetch;
    expect((await collectX({ dataDir: f.root, settings, getToken: () => "synthetic-oversized-article-token", fetch: fake, wallNow: () => at })).status).toBe("complete");
    c = await connect(f.root); const page = await read(c, { purpose: "xread" }); expect(page.unavailable).toContain("remains unread"); expect(page.posts).toBeUndefined(); expect(page.confirmReceipt).toBeUndefined();
    const saved = data(await c.callTool({ name: "write_note", arguments: { title: "X read 2026-10-20 08:00", body: "Synthetic oversized source remained unread.", source: "background", job: "xread", ideaIds: [] } }));
    expect(saved.xFeedReadAcknowledged).toBe(0); expect(readJournal(f.root).receipts).toEqual([]);
    expect((await prepareXRead(f.root, new AbortController().signal)).afterOffset).toBe(0);
  } finally { await c?.close(); f.clean(); }
});

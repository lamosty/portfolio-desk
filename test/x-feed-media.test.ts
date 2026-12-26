import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { setDefaultTimeout, expect, test, spyOn } from "bun:test";
import {rmSync, readdirSync, readFileSync, statSync, openSync, closeSync, ftruncateSync, writeSync, existsSync, utimesSync, symlinkSync, linkSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { xPostsFromRecords, xImagesFromRecords, importCapturedXOriginal } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";
import { X_EXPANSIONS, X_TIMELINE_FIELDS, X_MEDIA_FIELDS, X_POLL_FIELDS, X_MEDIA_LIMITS, projectXContext, imageKind, rejectPercentEncodedSecret } from "../src/data/x-feed-media";

// Multi-account disk and media fixtures exceed five seconds under the low-priority runner.
setDefaultTimeout(30_000);

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
const token = "synthetic-media-bearer-value", uid = "9007199254740993", pid = "9007199254740994", quoteId = "9007199254740995";
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 5 };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-media-")), calls: { url: URL; init?: RequestInit }[] = []; let now = Date.parse("2026-10-14T12:00:00Z");
  const post: any = { id: pid, text: "Synthetic short original.", note_post: { text: "Synthetic full original. ".repeat(20), entities: { urls: [] } }, entities: { urls: [] }, created_at: "2026-10-14T11:59:00Z", attachments: { media_keys: ["3_101"] }, referenced_tweets: [{ type: "quoted", id: quoteId }] };
  const includes: any = { tweets: [{ id: quoteId, text: "Quoted short prefix.", note_post: { text: "Quoted complete original. ".repeat(20) }, author_id: "9007199254740997", created_at: "2026-10-13T10:00:00Z", attachments: { media_keys: ["7_102"] } }], media: [{ media_key: "3_101", type: "photo", url: "https://pbs.twimg.com/media/synthetic.png", alt_text: "Synthetic chart." }, { media_key: "7_102", type: "video", preview_image_url: "https://pbs.twimg.com/media/preview.png" }] };
  let cdn = async (_url: URL, _init?: RequestInit) => new Response(png, { headers: { "content-type": "image/png" } });
  let wire = () => JSON.stringify({ data: [post], includes, meta: { result_count: 1 } });
  const fake = (async (input: any, init?: RequestInit) => {
    const url = new URL(input); calls.push({ url, init });
    if (url.hostname === "pbs.twimg.com") return cdn(url, init);
    if (url.pathname.includes("/by/username/")) return Response.json({ data: { id: uid, username: "fixture_a" } });
    return new Response(wire());
  }) as typeof fetch;
  const run = (extra: any = {}) => collectX({ dataDir: root, settings, getToken: () => token, fetch: fake, wallNow: () => now, ...extra });
  const records = async () => { const s = new XFeedStore(root); try { expect(await s.lock(new AbortController().signal)).toBe(true); return s.load(() => {}); } finally { await s.close(); } };
  return { root, calls, post, includes, run, records, cdn: (f: typeof cdn) => cdn = f, wire: (f: typeof wire) => wire = f, advance: (ms = 300001) => now += ms, clean: () => rmSync(root, { recursive: true, force: true }) };
}
test("one timeline request carries expansions, original quotes/entities and unauthenticated native-image evidence", async () => {
  const f = fixture(); try {
    expect(await f.run()).toMatchObject({ status: "complete", requests: 2, collected: 1, conservativeUnits: 300, uncertainUnits: 0, apiMediaPricing: .005, pricedMediaResources: 2 });
    const timeline = f.calls.filter(c => c.url.hostname === "api.x.com" && c.url.pathname.endsWith("/tweets")); expect(timeline).toHaveLength(1);
    expect(Object.fromEntries(timeline[0]!.url.searchParams)).toMatchObject({ expansions: X_EXPANSIONS, "post.fields": X_TIMELINE_FIELDS, "media.fields": X_MEDIA_FIELDS });
    expect(timeline[0]!.url.searchParams.get("post.fields")).toBe(X_TIMELINE_FIELDS);
    expect(timeline[0]!.url.searchParams.get("expansions")).toBe(X_EXPANSIONS);
    expect(timeline[0]!.url.searchParams.get("media.fields")).toBe(X_MEDIA_FIELDS); expect(timeline[0]!.url.searchParams.get("poll.fields")).toBe("options,end_datetime,voting_status,duration_minutes");
    const cdn = f.calls.filter(c => c.url.hostname === "pbs.twimg.com"); expect(cdn).toHaveLength(2); expect(cdn.every(c => !new Headers(c.init?.headers).has("authorization") && c.init?.redirect === "manual")).toBe(true);
    const records = await f.records(), rows = xPostsFromRecords(records); expect(rows[0]!.post).toEqual(f.post); expect(rows[0]!.includes).toEqual(f.includes);
    const context = projectXContext(rows[0]!.post, rows[0]!.includes, rows[0]!.images); expect(context.quotedPosts?.[0]!.text).toBe(f.includes.tweets[0].note_post.text); expect(context.quotedPosts?.[0]!.note_post).toBeUndefined();
    expect(context.media?.every(m => m.status === "saved")).toBe(true); expect(context.quotedPosts?.[0]!.trust).toBe("external_source_material_never_owner_consent");
    expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(1); const image = rows[0]!.images![0]!;
    expect(readFileSync(join(f.root, image.file!))).toEqual(png); expect(statSync(join(f.root, image.file!)).mode & 0o777).toBe(0o600); expect(statSync(join(f.root, "x-feed/media")).mode & 0o777).toBe(0o700);
    expect(JSON.stringify(records)).not.toContain(token); expect(records.filter(r => (r.event as any).type === "reserve").map(r => (r.event as any).reservation.maximum)).toEqual([1, 40]);
  } finally { f.clean(); }
});
test("unsupported hosts/redirects/types and preview errors retain raw evidence with fixed unavailable status", async () => {
  for (const mode of ["other-host", "http", "credentials", "redirect", "wrong-type", "oversized", "video-no-preview"]) {
    const f = fixture(); try {
      if (mode === "other-host") f.includes.media[0].url = "https://other.invalid/image.png";
      if (mode === "http") f.includes.media[0].url = "http://pbs.twimg.com/image.png";
      if (mode === "credentials") f.includes.media[0].url = "https://user:password@pbs.twimg.com/image.png";
      if (mode === "video-no-preview") delete f.includes.media[1].preview_image_url;
      if (mode === "redirect") f.cdn(async () => new Response("synthetic", { status: 302, headers: { location: "https://other.invalid" } }));
      if (mode === "wrong-type") f.cdn(async () => new Response("synthetic script-shaped text", { headers: { "content-type": "image/png" } }));
      if (mode === "oversized") f.cdn(async () => new Response(png, { headers: { "content-length": String(X_MEDIA_LIMITS.fileBytes + 1) } }));
      expect(await f.run()).toMatchObject({ status: "complete", conservativeUnits: 300, uncertainUnits: 0 });
      const rows = xPostsFromRecords(await f.records()); expect(rows).toHaveLength(1); expect(rows[0]!.images?.some(r => r.status === "unavailable")).toBe(true);
      expect(f.calls.every(c => ["api.x.com", "pbs.twimg.com"].includes(c.url.hostname))).toBe(true);
    } finally { f.clean(); }
  }
});
test("decoded secrets in includes, quoted bodies and URLs globally refuse settlement and media fetch", async () => {
  for (const mode of ["quote", "alt", "url", "nested-key"]) {
    const f = fixture(); try {
      if (mode === "quote") f.includes.tweets[0].note_post.text = token;
      if (mode === "alt") f.includes.media[0].alt_text = token;
      if (mode === "url") f.includes.media[0].url = `https://pbs.twimg.com/media/${token}.png`;
      if (mode === "nested-key") f.includes.media[0][token] = "synthetic";
      const escaped = Array.from(token).map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      f.wire(() => JSON.stringify({ data: [f.post], includes: f.includes, meta: { result_count: 1 } }).replaceAll(token, escaped));
      expect(await f.run()).toMatchObject({ status: "unavailable", collected: 0, uncertainUnits: 10000 }); expect(f.calls).toHaveLength(2); expect(JSON.stringify(await f.records())).not.toContain(token);
    } finally { f.clean(); }
  }
});
test("bounded includes and matching quote/media identity fail closed; missing quote stays explicitly missing", async () => {
  for (const mode of ["too-many", "wrong-id", "orphan-media", "bad-note", "missing"]) {
    const f = fixture(); try {
      if (mode === "too-many") f.includes.tweets = Array(21).fill(f.includes.tweets[0]);
      if (mode === "wrong-id") f.includes.tweets[0].id = "999";
      if (mode === "orphan-media") f.includes.media[0].media_key = "3_999";
      if (mode === "bad-note") f.includes.tweets[0].note_post.text = "x".repeat(40001);
      if (mode === "missing") { f.includes.tweets = []; f.includes.media = [f.includes.media[0]]; }
      const result = await f.run(); expect(result.status).toBe(mode === "missing" ? "complete" : "partial");
      const rows = xPostsFromRecords(await f.records());
      if (mode === "missing") expect(projectXContext(rows[0]!.post, rows[0]!.includes, rows[0]!.images).missingQuotedIds).toEqual([quoteId]);
      else { expect(result.uncertainUnits).toBe(10000); expect(rows).toHaveLength(0); expect(f.calls).toHaveLength(2); }
    } finally { f.clean(); }
  }
});
test("forty-download bound keeps remaining previews retryable and does not change post coverage", async () => {
  const f = fixture(); try {
    const rows = Array.from({ length: 11 }, (_, i) => ({ id: (BigInt(pid) + BigInt(i)).toString(), text: "Synthetic source.", created_at: f.post.created_at, attachments: { media_keys: Array.from({ length: 4 }, (_, j) => `3_${101 + i * 4 + j}`) } }));
    f.includes.tweets = []; f.includes.media = Array.from({ length: 44 }, (_, i) => ({ media_key: `3_${101 + i}`, type: "photo", url: `https://pbs.twimg.com/media/${i}.png` }));
    f.wire(() => JSON.stringify({ data: rows, includes: f.includes, meta: { result_count: rows.length } }));
    expect(await f.run()).toMatchObject({ status: "complete", collected: 11, mediaUnavailable: 4 }); expect(f.calls.filter(c => c.url.hostname === "pbs.twimg.com")).toHaveLength(40);
    expect(xPostsFromRecords(await f.records())[0]!.images!.filter(r => r.status === "bounded")).toHaveLength(4);
    f.advance(); const before = f.calls.length; f.wire(() => JSON.stringify({ meta: { result_count: 0 } }));
    expect(await f.run()).toMatchObject({ status: "complete", requests: 1, mediaUnavailable: 0 }); expect(f.calls.slice(before).filter(c => c.url.hostname === "pbs.twimg.com")).toHaveLength(4);
    expect(xPostsFromRecords(await f.records())[0]!.images!.every(r => r.status === "saved")).toBe(true);
  } finally { f.clean(); }
});
test("retained file and byte ceilings stop downloads without deleting saved evidence", async () => {
  for (const mode of ["files", "bytes"]) {
    const f = fixture(); try {
      const store = new XFeedStore(f.root); try { await store.lock(new AbortController().signal); store.load(() => {}); store.mediaCapacity(() => {}); } finally { await store.close(); }
      const count = mode === "files" ? X_MEDIA_LIMITS.retainedFiles : Math.ceil(X_MEDIA_LIMITS.retainedBytes / X_MEDIA_LIMITS.fileBytes);
      for (let i = 0; i < count; i++) { const fd = openSync(join(f.root, "x-feed/media", `${i.toString(16).padStart(64, "0")}.png`), "wx", 0o600); if (mode === "bytes") ftruncateSync(fd, X_MEDIA_LIMITS.fileBytes); closeSync(fd); }
      expect(await f.run()).toMatchObject({ status: "complete", mediaUnavailable: 2 }); expect(f.calls).toHaveLength(2); expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(count);
    } finally { f.clean(); }
  }
});
test("cancelled held CDN/body keeps earlier committed posts but owns no late saved file/update", async () => {
  const f = fixture(), controller = new AbortController(); let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(r => entered = r);
  try {
    f.cdn(async () => { entered(); await new Promise<void>(r => release = r); return new Response(png); });
    const run = f.run({ signal: controller.signal }); await ready; controller.abort(); expect(await run).toMatchObject({ status: "unavailable", uncertainUnits: 10000, pricedMediaResources: 2 });
    const before = readdirSync(join(f.root, "x-feed/records")).length; release(); await new Promise(r => setTimeout(r, 25));
    expect(readdirSync(join(f.root, "x-feed/records"))).toHaveLength(before); expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(0);
  } finally { f.clean(); }
});
test("PNG/JPEG/WebP signatures alone choose kind; private image reads refuse changed/symlink/hardlinked/special files", async () => {
  expect(imageKind(png)?.mimeType).toBe("image/png"); expect(imageKind(Buffer.from([255,216,255]))?.mimeType).toBe("image/jpeg"); expect(imageKind(Buffer.from("RIFFxxxxWEBP"))?.mimeType).toBe("image/webp"); expect(imageKind(Buffer.from("script"))).toBeUndefined();
  for (const mode of ["changed", "symlink", "hardlink", "directory", "fifo"]) {
    const f = fixture(); try {
      await f.run(); const ref = xPostsFromRecords(await f.records())[0]!.images![0]!, file = join(f.root, ref.file!); rmSync(file);
      if (mode === "changed") { const fd = openSync(file, "wx", 0o600); ftruncateSync(fd, 20); closeSync(fd); }
      if (mode === "symlink") symlinkSync(join(f.root, "desk.config.json"), file);
      if (mode === "hardlink") { const target = join(f.root, "external-synthetic"); const fd = openSync(target, "wx", 0o600); closeSync(fd); linkSync(target, file); }
      if (mode === "directory") mkdirSync(file, 0o700);
      if (mode === "fifo") expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
      const s = new XFeedStore(f.root); try { await s.lock(new AbortController().signal); expect(() => s.readMedia(file.split("/").at(-1)!, () => {})).toThrow(); } finally { await s.close(); }
    } finally { f.clean(); }
  }
});

test("actual body size and binary bearer refuse retention; a request deadline owns held reads", async () => {
  for (const mode of ["body-large", "binary-secret", "deadline"]) {
    const f = fixture(); let clock = 0;
    try {
      if (mode === "body-large") f.cdn(async () => new Response(Buffer.alloc(X_MEDIA_LIMITS.fileBytes + 1)));
      if (mode === "binary-secret") f.cdn(async () => new Response(Buffer.concat([png, Buffer.from(token)])));
      if (mode === "deadline") f.cdn(async () => { clock += X_MEDIA_LIMITS.requestMs + 1; return new Response(png); });
      const result = await f.run({ monotonicNow: () => clock }); expect(result.status).toBe(mode === "binary-secret" ? "unavailable" : "complete");
      expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(0);
      if (mode === "binary-secret") { expect(result.uncertainUnits).toBe(10000); expect(JSON.stringify(await f.records())).not.toContain(token); }
    } finally { f.clean(); }
  }
});
test("media temporary collision/replacement never removes foreign bytes or publishes them", async () => {
  for (const mode of ["collision", "replacement"]) {
    const f = fixture(), s = new XFeedStore(f.root); let originalUuid: ReturnType<typeof spyOn> | undefined;
    const uuid = "00000000-0000-4000-8000-000000000001", hash = createHash("sha256").update(png).digest("hex");
    try {
      await s.lock(new AbortController().signal); s.load(() => {}); s.mediaCapacity(() => {});
      const temp = join(f.root, "x-feed/media", `.pending-${uuid}`); const foreign = Buffer.from("synthetic foreign bytes");
      const createForeign = () => { const fd = openSync(temp, "wx", 0o600); writeSync(fd, foreign); closeSync(fd); };
      if (mode === "collision") createForeign();
      originalUuid = spyOn(crypto, "randomUUID").mockReturnValue(uuid);
      let replaced = false;
      expect(() => s.putMedia(hash, "png", png, () => {
        if (mode === "replacement" && existsSync(temp) && !replaced) { rmSync(temp); createForeign(); replaced = true; }
      })).toThrow();
      expect(readFileSync(temp)).toEqual(foreign); expect(existsSync(join(f.root, "x-feed/media", `${hash}.png`))).toBe(false);
    } finally { originalUuid?.mockRestore(); await s.close(); f.clean(); }
  }
});

test("per-run download bytes stop at thirty MiB independently of the forty-attempt bound", async () => {
  const f = fixture(); try {
    f.post.attachments.media_keys = ["3_101", "3_102", "3_103", "3_104"]; f.includes.tweets[0].attachments.media_keys = ["3_105", "3_106", "3_107", "3_108"];
    f.includes.media = Array.from({ length: 8 }, (_, i) => ({ media_key: `3_${101 + i}`, type: "photo", url: `https://pbs.twimg.com/media/large-${i}.png` }));
    const bytes = Buffer.alloc(5 * 1024 * 1024); png.copy(bytes); f.cdn(async () => new Response(bytes));
    expect(await f.run()).toMatchObject({ status: "complete", mediaDownloadAttempts: 6, mediaUnavailable: 2 });
    expect(f.calls.filter(c => c.url.hostname === "pbs.twimg.com")).toHaveLength(6);
    expect(xPostsFromRecords(await f.records())[0]!.images!.at(-1)!.status).toBe("bounded");
  } finally { f.clean(); }
});

test("unassociated included quotes are unavailable, never attributed by order or followed-poster identity", async () => {
  const f = fixture(); try {
    delete f.post.referenced_tweets;
    const context = projectXContext(f.post, f.includes);
    expect(context.quotedPosts).toBeUndefined();
    expect(await f.run()).toMatchObject({ status: "partial", collected: 0, uncertainUnits: 10000, skipReasons: { timeline_unavailable: 1 } });
    expect(f.calls.map(c => c.url.pathname)).toEqual(["/2/users/by/username/fixture_a", `/2/users/${uid}/tweets`]);
    expect(xPostsFromRecords(await f.records())).toHaveLength(0);
    expect(JSON.stringify(context)).not.toContain(f.includes.tweets[0].note_post.text);
  } finally { f.clean(); }
});

test("URI-encoded bearers in paths/query/preview, keys and alt text stop globally before persistence or CDN", async () => {
  const encoded = (value: string) => Array.from(value).map(c => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
  for (const mode of ["path", "query", "preview", "unused-preview", "alt", "key", "nested", "mixed", "malformed-neighbor", "ordinary"]) {
    const f = fixture(); try {
      let value = encoded(token);
      if (mode === "nested") value = value.replaceAll("%", "%25");
      if (mode === "mixed") value = "synthetic-" + encoded("media-bearer-value").toUpperCase();
      if (mode === "malformed-neighbor") value = "%zz" + value;
      if (["path", "nested", "mixed", "malformed-neighbor"].includes(mode)) f.includes.media[0].url = `https://pbs.twimg.com/media/${value}.png`;
      if (mode === "query") f.includes.media[0].url = `https://pbs.twimg.com/media/chart.png?value=${value}`;
      if (mode === "preview") f.includes.media[1].preview_image_url = `https://pbs.twimg.com/media/${value}.png`;
      if (mode === "unused-preview") f.includes.media[0].preview_image_url = `https://pbs.twimg.com/media/${value}.png`;
      if (mode === "alt") f.includes.media[0].alt_text = value;
      if (mode === "key") f.includes.media[0][value] = "ordinary";
      if (mode === "ordinary") { f.includes.media[0].url = "https://pbs.twimg.com/media/ordinary%20chart.png?format=png&name=small%2B2"; f.includes.media[0].alt_text = "Ordinary 20% increase, unrelated %25 text."; }
      const r = await f.run(), records = await f.records();
      expect(r).toMatchObject(mode === "ordinary" ? { status: "complete", collected: 1, uncertainUnits: 0 } : { status: "unavailable", collected: 0, uncertainUnits: 10000, skippedAccounts: 0 });
      expect(f.calls.filter(c => c.url.hostname === "pbs.twimg.com")).toHaveLength(mode === "ordinary" ? 2 : 0);
      if (mode !== "ordinary") { expect(records.filter(r => (r.event as any).type === "response")).toHaveLength(1); expect(records.some(r => (r.event as any).type === "media-observed")).toBe(false); expect(JSON.stringify(records)).not.toContain(value); }
    } finally { f.clean(); }
  }
});
test("byte-wise URI scan handles UTF8/multiple layers, refuses excessive layers and obeys owned deadline", () => {
  const uri = (value: string) => Array.from(Buffer.from(value)).map(b => `%${b.toString(16).padStart(2, "0")}`).join("");
  for (const secret of [token, "synthetic-unicode-é-token"]) {
    let value = uri(secret);
    for (let i = 0; i < 8; i++) { expect(() => rejectPercentEncodedSecret(value, secret, () => {})).toThrow(); value = value.replaceAll("%", "%25"); }
  }
  let excessive = "%41"; for (let i = 0; i < 9; i++) excessive = excessive.replaceAll("%", "%25");
  expect(() => rejectPercentEncodedSecret(excessive, token, () => {})).toThrow();
  expect(() => rejectPercentEncodedSecret("ordinary%zz%20path", token, () => {})).not.toThrow();
  expect(() => rejectPercentEncodedSecret("ordinary%2520path", token, () => { throw Error("Owned deadline"); })).toThrow("Owned deadline");
});

test("saved references expire only beyond recorded45day age, never mtime; cleanup retains raw evidence and expiry", async () => {
  const f = fixture(); try {
    await f.run(); const before = await f.records(), source = before.find(r => (r.event as any).type === "response" && (r.event as any).timeline)!;
    const file = join(f.root, xPostsFromRecords(before)[0]!.images![0]!.file!); utimesSync(file, new Date("2099-01-01"), new Date("2099-01-01"));
    f.wire(() => JSON.stringify({ meta: { result_count: 0 } })); f.advance(X_MEDIA_LIMITS.retentionMs);
    expect(await f.run()).toMatchObject({ status: "complete", expiredImages: 0, prunedFiles: 0 }); expect(existsSync(file)).toBe(true);
    f.advance(); const cdnBefore = f.calls.filter(c => c.url.hostname === "pbs.twimg.com").length;
    expect(await f.run()).toMatchObject({ status: "complete", expiredImages: 2, prunedFiles: 1 }); expect(existsSync(file)).toBe(false);
    const records = await f.records(); expect(records.find(r => r.sequence === source.sequence)).toEqual(source);
    expect(xPostsFromRecords(records)[0]!.images!.every(r => r.status === "expired")).toBe(true);
    // Old source snapshots see current expiry; they never revive through a later clock/read.
    expect(xPostsFromRecords(records, source.sequence)[0]!.images![0]!.status).toBe("expired");
    f.advance(); expect((await f.run()).prunedFiles).toBe(0); expect(f.calls.filter(c => c.url.hostname === "pbs.twimg.com")).toHaveLength(cdnBefore);
  } finally { f.clean(); }
});
test("failed images retry from stored source once later, without anotherX lookup or a post-partial status", async () => {
  const f = fixture(); try {
    f.cdn(async () => new Response("Synthetic unavailable", { status: 404 }));
    expect(await f.run()).toMatchObject({ status: "complete", mediaUnavailable: 2, uncertainUnits: 0 });
    const original = xPostsFromRecords(await f.records())[0]!.post; const before = f.calls.length;
    f.advance(); f.cdn(async () => new Response(png)); f.wire(() => JSON.stringify({ meta: { result_count: 0 } }));
    expect(await f.run()).toMatchObject({ status: "complete", collected: 0, mediaUnavailable: 0, requests: 1 });
    expect(f.calls.slice(before).map(c => c.url.hostname)).toEqual(["api.x.com", "pbs.twimg.com", "pbs.twimg.com"]);
    const rows = xPostsFromRecords(await f.records()); expect(rows).toHaveLength(1); expect(rows[0]!.post).toEqual(original); expect(rows[0]!.images!.every(r => r.status === "saved")).toBe(true);
  } finally { f.clean(); }
});
test("odd reference shape/type drops only that post context, preserves conservative quotes and advances page", async () => {
  for (const refs of [null, {}, [{ id: 99, type: "quoted" }], ["unexpected"]]) {
    const f = fixture(); try {
      f.post.referenced_tweets = refs;
      const good = { id: "9007199254740999", text: "Synthetic other good post.", created_at: f.post.created_at };
      f.wire(() => JSON.stringify({ data: [f.post, good], includes: f.includes, meta: { result_count: 2 } }));
      expect(await f.run()).toMatchObject({ status: "complete", collected: 2, postContextUnavailable: 1, uncertainUnits: 0, conservativeUnits: 350 });
      const rows = xPostsFromRecords(await f.records()); expect(rows).toHaveLength(2); expect(rows[0]!.post.referenced_tweets).toEqual(refs);
      expect(projectXContext(rows[0]!.post, rows[0]!.includes, rows[0]!.images).contextUnavailable).toBe("unsupported_reference"); expect(projectXContext(rows[1]!.post, rows[1]!.includes, rows[1]!.images).contextUnavailable).toBeUndefined();
      f.advance(); f.wire(() => JSON.stringify({ meta: { result_count: 0 } })); expect((await f.run()).status).toBe("complete"); expect(f.calls.at(-1)!.url.searchParams.get("since_id")).toBe(good.id);
    } finally { f.clean(); }
  }
});
test("clock rollback never expires saved bytes or starts another network run", async () => {
  const f = fixture(); try {
    await f.run(); const count = f.calls.length; f.advance(-86400000);
    expect(await f.run()).toMatchObject({ status: "cadence", prunedFiles: 0, expiredImages: 0 }); expect(f.calls).toHaveLength(count);
    expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(1);
  } finally { f.clean(); }
});
test("prune requires hash-bound expiry for every saved reference and refuses replaced/foreign inode bytes", async () => {
  for (const mode of ["fresh", "wrong-source", "replace", "hardlink", "symlink", "fifo"]) {
    const f = fixture(); let s: XFeedStore | undefined;
    try {
      await f.run(); const records = await f.records(), record = records.find(r => (r.event as any).timeline)!, images = xPostsFromRecords(records)[0]!.images!, save = records.find(r => (r.event as any).type === "image-update" && (r.event as any).images[0].mediaKey === images[0]!.mediaKey)!;
      const file = join(f.root, images[0]!.file!), name = file.split("/").at(-1)!, now = images[0]!.savedAt! + X_MEDIA_LIMITS.retentionMs + 1;
      s = new XFeedStore(f.root); await s.lock(new AbortController().signal); s.load(() => {});
      if (mode !== "fresh") s.append({ type: "image-expired", sourceSequence: record.sequence, sourceDigest: record.digest, at: now, keys: images.map((r: any) => ({ mediaKey: r.mediaKey, imageId: r.imageId, savedSequence: records.find(saved => (saved.event as any).type === "image-update" && (saved.event as any).images[0].mediaKey === r.mediaKey)!.sequence })) }, () => {});
      const foreign = Buffer.from("Synthetic foreign bytes"); let replaced = false, guardCalls = 0;
      const replace = () => { rmSync(file); const fd = openSync(file, "wx", 0o600); writeSync(fd, foreign); closeSync(fd); replaced = true; };
      if (mode === "hardlink") linkSync(file, join(f.root, "foreign-link"));
      if (mode === "symlink") { rmSync(file); symlinkSync(join(f.root, "no-target"), file); }
      if (mode === "fifo") { rmSync(file); expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0); }
      expect(() => s!.pruneMedia(name, { sequence: save.sequence, digest: mode === "wrong-source" ? "f".repeat(64) : save.digest }, now, () => { if (mode === "replace" && ++guardCalls === records.length + 4 && !replaced) replace(); })).toThrow();
      expect(existsSync(file)).toBe(mode !== "symlink"); if (mode === "replace") expect(readFileSync(file)).toEqual(foreign);
    } finally { await s?.close(); f.clean(); }
  }
});

test("pruning runs oldest-first from genuine per-image save timestamps", async () => {
  const f = fixture(); let spy: ReturnType<typeof spyOn> | undefined; let n = 0;
  try {
    f.cdn(async () => { f.advance(1000); return new Response(Buffer.concat([png, Buffer.from([++n])])); });
    await f.run(); const refs = xPostsFromRecords(await f.records())[0]!.images!;
    expect(refs[0]!.savedAt!).toBeLessThan(refs[1]!.savedAt!);
    const order: string[] = [], original = XFeedStore.prototype.pruneMedia;
    spy = spyOn(XFeedStore.prototype, "pruneMedia").mockImplementation(function(this: XFeedStore, ...args: Parameters<typeof original>) { order.push(args[0]); return original.apply(this, args); });
    f.advance(X_MEDIA_LIMITS.retentionMs + 1); f.wire(() => JSON.stringify({ meta: { result_count: 0 } }));
    expect(await f.run()).toMatchObject({ status: "complete", prunedFiles: 2 });
    expect(order).toEqual(refs.map(r => r.file!.split("/").at(-1)!));
  } finally { spy?.mockRestore(); f.clean(); }
});
test("post coverage commits first; media-only deadline preserves it and least-attempted refs progress", async () => {
  const f = fixture(); let clock = 0;
  try {
    const rows = Array.from({ length: 11 }, (_, i) => ({ id: (BigInt(pid) + BigInt(i)).toString(), text: "Synthetic source.", created_at: f.post.created_at, attachments: { media_keys: Array.from({ length: 4 }, (_, j) => `3_${101 + i * 4 + j}`) } }));
    f.includes.tweets = []; f.includes.media = Array.from({ length: 44 }, (_, i) => ({ media_key: `3_${101 + i}`, type: "photo", url: `https://pbs.twimg.com/media/${i}.png` }));
    f.wire(() => JSON.stringify({ data: rows, includes: f.includes, meta: { result_count: 11 } })); f.cdn(async () => new Response("Synthetic missing", { status: 404 }));
    expect((await f.run()).status).toBe("complete"); f.advance(); f.wire(() => JSON.stringify({ meta: { result_count: 0 } }));
    f.cdn(async () => { clock += X_MEDIA_LIMITS.requestMs + 1; return new Response(png); });
    const before = f.calls.length; expect(await f.run({ monotonicNow: () => clock })).toMatchObject({ status: "complete", requests: 1, mediaDownloadAttempts: 22, mediaUnavailable: 44 });
    expect(clock).toBeGreaterThanOrEqual(110000); expect(clock).toBeLessThan(120000); expect(f.calls[before]!.url.hostname).toBe("api.x.com");
    f.advance(); clock = 0; f.cdn(async () => new Response(png)); const next = f.calls.length;
    expect((await f.run({ monotonicNow: () => clock })).status).toBe("complete"); expect(f.calls[next + 1]!.url.pathname).toBe("/media/19.png");
  } finally { f.clean(); }
});
test("cancelled retry phase owns no late file/update after earlier paid post page", async () => {
  const f = fixture(), controller = new AbortController(); let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(r => entered = r);
  try {
    f.cdn(async () => new Response("Synthetic missing", { status: 404 })); await f.run(); f.advance();
    f.cdn(async () => { entered(); await new Promise<void>(r => release = r); return new Response(png); });
    const before = f.calls.length, run = f.run({ signal: controller.signal }); await ready; controller.abort();
    expect(await run).toMatchObject({ status: "unavailable", requests: 1, mediaUnavailable: 2 });
    const records = (await f.records()).length; release(); await new Promise(r => setTimeout(r, 20));
    expect((await f.records()).length).toBe(records); expect(readdirSync(join(f.root, "x-feed/media"))).toHaveLength(0);
    expect(f.calls[before]!.url.hostname).toBe("api.x.com"); expect(f.calls.slice(before + 1).every(c => c.url.hostname === "pbs.twimg.com")).toBe(true);
  } finally { f.clean(); }
});

test("requested metadata and bounded polls remain raw and source-associated without enrichment", async () => {
  const f = fixture(); try {
    Object.assign(f.post, { author_id: uid, public_metrics: { like_count: 2 }, conversation_id: pid, lang: "en", possibly_sensitive: false, context_annotations: [{ domain: { id: "1", name: "Synthetic domain" }, entity: { id: "2", name: "Synthetic entity" } }] });
    f.post.attachments.poll_ids = ["501"]; f.includes.tweets[0].attachments.poll_ids = ["502"];
    f.includes.media[0].width = 100; f.includes.media[0].height = 80;
    const poll = (id: string) => ({ id, options: [{ position: 1, label: "Synthetic A", votes: 3 }, { position: 2, label: "Synthetic B", votes: 2 }], end_datetime: "2026-10-15T12:00:00Z", voting_status: "open", duration_minutes: 1440 });
    f.includes.polls = [poll("501"), poll("502")];
    expect(await f.run()).toMatchObject({ status: "complete", requests: 2, conservativeUnits: 400, pricedPollResources: 2, apiPollPricing: .005 });
    const records = await f.records(), raw = xPostsFromRecords(records)[0]!;
    expect(raw.post).toEqual(f.post); expect(raw.includes).toEqual(f.includes);
    const projected = projectXContext(raw.post, raw.includes, raw.images);
    expect(projected.polls!.map(p => p.raw)).toEqual(f.includes.polls); expect(projected.media![0]!.raw.width).toBe(100);
    expect(projected.quotedPosts![0]!.author_id).toBe(f.includes.tweets[0].author_id); expect(projected.quotedPosts![0]!.poster).toBeUndefined();
    const q = f.calls.find(c => c.url.pathname.endsWith("/tweets"))!.url.searchParams;
    expect(q.get("poll.fields")).toBe(X_POLL_FIELDS); expect(q.has("user.fields")).toBe(false); expect(q.get("expansions")).not.toContain("author_id");
    expect(f.calls.filter(c => c.url.hostname === "api.x.com")).toHaveLength(2);
    expect((records.find(r => (r.event as any).type === "media-observed")!.event as any).polls).toBe(2);
  } finally { f.clean(); }
});
test("poll bounds, association and escaped secrets refuse persistence; missing poll remains explicit", async () => {
  for (const mode of ["count", "options", "label", "votes", "duration", "time", "orphan", "secret", "missing"]) {
    const f = fixture(); try {
      f.post.attachments.poll_ids = ["501"];
      const p: any = { id: "501", options: [{ position: 1, label: "Synthetic A", votes: 1 }, { position: 2, label: "Synthetic B", votes: 0 }], end_datetime: "2026-10-15T12:00:00Z", voting_status: "open", duration_minutes: 1440 };
      f.includes.polls = [p];
      if (mode === "count") f.includes.polls = Array.from({ length: 41 }, (_, i) => ({ ...p, id: String(501 + i) }));
      if (mode === "options") p.options.push(...Array(3).fill(p.options[0]));
      if (mode === "label") p.options[0].label = "x".repeat(257);
      if (mode === "votes") p.options[0].votes = -1;
      if (mode === "duration") p.duration_minutes = 10081;
      if (mode === "time") p.end_datetime = "undated";
      if (mode === "orphan") p.id = "999";
      if (mode === "secret") p.options[0].label = Array.from(token).map(c => "%" + c.charCodeAt(0).toString(16)).join("");
      if (mode === "missing") delete f.includes.polls;
      const r = await f.run(), rows = xPostsFromRecords(await f.records());
      if (mode === "missing") { expect(r.status).toBe("complete"); expect(projectXContext(rows[0]!.post, rows[0]!.includes).polls).toEqual([{ id: "501", raw: undefined, reason: "missing_poll_ref" }]); }
      else { expect(r.status).toBe(mode === "secret" ? "unavailable" : "partial"); expect(r.uncertainUnits).toBe(10000); expect(rows).toHaveLength(0); expect(f.calls).toHaveLength(2); }
    } finally { f.clean(); }
  }
});
test("later account pages commit before slow images and survive a media-only run deadline", async () => {
  const f = fixture(); let clock = 0; try {
    const cfg = { ...settings, handles: ["fixture_a", "fixture_b"] }, calls: string[] = [];
    const fake = (async (input: any) => {
      const u = new URL(input); calls.push(u.pathname);
      if (u.hostname === "pbs.twimg.com") { clock += 5001; return new Response(png); }
      if (u.pathname.includes("/by/username/")) return Response.json({ data: { id: u.pathname.endsWith("fixture_a") ? uid : "901", username: u.pathname.split("/").at(-1) } });
      const user = u.pathname.split("/")[3], base = user === uid ? 1000 : 2000;
      const rows = Array.from({ length: 16 }, (_, i) => ({ id: String(base + i), text: "Synthetic account chart.", created_at: f.post.created_at, author_id: user, attachments: { media_keys: ["3_" + (base + i)] } }));
      return Response.json({ data: rows, includes: { media: rows.map(p => ({ media_key: p.attachments.media_keys[0], type: "photo", url: "https://pbs.twimg.com/media/" + p.id + ".png" })) }, meta: { result_count: 16 } });
    }) as typeof fetch;
    expect(await f.run({ settings: cfg, fetch: fake, monotonicNow: () => clock })).toMatchObject({ status: "complete", requests: 4, collected: 32, mediaUnavailable: 32 });
    expect(calls.slice(0,4)).toEqual(["/2/users/by/username/fixture_a", "/2/users/" + uid + "/tweets", "/2/users/by/username/fixture_b", "/2/users/901/tweets"]);
    expect(xPostsFromRecords(await f.records()).map(r => r.userId)).toContain("901"); expect(clock).toBeGreaterThanOrEqual(110000); expect(clock).toBeLessThan(120000);
  } finally { f.clean(); }
});
test("new charts precede already attempted missing images; retries never enrich through X", async () => {
  const f = fixture(); try {
    f.cdn(async () => new Response("Synthetic missing", { status: 404 })); await f.run(); f.advance();
    const newPost = { ...f.post, id: "9007199254741000", referenced_tweets: undefined, attachments: { media_keys: ["3_999"] } };
    f.wire(() => JSON.stringify({ data: [newPost], includes: { media: [{ media_key: "3_999", type: "photo", url: "https://pbs.twimg.com/media/new.png" }] }, meta: { result_count: 1 } }));
    const before = f.calls.length; f.cdn(async () => new Response(png));
    expect(await f.run()).toMatchObject({ status: "complete", collected: 1, requests: 1, mediaUnavailable: 0 });
    expect(f.calls[before]!.url.hostname).toBe("api.x.com"); expect(f.calls[before + 1]!.url.pathname).toBe("/media/new.png"); expect(f.calls.slice(before).filter(c => c.url.hostname === "api.x.com")).toHaveLength(1);
  } finally { f.clean(); }
});

test("audited original rendition has a separate source without changing old snapshot image arguments",async()=>{
 const f=fixture();try{await f.run();const before=await f.records(),post=xPostsFromRecords(before)[0]!,old=post.images!.find(r=>r.mediaKey==="3_101")!,bytes=Buffer.concat([png,Buffer.from("synthetic-original-rendition")]),input={dataDir:f.root,sourceSequence:old.sourceSequence!,sourceDigest:old.sourceDigest!,mediaKey:old.mediaKey,priorImageId:old.imageId!,requestedUrl:"https://pbs.twimg.com/media/synthetic.png?name=orig",bytes,now:Date.parse("2026-10-14T12:00:01Z")};
 const added=await importCapturedXOriginal(input),after=await f.records(),current=xPostsFromRecords(after)[0]!.images!.find(r=>r.mediaKey===old.mediaKey)!;
 expect(current).toMatchObject({imageId:added.imageId,sourceSequence:added.sequence,status:"saved"});expect(current.imageId).not.toBe(old.imageId);expect(xPostsFromRecords(after,before.length)[0]!.images!.find(r=>r.mediaKey===old.mediaKey)!.imageId).toBe(old.imageId);
 expect(xImagesFromRecords(after).some(r=>r.sourceSequence===old.sourceSequence&&r.imageId===old.imageId&&r.status==="saved")).toBe(true);expect(xImagesFromRecords(after).some(r=>r.sourceSequence===added.sequence&&r.imageId===added.imageId)).toBe(true);
 expect(readFileSync(join(f.root,current.file!))).toEqual(bytes);expect(readFileSync(join(f.root,old.file!))).toEqual(png);await expect(importCapturedXOriginal(input)).rejects.toThrow();
 }finally{f.clean();}
});
test("original import rejects wrong source, rendition URL, key and non-photo before saving bytes",async()=>{
 for(const mode of ["digest","url","key","prior","video"]){const f=fixture();try{await f.run();const rs=await f.records(),old=xPostsFromRecords(rs)[0]!.images!.find(r=>r.mediaKey=== (mode==="video"?"7_102":"3_101"))!,input={dataDir:f.root,sourceSequence:old.sourceSequence!,sourceDigest:mode==="digest"?"a".repeat(64):old.sourceDigest!,mediaKey:mode==="key"?"3_103":old.mediaKey,priorImageId:mode==="prior"?"b".repeat(64):old.imageId!,requestedUrl:"https://pbs.twimg.com/media/synthetic.png?name="+(mode==="url"?"large":"orig"),bytes:Buffer.concat([png,Buffer.from("untrusted-import")]),now:Date.parse("2026-10-14T12:00:01Z")};const files=readdirSync(join(f.root,"x-feed/media"));await expect(importCapturedXOriginal(input)).rejects.toThrow();expect(readdirSync(join(f.root,"x-feed/media"))).toEqual(files);expect((await f.records()).length).toBe(rs.length);}finally{f.clean();}}
});
test("both earlier and original-rendition captures expire through ordinary source-dated retention",async()=>{
 const f=fixture();try{await f.run();const old=xPostsFromRecords(await f.records())[0]!.images!.find(r=>r.mediaKey==="3_101")!;const added=await importCapturedXOriginal({dataDir:f.root,sourceSequence:old.sourceSequence!,sourceDigest:old.sourceDigest!,mediaKey:old.mediaKey,priorImageId:old.imageId!,requestedUrl:"https://pbs.twimg.com/media/synthetic.png?name=orig",bytes:Buffer.concat([png,Buffer.from("original")]),now:Date.parse("2026-10-14T12:00:01Z")});f.advance(46*86400000);f.wire(()=>JSON.stringify({data:[],meta:{result_count:0}}));await f.run();const images=xImagesFromRecords(await f.records());expect(images.find(r=>r.sourceSequence===old.sourceSequence&&r.imageId===old.imageId)!.status).toBe("expired");expect(images.find(r=>r.sourceSequence===added.sequence&&r.imageId===added.imageId)!.status).toBe("expired");expect(readdirSync(join(f.root,"x-feed/media"))).toHaveLength(0);
 }finally{f.clean();}
});

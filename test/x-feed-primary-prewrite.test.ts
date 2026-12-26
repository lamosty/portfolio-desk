import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { importCapturedXPage, reconcileRejectedXRequest, reconcileUndispatchedXRequest, xImagesFromRecords, xPostsFromRecords, X_LIMITS, type XFeedOptions } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";

const now = Date.parse("2026-10-16T12:00:00Z"), uid = "100", marker = "SYNTHETIC_REJECTED_BODY";
const iso = (age: number) => new Date(now - age * 86400000).toISOString();
const snow = (age: number) => ((BigInt(Date.parse(iso(age))) - 1288834974657n) << 22n).toString();
const post = (age = 3) => ({ id: snow(age), author_id: uid, text: "Synthetic original", created_at: iso(age), edit_history_tweet_ids: [snow(age)] });
const page = () => ({ data: [post()], meta: { result_count: 1 } }) as any;
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 1, cadenceMinutes: 60 };
const backfill = { handles: ["fixture_a"], startTime: iso(5), archive: { id: "fixture-prewrite", budgetUsd: 1, endTime: iso(2), primaryAuthorOnly: true } };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=", "base64");
async function records(root: string, events: unknown[] = []) {
  const store = new XFeedStore(root);
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true);
    const retained = store.load(() => {}, false);
    for (const event of events) retained.push(store.append(event, () => {}));
    return retained;
  } finally { await store.close(); }
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-prewrite-")), lookup = crypto.randomUUID();
  await records(root, [
    { type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, at: now - 60000, months: ["2026-10"] } },
    { type: "response", reservationId: lookup, settled: { ids: [uid], units: 100, expectedUnits: 100, at: now - 60000 }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } },
  ]);
  let tick = 0, cdn = 0;
  const errors: unknown[] = [], urls: URL[] = [];
  const run = (wire: (url: URL) => Response | Promise<Response>, extra: Partial<XFeedOptions> = {}) => collectX({
    dataDir: root, settings, backfill, wallNow: () => now + ++tick * 2000, getToken: () => "synthetic-prewrite-credential",
    onError: error => { errors.push(error); },
    fetch: (async (input: any) => {
      const url = new URL(input); urls.push(url);
      if (url.hostname === "console.x.com") return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } });
      if (url.hostname === "pbs.twimg.com") cdn++;
      else expect(url.hostname).toBe("api.x.com");
      return wire(url);
    }) as typeof fetch, ...extra,
  });
  return { root, run, errors, urls, cdn: () => cdn, clean: () => rmSync(root, { recursive: true, force: true }) };
}
function allBytes(root: string): Buffer[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(e => e.isDirectory() ? allBytes(join(root, e.name)) : [readFileSync(join(root, e.name))]);
}
type BadPage = [string, (body: any) => void];
const badPages: BadPage[] = [
  ["mixed original and reply", b => { b.data.push({ ...post(3.5), text: marker, referenced_posts: [{ id: "200", type: "replied_to" }] }); b.meta.result_count = 2; }],
  ...["referenced_posts", "referenced_tweets"].flatMap(alias => [
    [`${alias} reply`, (b: any) => { b.data[0][alias] = [{ id: "200", type: "replied_to" }]; }],
    [`${alias} repost`, (b: any) => { b.data[0][alias] = [{ id: "200", type: "retweeted" }]; }],
    [`${alias} hidden record`, (b: any) => { b.data[0][alias] = [{ id: "200", type: "quoted", post: { text: marker } }]; }],
  ] as BadPage[]),
  ["both reference aliases", b => { b.data[0].referenced_posts = []; b.data[0].referenced_tweets = []; }],
  ["reply marker", b => { b.data[0].in_reply_to_user_id = "200"; }],
  ["null reply marker", b => { b.data[0].in_reply_to_user_id = null; }],
  ["foreign author", b => { b.data[0].author_id = "200"; }],
  ["missing author", b => { delete b.data[0].author_id; }],
  ["hidden envelope", b => { b.unexpected = { data: [{ text: marker }] }; }],
  ["hidden meta", b => { b.meta.unexpected = { text: marker }; }],
  ["hidden row", b => { b.data[0].quoted_status = { text: marker }; }],
  ...["posts", "tweets", "users", "places"].map(alias => [`includes ${alias}`, (b: any) => { b.includes = { [alias]: [{ id: "200", text: marker }] }; }] as BadPage),
  ["hidden include object", b => { b.includes = { extra: { text: marker } }; }],
  ["null includes", b => { b.includes = null; }],
  ["array includes", b => { b.includes = []; }],
  ["both include post aliases", b => { b.includes = { posts: [], tweets: [] }; }],
  ["provider partial error", b => { b.errors = [{ type: "https://api.x.com/2/problems/resource-not-found", detail: marker }]; }],
  ["array envelope", b => { b.data = { hidden: marker }; }],
  ["null data", b => { b.data = null; }],
  ["bad count", b => { b.meta.result_count = 2; }],
  ["bad cursor", b => { b.meta.next_token = { text: marker }; }],
  ...["edit_history_tweet_ids", "edit_history_post_ids"].flatMap(field => [
    ["object", { id: "200", text: marker }],
    ["nested record", [{ id: "200", text: marker }]],
    ["nested list", [["200"]]],
    ["numeric ID", [200]],
    ["invalid ID", [marker]],
    ["null", null],
    ["scalar", "200"],
    ["empty list", []],
    ["overfull list", ["1", "2", "3", "4", "5", "6", "7"]],
    ["duplicate IDs", ["200", "200"]],
  ].map(([name, value]) => [`${field} ${name}`, (b: any) => { b.data[0][field] = value; }] as BadPage)),
  ["bad text", b => { b.data[0].text = { text: marker }; }],
  ["bad date", b => { b.data[0].created_at = "invalid"; }],
  ["ID below requested bound", b => { b.data[0].id = snow(6); }],
  ["ID at requested upper bound", b => { b.data[0].id = snow(2); }],
  ["time below requested bound", b => { b.data[0].created_at = iso(6); }],
  ["time above requested bound", b => { b.data[0].created_at = iso(1); }],
  ["duplicate primary", b => { b.data.push(b.data[0]); b.meta.result_count = 2; }],
  ["more rows than requested", b => { b.data = Array.from({ length: 11 }, (_, i) => post(3 + i / 100)); b.meta.result_count = 11; }],
  ["bad article text", b => { b.data[0].article = { plain_text: { text: marker } }; }],
  ["hidden article", b => { b.data[0].article = { plain_text: "Own article", foreign_post: { text: marker } }; }],
  ["hidden cover media", b => { b.data[0].article = { cover_media: { media_key: "3_123", post: { text: marker } } }; }],
  ["bad article media entities", b => { b.data[0].article = { media_entities: [{ media_key: { text: marker } }] }; }],
  ["hidden note", b => { b.data[0].note_post = { text: "Own note", foreign_post: { text: marker } }; }],
  ["bad legacy note", b => { b.data[0].note_tweet = { text: 1 }; }],
  ["hidden attachment", b => { b.data[0].attachments = { media_keys: ["3_123"], media_source_tweet: { text: marker } }; }],
  ["bad attachment", b => { b.data[0].attachments = { media_keys: "3_123" }; }],
  ["hidden entities", b => { b.data[0].entities = { urls: [{ expanded_url: "https://example.com", post: { text: marker } }] }; }],
  ["bad entity image", b => { b.data[0].entities = { urls: [{ images: [{ url: { text: marker }, width: 1, height: 1 }] }] }; }],
  ["hidden annotation", b => { b.data[0].context_annotations = [{ domain: { id: "1", name: "Domain", post: { text: marker } }, entity: { id: "2", name: "Entity" } }]; }],
  ["bad metrics", b => { b.data[0].public_metrics = { like_count: { text: marker } }; }],
  ...[
    ["object", { media_key: "3_123" }], ["null", null], ["null item", [null]],
    ["missing key", [{ title: "Own title" }]], ["invalid key", [{ media_key: "invalid" }]],
    ["numeric key", [{ media_key: 123 }]],
    ["nested record", [{ media_key: "3_123", post: { text: marker } }]],
    ["foreign author field", [{ media_key: "3_123", author_id: "200" }]],
    ["nested alt text", [{ media_key: "3_123", alt_text: { text: marker } }]],
    ["nested description", [{ media_key: "3_123", description: [{ text: marker }] }]],
    ["nested title", [{ media_key: "3_123", title: { text: marker } }]],
    ["oversized alt text", [{ media_key: "3_123", alt_text: "a".repeat(4097) }]],
    ["oversized description", [{ media_key: "3_123", description: "a".repeat(40001) }]],
    ["oversized title", [{ media_key: "3_123", title: "a".repeat(4097) }]],
    ["duplicate keys", [{ media_key: "3_123" }, { media_key: "3_123" }]],
    ["unattached key", [{ media_key: "3_999" }]],
  ].map(([name, value]) => [`media metadata ${name}`, (b: any) => { b.data[0].attachments = { media_keys: ["3_123"] }; b.data[0].media_metadata = value; }] as BadPage),
  ["media metadata from another row", b => {
    b.data[0].media_metadata = [{ media_key: "3_999" }];
    b.data.push({ ...post(3.5), attachments: { media_keys: ["3_999"] } }); b.meta.result_count = 2;
  }],
  ["media metadata overfull own-key list", b => {
    const keys = Array.from({ length: 164 }, (_, i) => `3_${1000 + i}`);
    b.data[0].article = { media_entities: keys.slice(0, 160) }; b.data[0].attachments = { media_keys: keys.slice(160) };
    b.data[0].media_metadata = keys.slice(0, 161).map(media_key => ({ media_key }));
  }],
  ...[
    ["negative", -1], ["fractional", .5], ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["numeric string", "1"], ["null", null], ["boolean", true],
    ["nested record", { text: marker }], ["array", [1]],
  ].map(([name, value]) => [`repost metric ${name}`, (b: any) => { b.data[0].public_metrics = { repost_count: value }; }] as BadPage),
  ["unknown metric smuggling", b => { b.data[0].public_metrics = { repost_count: 0, foreign_post: { text: marker } }; }],
  ["bad edit controls", b => { b.data[0].edit_controls = { edits_remaining: { text: marker } }; }],
  ["hidden geo", b => { b.data[0].geo = { place_id: "fixture-place", post: { text: marker } }; }],
  ["hidden withheld", b => { b.data[0].withheld = { country_codes: ["US"], post: { text: marker } }; }],
  ["bad display range", b => { b.data[0].display_text_range = [2, 1]; }],
  ["hidden media", b => { b.data[0].attachments = { media_keys: ["3_123"] }; b.includes = { media: [{ media_key: "3_123", type: "photo", url: "https://pbs.twimg.com/media/fixture.png", post: { text: marker } }] }; }],
  ["bad duration", b => { b.data[0].attachments = { media_keys: ["3_123"] }; b.includes = { media: [{ media_key: "3_123", type: "video", duration_ms: { text: marker } }] }; }],
  ["bad media metrics", b => { b.data[0].attachments = { media_keys: ["3_123"] }; b.includes = { media: [{ media_key: "3_123", type: "video", public_metrics: { view_count: { text: marker } } }] }; }],
  ["hidden variant", b => { b.data[0].attachments = { media_keys: ["3_123"] }; b.includes = { media: [{ media_key: "3_123", type: "video", variants: [{ content_type: "video/mp4", url: "https://video.twimg.com/fixture.mp4", post: { text: marker } }] }] }; }],
  ["hidden poll option", b => { b.data[0].attachments = { poll_ids: ["500"] }; b.includes = { polls: [{ id: "500", options: [{ position: 1, label: "Up", votes: 1, post: { text: marker } }, { position: 2, label: "Down", votes: 0 }], end_datetime: iso(2), voting_status: "closed", duration_minutes: 5 }] }; }],
];

for (const [name, contaminate] of badPages) test(`primary prewrite rejects ${name} before raw retention`, async () => {
  const f = await fixture();
  try {
    const before = await records(f.root), body = page(); contaminate(body);
    const result = await f.run(() => Response.json(body));
    const after = await records(f.root), events = after.slice(before.length).map(r => r.event as any);
    // Check the persistence boundary first: this fails on the old source even
    // when its later collector validation also rejects the projected page.
    expect(events.some(e => e.rawResponse !== undefined)).toBe(false);
    expect(result).toMatchObject({ status: "unavailable", requests: 1, collected: 0, archiveUnits: 2500, uncertainUnits: 2500, conservativeUnits: 100, mediaDownloadAttempts: 0, pricedMediaResources: 0, pricedPollResources: 0 });
    expect(events.filter(e => e.type === "reserve")).toHaveLength(1);
    expect(events.find(e => e.type === "reserve").reservation).toMatchObject({ maximum: 10, units: 2500, primaryAuthorOnly: true });
    expect(events.some(e => ["response", "primary-author-response", "image-update", "media-observed"].includes(e.type))).toBe(false);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(xPostsFromRecords(after)).toHaveLength(0); expect(xImagesFromRecords(after)).toHaveLength(0);
    expect(f.cdn()).toBe(0); expect(f.errors).toHaveLength(1);
    expect(inspect(f.errors, { depth: 20 })).not.toContain(marker);
    expect(allBytes(f.root).some(bytes => bytes.includes(Buffer.from(marker)))).toBe(false);
    const held = await f.run(() => { throw Error("Held response was retried"); });
    expect(held).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2500, archiveUnits: 2500 });
  } finally { f.clean(); }
});

for (const field of ["edit_history_tweet_ids", "edit_history_post_ids"]) test(`primary prewrite preserves one through six scalar edit-history IDs without expansion or extra charges: ${field}`, async () => {
  for (const size of [1, 6]) {
    const f = await fixture();
    try {
      const { edit_history_tweet_ids, ...original } = post();
      const own = { ...original, [field]: [...Array.from({ length: size - 1 }, (_, i) => String(i + 1)), original.id] };
      const body = { data: [own], meta: { result_count: 1 } };
      expect(await f.run(url => {
        expect(url.pathname).toBe("/2/tweets/search/all");
        expect(url.searchParams.get("expansions")).not.toContain("edit_history");
        return Response.json(body);
      })).toMatchObject({ status: "complete", requests: 1, collected: 1, archiveUnits: 50, uncertainUnits: 0, mediaDownloadAttempts: 0 });
      const retained = await records(f.root);
      expect(xPostsFromRecords(retained)[0]!.post).toEqual(own);
      expect((retained.find(r => (r.event as any).rawResponse)!.event as any).rawResponse).toEqual(body);
      expect(f.errors).toHaveLength(0); expect(f.cdn()).toBe(0);
    } finally { f.clean(); }
  }
});

test("primary prewrite preserves own attachment and article media metadata with original images exactly", async () => {
  const f = await fixture();
  try {
    const keys = ["3_123", "3_124", "3_125"];
    const own = { ...post(), attachments: { media_keys: [keys[0]!] }, article: { plain_text: "Own article body", cover_media: keys[1]!, media_entities: [{ media_key: keys[2]! }] },
      media_metadata: [{ media_key: keys[0]!, alt_text: "Own image", description: "Own description", title: "Own title" }, { media_key: keys[1]! }, { media_key: keys[2]!, alt_text: "Article image" }] };
    const body = { data: [own], includes: { media: keys.map(media_key => ({ media_key, type: "photo", url: `https://pbs.twimg.com/media/${media_key}.png` })) }, meta: { result_count: 1 } };
    expect(await f.run(url => {
      if (url.hostname === "pbs.twimg.com") { expect(url.searchParams.get("name")).toBe("orig"); return new Response(png); }
      expect(url.pathname).toBe("/2/tweets/search/all"); return Response.json(body);
    })).toMatchObject({ status: "complete", requests: 1, collected: 1, archiveUnits: 200, uncertainUnits: 0, mediaDownloadAttempts: 3, pricedMediaResources: 3 });
    const retained = await records(f.root);
    expect(xPostsFromRecords(retained)[0]!.post).toEqual(own);
    expect((retained.find(r => (r.event as any).rawResponse)!.event as any).rawResponse).toEqual(body);
    const images = xImagesFromRecords(retained);
    expect(images).toHaveLength(3);
    for (const image of images) { expect(image.status).toBe("saved"); expect(readFileSync(join(f.root, image.file!))).toEqual(png); }
    expect(f.errors).toHaveLength(0); expect(f.cdn()).toBe(3);
  } finally { f.clean(); }
});

test("primary prewrite preserves safe repost metrics alongside legacy retweet metrics exactly", async () => {
  for (const public_metrics of [{ repost_count: 0 }, { repost_count: Number.MAX_SAFE_INTEGER }, { repost_count: 3, retweet_count: 3 }]) {
    const f = await fixture();
    try {
      const own = { ...post(), public_metrics }, body = { data: [own], meta: { result_count: 1 } };
      expect(await f.run(() => Response.json(body))).toMatchObject({ status: "complete", requests: 1, collected: 1, archiveUnits: 50, uncertainUnits: 0, mediaDownloadAttempts: 0 });
      const retained = await records(f.root);
      expect(xPostsFromRecords(retained)[0]!.post).toEqual(own);
      expect((retained.find(r => (r.event as any).rawResponse)!.event as any).rawResponse).toEqual(body);
      expect(f.errors).toHaveLength(0); expect(f.cdn()).toBe(0);
    } finally { f.clean(); }
  }
});

test("primary prewrite preserves own article, nested metadata, poll and original image exactly", async () => {
  const f = await fixture();
  try {
    const own = { ...post(), article: { id: "900", title: "Own article", plain_text: "Complete own article", cover_media: { media_key: "3_123" }, media_entities: ["3_123"] },
      note_post: { text: "Complete note", entities: { urls: [] } }, referenced_posts: [{ type: "quoted", id: "200" }],
      attachments: { media_keys: ["3_123"], poll_ids: ["500"] },
      entities: { urls: [{ expanded_url: "https://example.com", title: "Card", images: [{ url: "https://example.com/image.png", width: 1, height: 1 }] }], cashtags: [{ tag: "TEST" }], mentions: [{ username: "fixture_b" }] },
      public_metrics: { like_count: 1 }, edit_controls: { edits_remaining: 4, is_edit_eligible: true, editable_until: iso(2) },
      context_annotations: [{ domain: { id: "1", name: "Domain" }, entity: { id: "2", name: "Entity" } }] };
    const body = { data: [own], meta: { result_count: 1, newest_id: own.id, oldest_id: own.id }, includes: {
      media: [{ media_key: "3_123", type: "photo", width: 1, height: 1, url: "https://pbs.twimg.com/media/fixture.png?name=small", alt_text: "Own image" }],
      polls: [{ id: "500", options: [{ position: 1, label: "Up", votes: 1 }, { position: 2, label: "Down", votes: 0 }], end_datetime: iso(2), voting_status: "closed", duration_minutes: 5 }],
    } };
    expect(await f.run(url => {
      if (url.hostname === "pbs.twimg.com") { expect(url.searchParams.get("name")).toBe("orig"); return new Response(png); }
      expect(url.pathname).toBe("/2/tweets/search/all"); expect(url.searchParams.get("query")).toBe("from:fixture_a -is:retweet -is:reply");
      return Response.json(body);
    })).toMatchObject({ status: "complete", collected: 1, archiveUnits: 150, uncertainUnits: 0, mediaDownloadAttempts: 1 });
    // An unrelated pre-existing hold also remains exactly as reserved.
    await records(f.root, [{ type: "reserve", reservation: { id: crypto.randomUUID(), kind: "user", maximum: 1, units: 100, at: now, months: ["2026-10"] } }]);
    const before = await records(f.root), saved = xImagesFromRecords(before)[0]!;
    expect(xPostsFromRecords(before)[0]!.post).toEqual(own); expect(saved.status).toBe("saved");
    const observed = before.find(r => (r.event as any).rawResponse)!.event as any;
    expect(observed.rawResponse).toEqual(body);
    const imageBytes = readFileSync(join(f.root, saved.file!));
    expect(await f.run(() => Response.json({ ...page(), unexpected: { text: marker } }), {
      backfill: { ...backfill, startTime: iso(9), archive: { ...backfill.archive, endTime: iso(7) } },
    })).toMatchObject({ status: "unavailable", collected: 0, archiveUnits: 2650, uncertainUnits: 2600, conservativeUnits: 200, pricedMediaResources: 1, pricedPollResources: 1, mediaDownloadAttempts: 0 });
    const after = await records(f.root);
    expect(after.slice(0, before.length)).toEqual(before); expect(xImagesFromRecords(after)).toEqual(xImagesFromRecords(before));
    expect(readFileSync(join(f.root, saved.file!))).toEqual(imageBytes); expect(f.cdn()).toBe(1);
  } finally { f.clean(); }
});

for (const mode of ["malformed JSON", "bad UTF-8", "provider 500", "provider 400", "provider 402", "transport error", "request deadline", "body limit"])
  test(`primary failure sanitizes ${mode} without a raw fallback`, async () => {
    const f = await fixture(); let clock = 0;
    try {
      const result = await f.run(() => {
        if (mode === "malformed JSON") return new Response(`{"${marker}":`);
        if (mode === "bad UTF-8") return new Response(Buffer.concat([Buffer.from(marker), Buffer.from([255])]));
        if (mode === "transport error") throw new Error(marker, { cause: new Error(marker) });
        if (mode === "request deadline") { clock = X_LIMITS.requestMs + 1; return Response.json(page()); }
        if (mode === "body limit") return new Response(marker.repeat(Math.ceil(X_LIMITS.responseBytes / marker.length) + 1));
        return Response.json({ title: marker, detail: marker, includes: { posts: [{ text: marker }] } }, { status: Number(mode.slice(-3)) });
      }, { monotonicNow: () => clock });
      expect(result).toMatchObject({ status: mode.startsWith("provider ") ? "partial" : "unavailable", requests: 1, collected: 0, archiveUnits: 2500, uncertainUnits: 2500, mediaDownloadAttempts: 0 });
      expect((await records(f.root)).some(r => (r.event as any).rawResponse !== undefined)).toBe(false);
      expect(allBytes(f.root).some(bytes => bytes.includes(Buffer.from(marker)))).toBe(false);
      expect(inspect(f.errors, { depth: 20 })).not.toContain(marker); expect(f.cdn()).toBe(0);
    } finally { f.clean(); }
  });

test("ordinary complete feed retains reply and raw error evidence with accurate charges", async () => {
  const f = await fixture();
  try {
    const reply = { ...post(), referenced_posts: [{ id: "200", type: "replied_to" }] };
    const body = { data: [reply], errors: [{ type: "https://api.x.com/2/problems/resource-not-found", resource_id: "200", title: "Not found" }], meta: { result_count: 1 } };
    expect(await f.run(() => Response.json(body), { backfill: { ...backfill, archive: { ...backfill.archive, primaryAuthorOnly: false } } })).toMatchObject({ status: "complete", collected: 1, archiveUnits: 50, uncertainUnits: 0 });
    const saved = await records(f.root);
    expect((saved.find(r => (r.event as any).rawResponse)!.event as any).rawResponse).toEqual(body);
    expect(xPostsFromRecords(saved)[0]!.post).toEqual(reply);
  } finally { f.clean(); }
});

test("already-seen primary IDs fail at the raw boundary even in a newly requested gap", async () => {
  const f = await fixture();
  try {
    expect(await f.run(() => Response.json(page()))).toMatchObject({ status: "complete", collected: 1, archiveUnits: 50 });
    const before = await records(f.root), observed = before.filter(r => (r.event as any).rawResponse !== undefined).length;
    expect(await f.run(() => Response.json(page()), { backfill: { ...backfill, startTime: iso(9) } })).toMatchObject({ status: "unavailable", collected: 0, archiveUnits: 2550, uncertainUnits: 2500 });
    const after = await records(f.root);
    expect(after.filter(r => (r.event as any).rawResponse !== undefined)).toHaveLength(observed);
    expect(after.slice(0, before.length)).toEqual(before); expect(xPostsFromRecords(after)).toHaveLength(1);
  } finally { f.clean(); }
});

test("malformed installer JSON is sanitized without journal or media writes", async () => {
  const f = await fixture();
  try {
    const before = await records(f.root), raw = marker;
    for (const reconcile of [reconcileRejectedXRequest, reconcileUndispatchedXRequest]) {
      let caught: unknown;
      try {
        await reconcile(f.root, { reservationId: crypto.randomUUID(), raw, at: now, balanceBeforeUsd: 1, balanceAfterUsd: 1 });
      } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("X feed could not complete safely.");
      expect(inspect(caught, { depth: 20 })).not.toContain(marker);
    }
    await expect(importCapturedXPage({ dataDir: f.root, settings, handle: "fixture_a", raw, retrievedAt: iso(0), startTime: iso(5), endTime: iso(2), archiveId: backfill.archive.id, budgetUsd: 1, images: [] })).rejects.toThrow("X feed could not complete safely.");
    expect(await records(f.root)).toEqual(before);
  } finally { f.clean(); }
});

for (const primaryAuthorOnly of [true, false]) for (const kind of ["rejected", "undispatched"] as const)
  test(`${kind} reconciliation closes only supported primary receipt shapes; primary=${primaryAuthorOnly}`, async () => {
    const f = await fixture();
    try {
      if (kind === "rejected") {
        // This receipt really represents a dispatched provider validation error.
        await f.run(() => Response.json({ errors: [{ message: "At most one of [start_time, since_id] can be provided." }] }, { status: 400 }), { backfill: { ...backfill, archive: { ...backfill.archive, primaryAuthorOnly } } });
      } else {
        // Model the trusted local guard at the reserve-before-dispatch seam.
        // No provider request has happened for this held reservation.
        await records(f.root, [
          { type: primaryAuthorOnly ? "primary-author-batch" : "batch", ...(primaryAuthorOnly ? {} : { backfill: true }), userId: uid,
            pending: { since: (BigInt(snow(5)) - 1n).toString(), until: snow(2), start: iso(5), end: iso(2), pages: 0, tokens: [] } },
          { type: "reserve", reservation: { id: crypto.randomUUID(), kind: "post", maximum: 40, units: 2000, at: now - 60000, months: ["2026-10"], backfillUserId: uid,
            archive: { id: backfill.archive.id, limitUnits: 10000 }, ...(primaryAuthorOnly ? { primaryAuthorOnly: true } : {}) } },
        ]);
        expect(f.urls).toHaveLength(0);
      }
      const before = await records(f.root), reservation = (before.findLast(r => (r.event as any).type === "reserve")!.event as any).reservation;
      const receipt = kind === "rejected" ? { errors: [{ message: "At most one of [start_time, since_id] can be provided." }] }
        : { dispatch: "not_sent", scopeId: reservation.archive.id, reservationId: reservation.id, reason: "nightly_hard_budget", conservativeUnits: 100, reservedNextUnits: reservation.units };
      const reconcile = kind === "rejected" ? reconcileRejectedXRequest : reconcileUndispatchedXRequest;
      const evidence = { reservationId: reservation.id, at: reservation.at + 100000, balanceBeforeUsd: 1, balanceAfterUsd: 1 };
      for (const contaminated of [{ ...receipt, includes: { posts: [{ text: marker }] } }, kind === "rejected" ? { errors: [{ ...(receipt as any).errors[0], hidden: { text: marker } }] } : { ...receipt, conservativeUnits: { text: marker } }]) {
        if (primaryAuthorOnly || typeof (contaminated as any).conservativeUnits === "object") {
          await expect(reconcile(f.root, { ...evidence, raw: JSON.stringify(contaminated) })).rejects.toThrow();
          expect(await records(f.root)).toEqual(before);
        }
      }
      if (!primaryAuthorOnly) {
        expect(await reconcile(f.root, { ...evidence, raw: JSON.stringify({ ...receipt, ordinary_extra: { text: "Ordinary operator context" } }) })).toMatchObject({ reconciled: true });
      } else {
        expect(await reconcile(f.root, { ...evidence, raw: JSON.stringify(receipt) })).toMatchObject({ reconciled: true });
        expect(await reconcile(f.root, { ...evidence, raw: JSON.stringify(receipt) })).toMatchObject({ alreadyReconciled: true });
      }
    } finally { f.clean(); }
  });

test("ordinary importer cannot recreate an unretained rejected primary page under a fresh receipt", async () => {
  const f = await fixture();
  try {
    const bad = { data: [{ ...post(), referenced_posts: [{ id: "200", type: "replied_to" }] }], meta: { result_count: 1 } };
    await f.run(() => Response.json(bad));
    const before = await records(f.root);
    // Both the original raw and a different, otherwise valid receipt must stay
    // barred while this author's primary reservation remains unresolved.
    for (const body of [bad, page()]) await expect(importCapturedXPage({
      dataDir: f.root, settings, handle: "fixture_a", raw: JSON.stringify(body), retrievedAt: iso(0),
      startTime: backfill.startTime, endTime: backfill.archive.endTime, archiveId: backfill.archive.id, budgetUsd: 1, images: [],
    })).rejects.toThrow();
    expect(await records(f.root)).toEqual(before);
  } finally { f.clean(); }
});

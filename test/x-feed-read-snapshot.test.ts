import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, linkSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as feed from "../src/data/x-feed";
import { prepareXRead } from "../src/data/x-feed-read";
import { XFeedStore, XSnapshotBusyError, XSnapshotChangedError, type XRecord } from "../src/data/x-feed-store";
import { appendJournalRows, receipt } from "../src/idea-journal";
import { digest } from "../src/price-watch-model";

const repo = resolve(import.meta.dir, ".."), at = Date.parse("2026-10-23T12:00:00Z"), userId = "9007199254740993", postId = "9007199254740994";
const reservationId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-x-snapshot-"));
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ xFeed: { enabled: true } }));
  const writer = new XFeedStore(root);
  expect(await writer.lock(new AbortController().signal)).toBe(true); writer.load(() => {});
  const events = [
    { type: "enabled", at },
    { type: "batch", userId, pending: { end: new Date(at).toISOString(), pages: 0, tokens: [] } },
    { type: "reserve", reservation: { id: reservationId, kind: "post", maximum: 1, units: 50, months: ["2026-10"], at } },
    { type: "response", reservationId, settled: { at, ids: [postId], units: 50, expectedUnits: 50 }, timeline: { userId, since: postId, posts: [{ source: "x", poster: "fixture_a", userId, retrievedAt: new Date(at).toISOString(), post: { id: postId, text: "Synthetic stored source.", created_at: new Date(at - 1000).toISOString() } }] } },
  ];
  const records = events.map(event => writer.append(event, () => {}));
  return { root, writer, records, dir: join(root, "x-feed/records"), clean: async () => { await writer.close(); rmSync(root, { recursive: true, force: true }); } };
}
async function interactive(root: string, code = "console.log(JSON.stringify(await readXFeed({offset:0,limit:1})));", imports = "") {
  const child = Bun.spawn([process.execPath, "-e", `import {readXFeed, xFeedSummary} from './src/data/x-feed-read'; import {XFeedStore} from './src/data/x-feed-store'; import {spyOn} from 'bun:test'; ${imports} globalThis.fetch = async()=>{throw Error('Synthetic reads forbid network');}; ${code}`], {
    cwd: repo, env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(err).toBe(""); expect(exit).toBe(0); return JSON.parse(out);
}

test("interactive stored posts remain readable with a held writer lock and half-written pending tail", async () => {
  const f = await fixture();
  try {
    // append() writes and fsyncs this private name before exposing a commit.
    const pending = join(f.dir, ".pending-0000000005-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    writeFileSync(pending, '{"version":1,"sequence":5', { mode: 0o600 });
    const before = readdirSync(f.dir), start = performance.now(), page = await interactive(f.root);
    expect(page.posts.map((p: any) => p.text)).toEqual(["Synthetic stored source."]);
    expect(page.sourceBoundary.throughSequence).toBe(4); expect(page.acknowledgement).toBe("none");
    expect(page.confirmReceipt).toBeUndefined(); expect(performance.now() - start).toBeLessThan(30000);
    expect(readdirSync(f.dir)).toEqual(before); expect(readFileSync(pending, "utf8")).toBe('{"version":1,"sequence":5');
    const contender = new XFeedStore(f.root, true);
    try { expect(await contender.lock(new AbortController().signal)).toBe(false); } finally { await contender.close(); }
  } finally { await f.clean(); }
});

test("50,000 records and 34 historical acknowledgements need one semantic replay, even with the writer lock held", async () => {
  const f = await fixture();
  const replay = spyOn(feed, "xPostsFromRecords");
  try {
    let previous = f.records.at(-1)!.digest;
    for (let sequence = 5; sequence <= 50000; sequence++) {
      const event = { type: "run", at }, record: XRecord = { version: 1, sequence, previous, event, digest: createHash("sha256").update(JSON.stringify([1, sequence, previous, event])).digest("hex") };
      writeFileSync(join(f.dir, `${String(sequence).padStart(10, "0")}.json`), JSON.stringify(record) + "\n", { mode: 0o600 }); previous = record.digest;
    }
    const rows = Array.from({ length: 34 }, (_, i) => {
      const through = 4 + i, r = JSON.parse(readFileSync(join(f.dir, `${String(through).padStart(10, "0")}.json`), "utf8"));
      return receipt("publication_commit", { id: `synthetic-x-read-${i}`, count: 0, hash: digest(""), xFeedAck: { version: 1, throughSequence: through, throughDigest: r.digest, offset: 1 } });
    });
    appendJournalRows(f.root, rows);
    const start = performance.now(), snapshot = await prepareXRead(f.root, new AbortController().signal);
    expect(snapshot).toMatchObject({ throughSequence: 50000, totalPosts: 1, afterOffset: 1, enabledAt: at });
    expect(replay).toHaveBeenCalledTimes(1); expect(performance.now() - start).toBeLessThan(30000);
    // The same bound applies to the actual interactive response, not just preparation.
    const page = await interactive(f.root, `const replay=spyOn(feed,'xPostsFromRecords'); const page=await readXFeed({offset:0,limit:1}); console.log(JSON.stringify({page,replays:replay.mock.calls.length}));`, "import * as feed from './src/data/x-feed';");
    expect(page.page.posts).toHaveLength(1); expect(page.page.sourceBoundary.throughSequence).toBe(50000); expect(page.replays).toBe(1);
  } finally { replay.mockRestore(); await f.clean(); }
}, 30000);

test("appending after the directory listing leaves the reader on its original verified prefix", async () => {
  const f = await fixture(), reader = new XFeedStore(f.root, true); let guards = 0;
  try {
    const records = reader.readSnapshot(() => { if (++guards === 2) f.writer.append({ type: "run", at }, () => {}); });
    expect(records).toEqual(f.records); expect(readdirSync(f.dir)).toHaveLength(5);
    expect(() => reader.append({ type: "run", at }, () => {})).toThrow(); // snapshot grants no writer authority
  } finally { await reader.close(); await f.clean(); }
});

for (const part of ["x-feed", "records", "root"] as const) test(`replacing ${part} mid-read refuses the snapshot`, async () => {
  const f = await fixture(), reader = new XFeedStore(f.root, true); let guards = 0;
  try {
    expect(() => reader.readSnapshot(() => {
      if (++guards !== 3) return;
      if (part === "root") { renameSync(f.root, `${f.root}-old`); mkdirSync(f.root, { mode: 0o700 }); }
      else { const target = part === "x-feed" ? join(f.root, "x-feed") : f.dir; renameSync(target, `${target}-old`); mkdirSync(target, { mode: 0o700 }); }
    })).toThrow(XSnapshotChangedError);
  } finally { await reader.close(); await f.clean(); if (part === "root") rmSync(`${f.root}-old`, { recursive: true, force: true }); }
});

for (const change of ["replace", "truncate", "rewrite", "remove"] as const) test(`an already-read record cannot ${change} unnoticed`, async () => {
  const f = await fixture(), reader = new XFeedStore(f.root, true), first = join(f.dir, "0000000001.json"); let guards = 0;
  utimesSync(first, new Date(at), new Date(at));
  try {
    expect(() => reader.readSnapshot(() => {
      if (++guards !== 5) return; // first commit closed; next commit not opened yet
      if (change === "replace") { const replacement = join(f.root, "replacement"); writeFileSync(replacement, readFileSync(first), { mode: 0o600 }); renameSync(replacement, first); }
      if (change === "truncate") writeFileSync(first, "", { mode: 0o600 });
      if (change === "rewrite") writeFileSync(first, readFileSync(first));
      if (change === "remove") unlinkSync(first);
    })).toThrow(XSnapshotChangedError);
  } finally { await reader.close(); await f.clean(); }
});

test("a linked commit is refused with a plain retry reason and is never repaired by a reader", async () => {
  const f = await fixture();
  try {
    const committed = join(f.dir, "0000000004.json"), pending = join(f.dir, ".pending-0000000004-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"); linkSync(committed, pending);
    const page = await interactive(f.root);
    expect(page.unavailable).toBe(new XSnapshotBusyError().message); expect(page.posts).toBeUndefined();
    expect(statSync(committed).nlink).toBe(2); expect(readFileSync(pending)).toEqual(readFileSync(committed));
  } finally { await f.clean(); }
});

test("slow loads and private storage failures return bounded plain reasons without raw details", async () => {
  const f = await fixture();
  try {
    const timeout = await interactive(f.root, `let now=0; spyOn(performance,'now').mockImplementation(()=>now); const load=XFeedStore.prototype.readSnapshot; spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(function(guard){now=30001;return load.call(this,guard)}); console.log(JSON.stringify(await readXFeed({})));`);
    expect(timeout.unavailable).toContain("longer than 30 seconds");
    const changed = await interactive(f.root, `spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(()=>{throw new XSnapshotChangedError()}); console.log(JSON.stringify(await readXFeed({})));`, "import {XSnapshotChangedError} from './src/data/x-feed-store';");
    expect(changed.unavailable).toBe(new XSnapshotChangedError().message);
    const failed = await interactive(f.root, `spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(()=>{throw Error('/synthetic/private/path synthetic-hidden-value')}); console.log(JSON.stringify(await readXFeed({})));`);
    expect(failed.unavailable).toBe("Stored X feed read failed unexpectedly (Error); no posts were marked read."); expect(JSON.stringify(failed)).not.toContain("synthetic");
    const invalid = await interactive(f.root, `console.log(JSON.stringify(await readXFeed({offset:2})));`);
    expect(invalid.unavailable).toBe("Stored X feed failed its integrity check (offset); no posts were marked read.");
    const cancelled = await interactive(f.root, `const c=new AbortController();c.abort(Error('/synthetic/private/path'));console.log(JSON.stringify(await readXFeed({},undefined,c.signal)));`);
    expect(cancelled.unavailable).toContain("cancelled");
  } finally { await f.clean(); }
});

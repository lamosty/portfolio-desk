import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { XFeedStore } from "../src/data/x-feed-store";
import { appendJournalRows, receipt } from "../src/idea-journal";
import { digest } from "../src/price-watch-model";

const repo = resolve(import.meta.dir, ".."), at = Date.parse("2026-10-23T12:00:00Z");
async function fixture(script = `const r=JSON.parse(await Bun.stdin.text());console.log(JSON.stringify({sentinel:"released",op:r.op,rootMatches:r.root===process.env.DESK_DATA_DIR,environmentMatches:process.env.X_CHILD_FIXTURE==="synthetic"}));`) {
  const root = mkdtempSync(join(tmpdir(), "desk-x-child-")), released = join(root, "release");
  mkdirSync(join(released, "scripts"), { recursive: true }); mkdirSync(join(root, "notes"));
  writeFileSync(join(released, "scripts/x-feed-child.ts"), script);
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ xFeed: { enabled: true }, marketdata: { dailyBudget: 0 } }));
  const writer = new XFeedStore(root); expect(await writer.lock(new AbortController().signal)).toBe(true); writer.load(() => {});
  const userId = "9007199254740993", postId = "9007199254740994", reservationId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const records = [
    { type: "enabled", at },
    { type: "batch", userId, pending: { end: new Date(at).toISOString(), pages: 0, tokens: [] } },
    { type: "reserve", reservation: { id: reservationId, kind: "post", maximum: 1, units: 50, months: ["2026-10"], at } },
    { type: "response", reservationId, settled: { at, ids: [postId], units: 50, expectedUnits: 50 }, timeline: { userId, since: postId, posts: [{ source: "x", poster: "fixture_a", userId, retrievedAt: new Date(at).toISOString(), post: { id: postId, text: "Synthetic source.", created_at: new Date(at - 1000).toISOString() } }] } },
  ].map(event => writer.append(event, () => {}));
  await writer.close();
  return { root, released, records, clean: () => rmSync(root, { recursive: true, force: true }) };
}
async function probe(f: Awaited<ReturnType<typeof fixture>>, code: string, released = f.released) {
  const child = Bun.spawn([process.execPath, "-e", code], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!,
    PATH: process.env.PATH!, HOME: f.root, DESK_DATA_DIR: f.root, DESK_RELEASE_ROOT: released,
    DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0", X_CHILD_FIXTURE: "synthetic",
  }, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(err).toBe(""); expect(exit).toBe(0); return JSON.parse(out);
}
const imports = `import {runXFeedChild,releasedXFeedRead,releasedXFeedSummary,releasedXImage,xFeedReleaseRoot} from './src/x-feed-child';`;

test("old parent routes ordinary tool reads, summaries and images to the selected release", async () => {
  const f = await fixture(); try {
    const result = await probe(f, `${imports} import {readXFeedTool} from './src/tools';
      console.log(JSON.stringify(await Promise.all([readXFeedTool({format:'compact'}),releasedXFeedSummary(),releasedXImage({})])));`);
    expect(result.map((r: any) => r.op)).toEqual(["read", "summary", "image"]);
    for (const r of result) expect(r).toMatchObject({ sentinel: "released", rootMatches: true, environmentMatches: true });
    // Resolve afresh after a release switch, even though the parent module is cached.
    const switched = await probe(f, `${imports} const first=await releasedXFeedRead({});process.env.DESK_RELEASE_ROOT=${JSON.stringify(repo)};const second=await releasedXFeedRead({});console.log(JSON.stringify({first,second}));`);
    expect(switched.first.sentinel).toBe("released"); expect(switched.second.posts).toHaveLength(1); expect(switched.second.acknowledgement).toBe("none");
  } finally { f.clean(); }
});

test("native xread and its frozen summary stay in the parent until the saved note acknowledges", async () => {
  const f = await fixture(); try {
    const result = await probe(f, `${imports}
      import {nativeXReadSaved} from './src/data/x-feed-read';import {writeFileSync} from 'node:fs';import {join} from 'node:path';import {XFeedStore} from './src/data/x-feed-store';
      const page=await releasedXFeedRead({purpose:'xread'});await releasedXFeedRead({purpose:'xread',receipt:page.confirmReceipt});
      const w=new XFeedStore(process.env.DESK_DATA_DIR);await w.lock(new AbortController().signal);w.load(()=>{});w.append({type:'run',at:${at}},()=>{});await w.close();
      const summary=await releasedXFeedSummary();const title='X read 2026-10-23 08:00';
      writeFileSync(join(process.env.DESK_DATA_DIR,'notes','fixture.md'),'---\\ntitle: '+JSON.stringify(title)+'\\nsource: background\\njob: "xread"\\n---\\nSynthetic saved read.\\n',{mode:0o600});
      const saved=await nativeXReadSaved({title,source:'background',job:'xread'},'fixture.md');
      console.log(JSON.stringify({page,summary,saved,after:await releasedXFeedSummary()}));`);
    expect(result.page.posts).toHaveLength(1); expect(result.page.acknowledgement).toBe("canonical_xread_note_saved_only");
    expect(result.summary.sourceBoundary).toEqual(result.page.sourceBoundary); expect(result.summary.unreadPosts).toBe(0);
    expect(result.saved.xFeedReadAcknowledged).toBe(1); expect(result.after.sentinel).toBe("released");
  } finally { f.clean(); }
});

test("a release from before the helper has no entry script, so this tree reads instead", async () => {
  const f = await fixture(); try {
    mkdirSync(join(f.root, ".desk-runtime/current/scripts"), { recursive: true });
    const result = await probe(f, `${imports} delete process.env.DESK_RELEASE_ROOT;console.log(JSON.stringify({checkout:xFeedReleaseRoot(${JSON.stringify(f.root)}),snapshot:xFeedReleaseRoot(${JSON.stringify(join(f.root, ".desk-runtime/old"))})}));`);
    expect(result).toEqual({ checkout: f.root, snapshot: join(f.root, ".desk-runtime/old") });
  } finally { f.clean(); }
});
test("release root resolves overrides, checkout installations, runtime snapshots and a bare tree", async () => {
  const f = await fixture(); try {
    mkdirSync(join(f.root, ".desk-runtime/current/scripts"), { recursive: true });
    writeFileSync(join(f.root, ".desk-runtime/current/scripts/x-feed-child.ts"), "");
    const result = await probe(f, `${imports} const override=xFeedReleaseRoot();delete process.env.DESK_RELEASE_ROOT;console.log(JSON.stringify({override,checkout:xFeedReleaseRoot(${JSON.stringify(f.root)}),snapshot:xFeedReleaseRoot(${JSON.stringify(join(f.root, ".desk-runtime/old"))}),bare:xFeedReleaseRoot(${JSON.stringify(f.released)})}));`);
    expect(result).toEqual({ override: f.released, checkout: join(f.root, ".desk-runtime/current"), snapshot: join(f.root, ".desk-runtime/current"), bare: f.released });
  } finally { f.clean(); }
});

test("helper start, exit and invalid output failures stay plain and never forward stderr", async () => {
  for (const [script, message] of [
    [`console.error('/synthetic/private/path hidden-value');process.exit(7);`, "exited unsuccessfully"],
    [`console.log('not-json /synthetic/private/path hidden-value');`, "returned invalid JSON"],
    [`console.log('null');`, "returned invalid JSON"],
  ]) {
    const f = await fixture(script); try {
      const result = await probe(f, `${imports} console.log(JSON.stringify(await releasedXFeedRead({})));`);
      expect(result.unavailable).toBe(`The X read helper ${message}; no posts were marked read.`); expect(JSON.stringify(result)).not.toContain("synthetic");
      const missing = await probe(f, `${imports} console.log(JSON.stringify(await releasedXFeedSummary()));`, join(f.root, "missing"));
      expect(missing.unavailable).toBe("The X summary helper could not start; no posts were marked read.");
    } finally { f.clean(); }
  }
});

for (const mode of ["timeout", "abort"] as const) test(`helper ${mode} kills the child and returns its own reason`, async () => {
  const f = await fixture(`setInterval(()=>{},1000);await new Promise(()=>{});`); try {
    const result = await probe(f, `${imports} import {spyOn} from 'bun:test';
      const spawn=Bun.spawn.bind(Bun),realTimer=globalThis.setTimeout;let child,cap;
      spyOn(Bun,'spawn').mockImplementation((...args)=>{child=spawn(...args);return child;});
      spyOn(globalThis,'setTimeout').mockImplementation((fn,ms,...args)=>{if(ms===40000)cap=ms;return realTimer(fn,ms===40000?${mode === "timeout" ? 100 : 2000}:ms,...args);});
      const c=new AbortController();${mode === "abort" ? "realTimer(()=>c.abort(Error('/synthetic/private/path')),100);" : ""}
      const result=await runXFeedChild('read',{},process.env.DESK_DATA_DIR,c.signal);await child.exited;
      console.log(JSON.stringify({result,cap,killed:child.signalCode!==null}));`);
    expect(result.cap).toBe(40000); expect(result.killed).toBe(true);
    expect(result.result.unavailable).toBe(`The X read helper ${mode === "timeout" ? "timed out after 40 seconds" : "was cancelled"}; no posts were marked read.`);
    const cancelled = await probe(f, `${imports}const c=new AbortController();c.abort();console.log(JSON.stringify(await runXFeedChild('image',{},process.env.DESK_DATA_DIR,c.signal)));`);
    expect(cancelled.isError).toBe(true); expect(cancelled.content[0].text).toContain("image helper was cancelled");
  } finally { f.clean(); }
});

test("tampered acknowledgement digest names the check without leaking source data", async () => {
  const f = await fixture(); try {
    appendJournalRows(f.root, [receipt("publication_commit", { id: "synthetic", count: 0, hash: digest(""), notes: [], xFeedAck: { version: 1, throughSequence: 4, throughDigest: "0".repeat(64), offset: 1 } })]);
    const result = await probe(f, `${imports}console.log(JSON.stringify(await releasedXFeedRead({})));`, repo);
    expect(result.unavailable).toBe("Stored X feed failed its integrity check (saved acknowledgement digest differs); no posts were marked read.");
  } finally { f.clean(); }
});

test("semantic replay failure names its record, fixed event type and throwing source line", async () => {
  const f = await fixture(); try {
    const writer = new XFeedStore(f.root); await writer.lock(new AbortController().signal); writer.load(() => {}); writer.append({ type: "reserve", reservation: { id: "synthetic-private-id" } }, () => {}); await writer.close();
    const result = await probe(f, `${imports}console.log(JSON.stringify(await releasedXFeedRead({})));`, repo);
    expect(result.unavailable).toMatch(/^Stored X feed replay failed at record 5 \(reserve, x-feed\.ts:\d+\); no posts were marked read\.$/);
    expect(result.unavailable).not.toContain("synthetic"); expect(result.unavailable).not.toContain(f.root);
  } finally { f.clean(); }
});

test("unexpected failures disclose only the error class and a real errno code", async () => {
  const f = await fixture(); try {
    const result = await probe(f, `import {spyOn} from 'bun:test';import {XFeedStore} from './src/data/x-feed-store';import {readXFeed} from './src/data/x-feed-read';
      spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(()=>{throw Object.assign(new TypeError('/synthetic/private/path hidden-value'),{name:'private-name',code:'EACCES'});});
      console.log(JSON.stringify(await readXFeed({})));`);
    expect(result.unavailable).toBe("Stored X feed read failed unexpectedly (TypeError, EACCES); no posts were marked read.");
  } finally { f.clean(); }
});

test("transient busy records retry once for ordinary reads, while native reads do not retry", async () => {
  const f = await fixture(); try {
    const result = await probe(f, `import {spyOn} from 'bun:test';import {XFeedStore,XSnapshotBusyError} from './src/data/x-feed-store';import {readXFeed} from './src/data/x-feed-read';
      const original=XFeedStore.prototype.readSnapshot;let calls=0;const mock=spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(function(guard){if(++calls===1)throw new XSnapshotBusyError();return original.call(this,guard);});
      const ordinary=await readXFeed({});const ordinaryCalls=calls;calls=0;const native=await readXFeed({purpose:'xread'});
      console.log(JSON.stringify({ordinary,ordinaryCalls,native,nativeCalls:calls}));`);
    expect(result.ordinaryCalls).toBe(2); expect(result.ordinary.posts).toHaveLength(1);
    expect(result.nativeCalls).toBe(1); expect(result.native.unavailable).toContain("collector is finishing");
  } finally { f.clean(); }
});

for (const op of ["read", "summary"] as const) test(`${op} retries an acknowledgement beyond its loaded boundary and then succeeds`, async () => {
  const f = await fixture(); try {
    appendJournalRows(f.root, [receipt("publication_commit", { id: "synthetic", count: 0, hash: digest(""), notes: [], xFeedAck: { version: 1, throughSequence: 4, throughDigest: f.records[3]!.digest, offset: 1 } })]);
    const result = await probe(f, `import {spyOn} from 'bun:test';import {XFeedStore} from './src/data/x-feed-store';import {readXFeed,xFeedSummary} from './src/data/x-feed-read';
      const original=XFeedStore.prototype.readSnapshot;let calls=0;spyOn(XFeedStore.prototype,'readSnapshot').mockImplementation(function(guard){const rows=original.call(this,guard);return ++calls===1?rows.slice(0,-1):rows;});
      const start=performance.now();const result=await ${op === "read" ? "readXFeed({})" : "xFeedSummary()"};console.log(JSON.stringify({result,calls,elapsed:performance.now()-start}));`);
    expect(result.calls).toBe(2); expect(result.elapsed).toBeGreaterThanOrEqual(1900); expect(result.result.unavailable).toBeUndefined();
    if (op === "read") expect(result.result.posts).toEqual([]); else expect(result.result.unreadPosts).toBe(0);
  } finally { f.clean(); }
});

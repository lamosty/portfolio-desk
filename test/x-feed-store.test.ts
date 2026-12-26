import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, linkSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { XFeedStore } from "../src/data/x-feed-store";
const root = resolve(import.meta.dir, "..");
function fixture() { const dir = mkdtempSync(join(tmpdir(), "desk-x-storage-")); return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) }; }
test("numbered immutable journal preserves state/collection atomically and private single-link modes", async () => {
  const f = fixture(); let s: XFeedStore | undefined; try {
    s = new XFeedStore(f.dir); expect(await s.lock(new AbortController().signal)).toBe(true); expect(s.load(() => {})).toEqual([]);
    s.append({ synthetic: "reserve" }, () => {}); s.append({ synthetic: "response with raw collection" }, () => {}); await s.close(); s = undefined;
    const files = readdirSync(join(f.dir, "x-feed/records")).sort(); expect(files).toEqual(["0000000001.json", "0000000002.json"]);
    for (const name of files) { const st = statSync(join(f.dir, "x-feed/records", name)); expect(st.mode & 0o777).toBe(0o600); expect(st.nlink).toBe(1); }
    for (const name of ["x-feed", "x-feed/records"]) expect(statSync(join(f.dir, name)).mode & 0o777).toBe(0o700);
    s = new XFeedStore(f.dir); expect(await s.lock(new AbortController().signal)).toBe(true); expect(s.load(() => {}).map(r => r.event)).toEqual([{ synthetic: "reserve" }, { synthetic: "response with raw collection" }]);
    const before = readFileSync(join(f.dir, "x-feed/records/0000000001.json")); expect(() => s!.append({ synthetic: "abort" }, () => { throw Error("stop"); })).toThrow(); expect(readFileSync(join(f.dir, "x-feed/records/0000000001.json"))).toEqual(before);
  } finally { await s?.close(); f.clean(); }
});
test("OS lock is exclusive, parent crash releases it, and durable reservation survives process restart", async () => {
  const f = fixture(); let child: ReturnType<typeof Bun.spawn> | undefined, s: XFeedStore | undefined;
  try {
    child = Bun.spawn([process.execPath, "test/fixtures/x-feed-probe.ts", "hold", f.dir], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader(), value = await reader.read(); expect(new TextDecoder().decode(value.value)).toBe("READY\n"); reader.releaseLock();
    s = new XFeedStore(f.dir); expect(await s.lock(new AbortController().signal)).toBe(false); await s.close(); s = undefined;
    child.kill(); await child.exited; child = undefined; // exact own test subprocess only
    await new Promise(r => setTimeout(r, 30));
    s = new XFeedStore(f.dir); expect(await s.lock(new AbortController().signal)).toBe(true); expect(s.load(() => {})[0]!.event).toMatchObject({ type: "reserve", reservation: { units: 100 } });
  } finally { if (child) { child.kill(); await child.exited; } await s?.close(); f.clean(); }
});
test("only exact hard-link pair left by interrupted commit is recovered; unrelated pending bytes remain untouched", async () => {
  const f = fixture(); let s: XFeedStore | undefined; try {
    s = new XFeedStore(f.dir); await s.lock(new AbortController().signal); s.load(() => {}); s.append({ synthetic: "complete commit" }, () => {}); await s.close(); s = undefined;
    const dir = join(f.dir, "x-feed/records"), committed = join(dir, "0000000001.json"), pending = join(dir, ".pending-0000000001-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"), foreign = join(dir, ".pending-0000000002-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    linkSync(committed, pending); writeFileSync(foreign, "foreign unused temporary bytes", { mode: 0o600 });
    s = new XFeedStore(f.dir); await s.lock(new AbortController().signal); expect(s.load(() => {})).toHaveLength(1); expect(statSync(committed).nlink).toBe(1); expect(readdirSync(dir)).not.toContain(pending.split("/").at(-1)!); expect(readFileSync(foreign, "utf8")).toBe("foreign unused temporary bytes");
  } finally { await s?.close(); f.clean(); }
});
for (const kind of ["symlink", "hardlink", "fifo", "loose", "corrupt", "missing-sequence"] as const) test(`state ${kind} is refused without mode repair/external writes`, async () => {
  const f = fixture(); let s: XFeedStore | undefined; try {
    s = new XFeedStore(f.dir); await s.lock(new AbortController().signal); s.load(() => {}); s.append({ synthetic: true }, () => {}); await s.close(); s = undefined;
    const file = join(f.dir, "x-feed/records/0000000001.json"), external = join(f.dir, "external"); writeFileSync(external, readFileSync(file), { mode: 0o600 });
    if (kind === "symlink") { unlinkSync(file); symlinkSync(external, file); }
    if (kind === "hardlink") { unlinkSync(file); linkSync(external, file); }
    if (kind === "fifo") { unlinkSync(file); expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0); }
    if (kind === "loose") { unlinkSync(file); writeFileSync(file, readFileSync(external), { mode: 0o644 }); }
    if (kind === "corrupt") writeFileSync(file, "{\n");
    if (kind === "missing-sequence") unlinkSync(file); // a later record without its chain predecessor
    if (kind === "missing-sequence") writeFileSync(join(f.dir, "x-feed/records/0000000002.json"), readFileSync(external), { mode: 0o600 });
    const before = readFileSync(external), mode = statSync(external).mode;
    s = new XFeedStore(f.dir); await s.lock(new AbortController().signal); const start = performance.now(); expect(() => s!.load(() => {})).toThrow(); expect(performance.now() - start).toBeLessThan(1000); expect(readFileSync(external)).toEqual(before); expect(statSync(external).mode).toBe(mode);
  } finally { await s?.close(); f.clean(); }
});
test("symlinked private directory/lock are refused before owned work", async () => {
  const f = fixture(); const target = join(f.dir, "target"); mkdirSync(target, { mode: 0o700 }); try { symlinkSync(target, join(f.dir, "x-feed")); expect(() => new XFeedStore(f.dir)).toThrow(); expect(readdirSync(target)).toEqual([]); } finally { f.clean(); }
});

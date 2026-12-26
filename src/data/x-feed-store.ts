import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, writeSync, fsyncSync, mkdirSync, readdirSync, linkSync, unlinkSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { X_MEDIA_LIMITS } from "./x-feed-media";

export const X_STORE_LIMITS = { records: 100000, totalBytes: 512 * 1024 * 1024, recordBytes: 16 * 1024 * 1024 } as const;
export const xStoreError = () => new Error("X feed private storage is unavailable.");
export class XSnapshotBusyError extends Error {
  constructor() { super("The collector is finishing a stored record; try again in a minute."); }
}
export class XSnapshotChangedError extends Error {
  constructor() { super("The stored X feed changed during the read; try again."); }
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const regular = (s: Stats, links = 1) => s.isFile() && s.nlink === links && s.uid === process.getuid?.() && (s.mode & 0o777) === 0o600;
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
function recordTime(event: unknown, stat: Stats): number {
  const e = event as any;
  // Batch end/start describe a requested historical interval, not its commit.
  // Those events (and list-failed) have no collection clock: immutable-file
  // mtime is the fallback, never a post's publication timestamp. A run carrying
  // recovery metadata preserves lastRun in at; use the nested operation clock,
  // or mtime for historyCovered, which has no operation clock of its own.
  const at = e?.type === "run" && (e.transportFailure || e.operatorAcknowledgement || e.historyCovered)
    ? e.transportFailure?.at ?? e.operatorAcknowledgement?.at
    : e?.at ?? e?.settled?.at ?? e?.reservation?.at ?? e?.skip?.at ?? e?.charge?.recordedAt ?? e?.pending?.startedAt;
  return Number.isSafeInteger(at) && at >= 0 ? at : stat.mtimeMs;
}
function path(fd: number, name: string) { if (!name || [".", ".."].includes(name) || /[\x00/]/.test(name)) throw xStoreError(); return `/proc/self/fd/${fd}/${name}`; }
function anchoredRoot(root: string) {
  let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const p of resolve(root).split("/").filter(Boolean)) { const next = openSync(path(fd, p), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); closeSync(fd); fd = next; }
    return fd;
  } catch { closeSync(fd); throw xStoreError(); }
}
function privateDir(parent: number, name: string, create = true) {
  if (create) try { mkdirSync(path(parent, name), { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw xStoreError(); }
  const fd = openSync(path(parent, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), s = fstatSync(fd);
  if (s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) { closeSync(fd); throw xStoreError(); }
  if (create) fsyncSync(parent); return fd;
}
export type XRecord = { version: 1; sequence: number; previous: string; event: unknown; digest: string };
/** Immutable, numbered commits are both the raw collection and durable state
 * journal. Reconstructing them avoids a state/log crash ordering gap. */
export class XFeedStore {
  private root: number;
  private directory: number;
  private records: number;
  private lockFd: number;
  private holder?: ReturnType<typeof Bun.spawn>;
  private sequence = 0;
  private previous = "";
  private totalBytes = 0;
  private loaded = false;
  private dataDir: string;
  private sourceRecords = new Map<number, XRecord>();
  constructor(dataDir: string, existingOnly = false) {
    this.dataDir = resolve(dataDir);
    this.root = anchoredRoot(dataDir);
    this.directory = this.records = this.lockFd = -1;
    try {
      this.directory = privateDir(this.root, "x-feed", !existingOnly); this.records = privateDir(this.directory, "records", !existingOnly);
      this.lockFd = openSync(path(this.directory, "collector.lock"), constants.O_RDWR | (existingOnly ? 0 : constants.O_CREAT) | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      if (!regular(fstatSync(this.lockFd))) throw xStoreError();
    } catch { this.closeDescriptors(); throw xStoreError(); }
  }
  private checkAnchors() {
    if (!same(fstatSync(this.directory), lstatSync(path(this.root, "x-feed"))) || !same(fstatSync(this.records), lstatSync(path(this.directory, "records"))) || !same(fstatSync(this.lockFd), lstatSync(path(this.directory, "collector.lock")))) throw xStoreError();
  }
  private checkOwned() {
    if (!this.holder || this.holder.exitCode !== null) throw xStoreError();
    this.checkAnchors();
  }
  private checkSnapshotAnchors() {
    let root: number | undefined;
    try {
      root = anchoredRoot(this.dataDir);
      if (!same(fstatSync(this.root), fstatSync(root))) throw xStoreError();
      this.checkAnchors();
    } catch { throw new XSnapshotChangedError(); }
    finally { if (root !== undefined) closeSync(root); }
  }
  async lock(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    // flock opens the already-verified anchored FD, never an untrusted path.
    // Parent death closes stdin: the holder exits and the kernel releases lock.
    const child = Bun.spawn(["flock", "-n", `/proc/${process.pid}/fd/${this.lockFd}`, process.execPath, "-e", 'process.stdout.write("READY\\n"); await Bun.stdin.text();'], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => child.kill(); signal.addEventListener("abort", stop, { once: true });
    try {
      const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
      const result = await Promise.race([reader.read(), new Promise<never>((_, reject) => { timer = setTimeout(() => { child.kill(); reject(xStoreError()); }, 1000); })]);
      reader.releaseLock();
      if (signal.aborted) throw xStoreError();
      if (result.done) { await child.exited; return false; }
      if (new TextDecoder().decode(result.value) !== "READY\n") throw xStoreError();
      this.holder = child; this.checkOwned(); return true;
    } catch { child.kill(); await child.exited; throw xStoreError(); }
    finally { if (timer) clearTimeout(timer); signal.removeEventListener("abort", stop); }
  }
  load(guard: () => void, recover = true): XRecord[] {
    return this.loadRecords(guard, recover, false);
  }
  /** The writer only adds immutable, numbered commits. Freeze the directory
   * listing and verify its entire prefix without taking the writer's long-lived
   * lock. A still-linked tail is refused, never repaired or silently skipped.
   * This grants no append/media-write authority: those still require lock(). */
  readSnapshot(guard: () => void): XRecord[] {
    return this.loadRecords(guard, false, true);
  }
  /** Read backwards through immutable commits, verifying the chain within this
   * suffix, including the first older record used only as a boundary. Nothing
   * before that boundary is opened. This is not a writer-state replay. */
  readSnapshotSuffix(cutoff: number, guard: () => void): XRecord[] {
    guard(); this.checkSnapshotAnchors();
    if (this.loaded || !Number.isFinite(cutoff)) throw xStoreError();
    const names = readdirSync(`/proc/self/fd/${this.records}`), commits = names.filter(n => /^\d{10}\.json$/.test(n)).sort();
    if (commits.length > X_STORE_LIMITS.records || names.length > X_STORE_LIMITS.records + 1000 || names.some(n => !/^\d{10}\.json$/.test(n) && !/^\.pending-\d{10}-[a-f0-9-]+$/.test(n))) throw xStoreError();
    // Checking names costs no record reads and still refuses missing commits.
    if (commits.some((name, i) => name !== `${String(i + 1).padStart(10, "0")}.json`)) throw xStoreError();
    const result: XRecord[] = [], identities: { name: string; stat: Stats }[] = [];
    let newer: XRecord | undefined, totalBytes = 0;
    for (let i = commits.length - 1; i >= 0; i--) {
      guard(); const name = commits[i]!;
      let fd: number;
      try { fd = openSync(path(this.records, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new XSnapshotChangedError(); throw xStoreError(); }
      try {
        const s = fstatSync(fd);
        if (regular(s, 2)) throw new XSnapshotBusyError();
        if (!regular(s) || s.size > X_STORE_LIMITS.recordBytes || totalBytes + s.size > X_STORE_LIMITS.totalBytes) throw xStoreError();
        const chunks: Buffer[] = []; let count = 0;
        while (true) {
          guard(); const b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, null); if (!n) break;
          count += n;
          if (count > X_STORE_LIMITS.recordBytes || totalBytes + count > X_STORE_LIMITS.totalBytes) throw xStoreError();
          chunks.push(b.subarray(0, n));
        }
        const current = fstatSync(fd);
        let linked: Stats;
        try { linked = lstatSync(path(this.records, name)); } catch { throw new XSnapshotChangedError(); }
        if (!regular(current) || current.size !== s.size || current.mtimeMs !== s.mtimeMs || current.ctimeMs !== s.ctimeMs || !same(s, linked)) throw new XSnapshotChangedError();
        identities.push({ name, stat: current });
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== s.size || !bytes.length || bytes.at(-1) !== 10) throw xStoreError();
        const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as XRecord;
        if (!record || record.version !== 1 || record.sequence !== i + 1
          || (record.sequence === 1 ? record.previous !== "" : typeof record.previous !== "string" || !/^[a-f0-9]{64}$/.test(record.previous))
          || record.digest !== hash(JSON.stringify([record.version, record.sequence, record.previous, record.event]))
          || newer && newer.previous !== record.digest) throw xStoreError();
        totalBytes += count;
        // Stop only when the event clock and the commit file's mtime both predate
        // the cutoff: a stray old event time may read more, never fewer, records.
        if (Math.max(recordTime(record.event, current), current.mtimeMs) < cutoff) break;
        result.push(record); newer = record;
      } finally { closeSync(fd); }
    }
    for (const { name, stat } of identities) {
      guard(); let current: Stats;
      try { current = lstatSync(path(this.records, name)); } catch { throw new XSnapshotChangedError(); }
      if (!regular(current) || !same(stat, current) || stat.size !== current.size || stat.mtimeMs !== current.mtimeMs || stat.ctimeMs !== current.ctimeMs) throw new XSnapshotChangedError();
    }
    guard(); this.checkSnapshotAnchors(); this.loaded = true;
    return result.reverse();
  }
  private loadRecords(guard: () => void, recover: boolean, snapshot: boolean): XRecord[] {
    const check = () => snapshot ? this.checkSnapshotAnchors() : this.checkOwned();
    guard(); check(); if (this.loaded) throw xStoreError();
    const names = readdirSync(`/proc/self/fd/${this.records}`), commits = names.filter(n => /^\d{10}\.json$/.test(n)).sort();
    if (commits.length > X_STORE_LIMITS.records || names.length > X_STORE_LIMITS.records + 1000 || names.some(n => !/^\d{10}\.json$/.test(n) && !/^\.pending-\d{10}-[a-f0-9-]+$/.test(n))) throw xStoreError();
    const result: XRecord[] = [], identities: { name: string; stat: Stats }[] = [];
    for (const name of commits) {
      guard(); const fd = openSync(path(this.records, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        let s = fstatSync(fd);
        // A crash can leave the temporary hard link after a complete commit.
        // Repair ONLY the exact inode pair; foreign/replaced files are refused.
        if (regular(s, 2)) {
          if (snapshot) throw new XSnapshotBusyError();
          if (!recover) throw xStoreError();
          const paired = names.filter(n => n.startsWith(`.pending-${name.slice(0, 10)}-`) && same(s, lstatSync(path(this.records, n))));
          if (paired.length !== 1 || !regular(lstatSync(path(this.records, paired[0]!)), 2)) throw xStoreError();
          unlinkSync(path(this.records, paired[0]!)); fsyncSync(this.records); s = fstatSync(fd);
        }
        if (!regular(s) || s.size > X_STORE_LIMITS.recordBytes || this.totalBytes + s.size > X_STORE_LIMITS.totalBytes) throw xStoreError();
        const chunks: Buffer[] = []; let count = 0;
        while (true) { guard(); const b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, null); if (!n) break; count += n; if (count > X_STORE_LIMITS.recordBytes) throw xStoreError(); chunks.push(b.subarray(0, n)); }
        const bytes = Buffer.concat(chunks); if (bytes.length !== s.size || !bytes.length || bytes.at(-1) !== 10) throw xStoreError();
        const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as XRecord;
        if (!record || record.version !== 1 || record.sequence !== this.sequence + 1 || name !== `${String(record.sequence).padStart(10, "0")}.json` || record.previous !== this.previous || record.digest !== hash(JSON.stringify([record.version, record.sequence, record.previous, record.event]))) throw xStoreError();
        if (snapshot) {
          const current = fstatSync(fd);
          if (!regular(current) || current.size !== s.size || current.mtimeMs !== s.mtimeMs || current.ctimeMs !== s.ctimeMs || !same(s, lstatSync(path(this.records, name)))) throw new XSnapshotChangedError();
          identities.push({ name, stat: current });
        }
        this.sequence = record.sequence; this.previous = record.digest; this.totalBytes += count; result.push(record); this.sourceRecords.set(record.sequence, record);
      } finally { closeSync(fd); }
    }
    // No collector path rewrites or compacts committed records. Still refuse a
    // replaced, truncated or rewritten earlier file, rather than mixing it with
    // a later file from a different store generation. Appends are harmless.
    if (snapshot) for (const { name, stat } of identities) {
      guard(); let current: Stats;
      try { current = lstatSync(path(this.records, name)); } catch { throw new XSnapshotChangedError(); }
      if (!regular(current) || !same(stat, current) || stat.size !== current.size || stat.mtimeMs !== current.mtimeMs || stat.ctimeMs !== current.ctimeMs) throw new XSnapshotChangedError();
    }
    guard(); check(); this.loaded = true; return result;
  }
  /** Reserve journal headroom before an irreversible provider read. A complete
   * page can need a raw receipt, post page and two lifecycle records per image. */
  requestCapacity() {
    this.checkOwned();
    return this.loaded && this.sequence + 400 <= X_STORE_LIMITS.records && this.totalBytes + 18 * 1024 * 1024 <= X_STORE_LIMITS.totalBytes;
  }
  preview(event: unknown): XRecord {
    this.checkOwned(); if (!this.loaded) throw xStoreError();
    const sequence = this.sequence + 1, previous = this.previous;
    return { version: 1, sequence, previous, event, digest: hash(JSON.stringify([1, sequence, previous, event])) };
  }
  append(event: unknown, guard: () => void): XRecord {
    guard(); this.checkOwned(); if (!this.loaded || this.sequence >= X_STORE_LIMITS.records) throw xStoreError();
    const sequence = this.sequence + 1, previous = this.previous;
    const record: XRecord = { version: 1, sequence, previous, event, digest: hash(JSON.stringify([1, sequence, previous, event])) };
    const bytes = Buffer.from(JSON.stringify(record) + "\n");
    if (bytes.length > X_STORE_LIMITS.recordBytes || this.totalBytes + bytes.length > X_STORE_LIMITS.totalBytes) throw xStoreError();
    const name = `${String(sequence).padStart(10, "0")}.json`, temp = `.pending-${name.slice(0, 10)}-${crypto.randomUUID()}`;
    let fd: number | undefined, identity: Stats | undefined, linked = false;
    try {
      fd = openSync(path(this.records, temp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      identity = fstatSync(fd); if (!regular(identity)) throw xStoreError();
      let offset = 0; while (offset < bytes.length) { guard(); offset += writeSync(fd, bytes, offset, bytes.length - offset); }
      fsyncSync(fd); guard(); this.checkOwned();
      if (!same(identity, lstatSync(path(this.records, temp))) || !regular(fstatSync(fd))) throw xStoreError();
      linkSync(path(this.records, temp), path(this.records, name)); linked = true;
      if (!same(identity, lstatSync(path(this.records, name))) || !same(identity, lstatSync(path(this.records, temp))) || !regular(fstatSync(fd), 2)) throw xStoreError();
      fsyncSync(this.records);
      unlinkSync(path(this.records, temp)); fsyncSync(this.records);
      if (!regular(fstatSync(fd)) || !same(identity, lstatSync(path(this.records, name)))) throw xStoreError();
      this.sequence = sequence; this.previous = record.digest; this.totalBytes += bytes.length; this.sourceRecords.set(sequence, record); return record;
    } catch { throw xStoreError(); }
    finally {
      if (identity && !linked) {
        try { const s = lstatSync(path(this.records, temp)); if (regular(s) && same(identity, s)) { unlinkSync(path(this.records, temp)); fsyncSync(this.records); } } catch { /* Unknown/replaced names are never deleted. */ }
      }
      if (fd !== undefined) closeSync(fd);
    }
  }
  private closeDescriptors() { for (const fd of [this.lockFd, this.records, this.directory, this.root]) if (fd >= 0) closeSync(fd); }
  private mediaInventory(fd: number, guard: () => void) {
    guard(); this.checkOwned(); const names = readdirSync(`/proc/self/fd/${fd}`);
    if (names.length > X_MEDIA_LIMITS.retainedFiles) throw xStoreError();
    let bytes = 0;
    for (const name of names) {
      guard(); if (!/^(?:[a-f0-9]{64}\.(?:jpg|png|webp)|\.pending-[a-f0-9-]{36})$/.test(name)) throw xStoreError();
      const f = openSync(path(fd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const s = fstatSync(f); if (!regular(s) || s.size > X_MEDIA_LIMITS.fileBytes) throw xStoreError(); bytes += s.size; } finally { closeSync(f); }
    }
    return { files: names.length, bytes };
  }
  mediaCapacity(guard: () => void) {
    const d = privateDir(this.directory, "media");
    try { const inventory = this.mediaInventory(d, guard); return inventory.files < X_MEDIA_LIMITS.retainedFiles && inventory.bytes + X_MEDIA_LIMITS.fileBytes <= X_MEDIA_LIMITS.retainedBytes; }
    finally { closeSync(d); }
  }
  readMedia(name: string, guard: () => void): Buffer {
    guard(); this.checkOwned(); return this.mediaBytes(name, guard, false);
  }
  /** Readers need no collector lock: putMedia links a name only after fsync and the
   * name is the content hash, which mediaBytes verifies. A still-linked temp name
   * (two links) is the same finished bytes. Taking the collector lock here would
   * unnecessarily block image reads while collection runs. */
  readMediaSnapshot(name: string, guard: () => void): Buffer {
    guard(); this.checkSnapshotAnchors(); return this.mediaBytes(name, guard, true);
  }
  private mediaBytes(name: string, guard: () => void, snapshot: boolean): Buffer {
    if (!/^[a-f0-9]{64}\.(?:jpg|png|webp)$/.test(name)) throw xStoreError();
    const d = privateDir(this.directory, "media", false);
    try {
      const fd = openSync(path(d, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const s = fstatSync(fd); if (!(regular(s) || snapshot && regular(s, 2)) || !s.size || s.size > X_MEDIA_LIMITS.fileBytes) throw xStoreError();
        const chunks: Buffer[] = []; let bytes = 0;
        while (true) { guard(); const b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, null); if (!n) break; bytes += n; if (bytes > X_MEDIA_LIMITS.fileBytes) throw xStoreError(); chunks.push(b.subarray(0, n)); }
        const buffer = Buffer.concat(chunks); guard();
        if (buffer.length !== s.size || createHash("sha256").update(buffer).digest("hex") !== name.slice(0, 64) || !same(s, lstatSync(path(d, name))) || !same(fstatSync(d), lstatSync(path(this.directory, "media")))) throw xStoreError();
        return buffer;
      } finally { closeSync(fd); }
    } finally { closeSync(d); }
  }
  putMedia(id: string, extension: string, buffer: Buffer, guard: () => void): boolean {
    guard(); this.checkOwned(); if (!/^[a-f0-9]{64}$/.test(id) || !["jpg", "png", "webp"].includes(extension) || !buffer.length || buffer.length > X_MEDIA_LIMITS.fileBytes || createHash("sha256").update(buffer).digest("hex") !== id) throw xStoreError();
    const d = privateDir(this.directory, "media"), name = `${id}.${extension}`, temp = `.pending-${crypto.randomUUID()}`;
    let fd: number | undefined, created: Stats | undefined;
    try {
      try { lstatSync(path(d, name)); if (!this.readMedia(name, guard).equals(buffer)) throw xStoreError(); return true; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      const inventory = this.mediaInventory(d, guard); if (inventory.files >= X_MEDIA_LIMITS.retainedFiles || inventory.bytes + buffer.length > X_MEDIA_LIMITS.retainedBytes) return false;
      guard(); fd = openSync(path(d, temp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = fstatSync(fd); if (!regular(created)) throw xStoreError();
      let offset = 0; while (offset < buffer.length) { guard(); const n = writeSync(fd, buffer, offset, buffer.length - offset); if (!n) throw xStoreError(); offset += n; }
      fsyncSync(fd); guard(); this.checkOwned();
      if (!same(created, lstatSync(path(d, temp))) || !regular(fstatSync(fd)) || !same(fstatSync(d), lstatSync(path(this.directory, "media")))) throw xStoreError();
      linkSync(path(d, temp), path(d, name));
      if (!same(created, lstatSync(path(d, name))) || !same(created, lstatSync(path(d, temp))) || !regular(fstatSync(fd), 2)) throw xStoreError();
      fsyncSync(d); return true;
    } finally {
      if (created && fd !== undefined) {
        try { const current = lstatSync(path(d, temp)); if (same(created, current) && current.isFile() && current.uid === process.getuid?.() && [1, 2].includes(current.nlink)) { unlinkSync(path(d, temp)); fsyncSync(d); } } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      }
      if (fd !== undefined) closeSync(fd); closeSync(d);
    }
  }
  /** Only a saved reference in a verified source commit can authorize unlink.
   * Caller expires old references first and refuses deletion while any fresh
   * reference uses these shared bytes. Never use mtime as age evidence. */
  pruneMedia(name: string, source: { sequence: number; digest: string }, now: number, guard: () => void): boolean {
    guard(); this.checkOwned(); if (!/^[a-f0-9]{64}\.(?:jpg|png|webp)$/.test(name)) throw xStoreError();
    const record = this.sourceRecords.get(source.sequence), event = record?.event as any;
    const refs = ["response", "primary-author-response"].includes(event?.type) ? event.timeline?.images : event?.type === "image-update" ? event.images : event?.type === "image-original" ? [event.image] : undefined;
    if (!record || record.digest !== source.digest || !Array.isArray(refs) || !refs.some(r => r.status === "saved" && r.file === `x-feed/media/${name}` && r.imageId === name.slice(0, 64))) throw xStoreError();
    if (!Number.isSafeInteger(now) || now < 0) throw xStoreError();
    // All references to shared bytes need their own source-bound expiry proof.
    // A newer saved reference blocks deletion even when an older one expired.
    const all = [...this.sourceRecords.values()];
    for (const related of all) {
      guard(); const e = related.event as any;
      const images = ["response", "primary-author-response"].includes(e?.type) ? e.timeline?.images : e?.type === "image-update" ? e.images : e?.type === "image-original" ? [e.image] : undefined;
      for (const ref of Array.isArray(images) ? images : []) {
        if (ref.status !== "saved" || ref.file !== `x-feed/media/${name}`) continue;
        const savedAt = ref.savedAt ?? (["response", "primary-author-response"].includes(e.type) ? e.settled?.at : NaN);
        const originalSequence = ["response", "primary-author-response", "image-original"].includes(e.type) ? related.sequence : e.sourceSequence;
        if (!Number.isSafeInteger(savedAt) || now - savedAt <= X_MEDIA_LIMITS.retentionMs || !all.some(r => {
          const expiry = r.event as any;
          return expiry.type === "image-expired" && expiry.sourceSequence === originalSequence && expiry.sourceDigest === this.sourceRecords.get(originalSequence)?.digest && expiry.at <= now && expiry.at - savedAt > X_MEDIA_LIMITS.retentionMs && Array.isArray(expiry.keys) && expiry.keys.some((k: any) => k.mediaKey === ref.mediaKey && k.imageId === ref.imageId && k.savedSequence === related.sequence);
        })) throw xStoreError();
      }
    }
    let d: number;
    try { d = privateDir(this.directory, "media", false); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
    try {
      let fd: number;
      try { fd = openSync(path(d, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
      try {
        const identity = fstatSync(fd); if (!regular(identity) || !identity.size || identity.size > X_MEDIA_LIMITS.fileBytes) throw xStoreError();
        const hash = createHash("sha256"); let bytes = 0;
        while (true) { guard(); const b = Buffer.alloc(65536), n = readSync(fd, b, 0, b.length, null); if (!n) break; bytes += n; if (bytes > X_MEDIA_LIMITS.fileBytes) throw xStoreError(); hash.update(b.subarray(0, n)); }
        if (bytes !== identity.size || hash.digest("hex") !== name.slice(0, 64)) throw xStoreError();
        guard(); this.checkOwned();
        if (!regular(fstatSync(fd)) || !same(identity, lstatSync(path(d, name))) || !same(fstatSync(d), lstatSync(path(this.directory, "media")))) throw xStoreError();
        unlinkSync(path(d, name)); fsyncSync(d); return true;
      } finally { closeSync(fd); }
    } finally { closeSync(d); }
  }
  async close() {
    if (this.holder) { this.holder.stdin && typeof this.holder.stdin !== "number" && this.holder.stdin.end(); const child = this.holder, timer = setTimeout(() => child.kill(), 1000); try { await child.exited; } finally { clearTimeout(timer); } this.holder = undefined; }
    this.closeDescriptors();
  }
}

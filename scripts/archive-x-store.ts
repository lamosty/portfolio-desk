import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { XFeedStore } from "../src/data/x-feed-store";
import { xPostsFromRecords, xAuthorPosts } from "../src/data/x-feed";
import { mediaKeys } from "../src/data/x-feed-media";

/** Freeze an offline starting snapshot in a separate store. Copy the original
 * journal prefix verbatim: inventing import receipts would lose its paid/raw
 * provenance. Only this author's own saved image bytes need duplicating.
 * No live record, watermark, budget or private configuration is modified. */
export async function seedArchiveStore(sourceDir: string, targetDir: string, handle: string, signal = new AbortController().signal) {
  if (resolve(sourceDir) === resolve(targetDir)) throw Error("Archive requires a separate store.");
  const marker = join(targetDir, "archive-seed.json");
  if (existsSync(marker)) {
    const saved = JSON.parse(readFileSync(marker, "utf8"));
    if (saved.sourceDir !== resolve(sourceDir) || saved.handle !== handle.toLowerCase() || !saved.complete) throw Error("Archive seed differs.");
    if (saved.mediaVersion === 2) return;
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const source = new XFeedStore(sourceDir, true), target = new XFeedStore(targetDir);
  const guard = () => signal.throwIfAborted();
  try {
    if (!await source.lock(signal) || !await target.lock(signal)) throw Error("Archive seed store busy.");
    const records = source.load(guard, false), pendingFile = join(targetDir, "archive-seed-pending.json");
    let through = records.length;
    if (existsSync(pendingFile)) {
      const p = JSON.parse(readFileSync(pendingFile, "utf8"));
      if (p.sourceDir !== resolve(sourceDir) || p.handle !== handle.toLowerCase() || !Number.isSafeInteger(p.through) || p.through > through) throw Error("Archive seed unavailable.");
      through = p.through;
    } else writeFileSync(pendingFile, JSON.stringify({ sourceDir: resolve(sourceDir), handle: handle.toLowerCase(), through }), { mode: 0o600, flag: "wx" });
    for (let i = 1; i <= through; i++) {
      guard(); const name = `${String(i).padStart(10, "0")}.json`, from = join(sourceDir, "x-feed/records", name), to = join(targetDir, "x-feed/records", name);
      if (existsSync(to)) { if (!readFileSync(to).equals(readFileSync(from))) throw Error("Archive seed prefix differs."); }
      else copyFileSync(from, to, constants.COPYFILE_EXCL);
    }
    for (const row of xAuthorPosts(xPostsFromRecords(records.slice(0, through)), handle, records.slice(0, through))) {
      const ownKeys = mediaKeys(row.post);
      for (const image of row.images ?? []) if (ownKeys.includes(image.mediaKey) && image.status === "saved" && image.file) {
        const name = image.file.split("/").at(-1)!;
        const bytes = source.readMedia(name, guard);
        if (!target.putMedia(image.imageId!, name.split(".").at(-1)!, bytes, guard)) throw Error("Archive seed image unavailable.");
      }
    }
    const temp = `${marker}.tmp`;
    writeFileSync(temp, JSON.stringify({ sourceDir: resolve(sourceDir), handle: handle.toLowerCase(), through, complete: true, mediaVersion: 2 }), { mode: 0o600 });
    renameSync(temp, marker);
  } finally { await target.close(); await source.close(); }
}

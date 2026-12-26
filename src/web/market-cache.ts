import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Only metadata from explicitly selected data inputs, never credentials or a walk
 * through the private directory. ctime catches repairs that retain date/size/mtime. */
export function fileVersion(files: string[], directories: string[] = []) {
  const hash = createHash("sha256");
  const add = (file: string) => {
    try { const s = statSync(file); hash.update(JSON.stringify([file, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.uid])); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; hash.update(JSON.stringify([file, null])); }
  };
  for (const file of files) add(file);
  for (const dir of directories) {
    add(dir);
    try { for (const name of readdirSync(dir).filter(n => n.endsWith(".json")).sort()) add(join(dir, name)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  return hash.digest("hex");
}

/** One in-memory answer per data version, shared by concurrent requests. A
 * restart always recomputes with the running code; no derived files are read or
 * written. Failed loads and answers interrupted by collection remain retryable. */
export function createMarketCache() {
  const entries = new Map<string, { key: string; value: Promise<unknown> }>();
  return async function cached<T>(name: string, version: () => string, load: () => T | Promise<T>): Promise<T> {
    const key = version(), hit = entries.get(name);
    if (hit?.key === key) return hit.value as Promise<T>;
    const value = Promise.resolve().then(load);
    entries.set(name, { key, value });
    try {
      const data = await value;
      if (version() !== key && entries.get(name)?.value === value) entries.delete(name);
      return data;
    } catch (e) {
      if (entries.get(name)?.value === value) entries.delete(name);
      throw e;
    }
  };
}

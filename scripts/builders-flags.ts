import { readFile, readdir, mkdir, writeFile, rename, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { flags } from "../src/builders/flags";
import { defaultRoot, readCounts } from "../src/builders/store";
const root = resolve(process.argv[2] ?? defaultRoot());
const date = process.argv[3] ?? new Date().toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new Error("Expected YYYY-MM-DD");
await mkdir(root, { recursive: true, mode: 0o700 });
const lock = join(root, "collect.lock");
let handle;
try {
    handle = await open(lock, "wx", 0o600);
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST")
        throw e;
    console.log("Flags skipped: another writer holds collect.lock; retained locks need review.");
    process.exit(0);
}
try {
    const dir = join(root, "flags");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const previous = (await readdir(dir)).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n) && n < `${date}.json`).sort().at(-1);
    const since = previous ? JSON.parse(await readFile(join(dir, previous), "utf8")).generatedAt : undefined;
    const result = { ...flags(await readCounts(root), date, since), generatedAt: new Date().toISOString(), ...(since ? { since } : {}) };
    const target = join(dir, `${date}.json`), temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, target);
    console.log(JSON.stringify({ path: target, flags: result.flags, recentContext: result.recentContext, failures: result.failures.length }, null, 2));
}
finally {
    await handle.close();
    await unlink(lock);
}

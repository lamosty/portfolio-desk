import { readFile, mkdir, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { collect } from "../src/builders/collect";
import { defaultRoot } from "../src/builders/store";
import type { Config } from "../src/builders/types";
const args = process.argv.slice(2);
const force = args.includes("--force");
const root = resolve(args.find(arg => arg !== "--force") ?? defaultRoot());
await mkdir(root, { recursive: true, mode: 0o700 });
const lock = join(root, "collect.lock");
let handle;
try {
    handle = await open(lock, "wx", 0o600);
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST")
        throw e;
    console.log("Collector skipped: another writer holds collect.lock; retained locks need review.");
    process.exit(0);
}
try {
    const config = JSON.parse(await readFile(join(root, "config.json"), "utf8")) as Config;
    console.log(JSON.stringify(await collect(config, root, { force }), null, 2));
}
finally {
    await handle.close();
    await unlink(lock);
}

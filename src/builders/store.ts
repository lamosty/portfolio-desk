import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { politeFetch } from "../data/polite-http";
import type { Count } from "./types";
export const defaultRoot = () => join(homedir(), ".oml-desk", "builders");
export async function privateFile(path: string, body: string | Uint8Array) {
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(path, body, { flag: "wx", mode: 0o600 });
}
export async function readCounts(root: string): Promise<Count[]> {
    try {
        return effectiveCounts((await readFile(join(root, "counts.jsonl"), "utf8")).split("\n").filter(Boolean).map(s => JSON.parse(s)));
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT")
            return [];
        throw e;
    }
}
/** Keep the original log immutable and preserve observation order/times when repairing WARN keys. */
export function effectiveCounts(rows: Count[]): Count[] {
    const corrected = new Map<number, Count>();
    for (const [index, row] of rows.entries()) {
        if (row.replacesRow === undefined) continue;
        const target = row.replacesRow - 1, original = rows[target];
        if (!Number.isInteger(target) || target < 0 || target >= index || !original || original.replacesRow !== undefined ||
            !["warn-ca", "warn-tx"].includes(original.source) || original.metric !== "notice" || row.source !== original.source ||
            row.metric !== original.metric || row.collectedAt !== original.collectedAt || row.rawPath !== original.rawPath)
            throw new Error("Invalid WARN calendar correction");
        const {replacesRow: _, ...replacement} = row;
        corrected.set(target, replacement);
    }
    return rows.flatMap((row, index) => row.replacesRow === undefined ? [corrected.get(index) ?? row] : []);
}
export async function appendCounts(root: string, rows: Count[]): Promise<void> {
    if (!rows.length)
        return;
    await mkdir(root, { recursive: true, mode: 0o700 });
    await appendFile(join(root, "counts.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
    await chmod(join(root, "counts.jsonl"), 0o600);
}
export class Puller {
    private last = 0;
    constructor(readonly root: string, readonly day: string, readonly spacingMs = 1100, readonly timeoutMs = 120000) { }
    async get(source: string, url: string): Promise<{
        body: Uint8Array;
        rawPath: string;
        fileDate?: string;
    }> {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password)
            throw new Error("Only public HTTPS URLs are supported");
        await Bun.sleep(Math.max(0, this.spacingMs - (Date.now() - this.last)));
        this.last = Date.now();
        const rawPath = join(this.root, "raw", source, this.day, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.raw`);
        let response: Response;
        try {
            response = await politeFetch(url, { signal: AbortSignal.timeout(this.timeoutMs) }, { cacheMs: 23 * 3600_000 });
        }
        catch (e) {
            await privateFile(`${rawPath}.json`, JSON.stringify({ url, pulledAt: new Date().toISOString(), error: e instanceof Error ? e.name : "FetchError" }));
            throw Object.assign(new Error(`Request failed (${e instanceof Error ? e.name : "FetchError"})`), { rawPath: `${rawPath}.json` });
        }
        const body = new Uint8Array(await response.arrayBuffer());
        await privateFile(rawPath, body);
        await privateFile(`${rawPath}.json`, JSON.stringify({ url, pulledAt: new Date().toISOString(), status: response.status, contentType: response.headers.get("content-type"), lastModified: response.headers.get("last-modified") }));
        if (!response.ok)
            throw Object.assign(new Error(`HTTP ${response.status}`), { rawPath });
        const modified = response.headers.get("last-modified");
        return { body, rawPath, ...(modified && Number.isFinite(Date.parse(modified)) ? { fileDate: new Date(modified).toISOString().slice(0, 10) } : {}) };
    }
}
export function command(args: string[]): string {
    const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0)
        throw new Error(`${args[0]} failed (${result.exitCode})`);
    return result.stdout.toString();
}
export function links(html: string, base: string): string[] {
    return [...new Set([...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(m => new URL(m[1]!.replace(/&amp;/g, "&"), base).href))];
}
export const unzipMember = (path: string, member: string) => command(["unzip", "-p", path, member.replace(/[\\*?\[\]]/g, "\\$&")]);

import { measureNhtsaMaturity } from "./nhtsa-maturity";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendCounts, command, links, Puller, readCounts, privateFile, unzipMember } from "./store";
import * as parse from "./parsers";
import type { Config, Count, Observation } from "./types";
export const APP_RANKING_GAP = "Apple app ranking is off: the official feed generator's robots check redirected, and an equivalent US travel-app ranking was not verified.";
type Resource = {
    body: Uint8Array;
    rawPath: string;
    fileDate?: string;
};
export type CollectOptions = {
    now?: Date;
    force?: boolean;
    puller?: Pick<Puller, "get">;
};
export async function collect(config: Config, root: string, options: CollectOptions = {}) {
    const now = options.now ?? new Date(), collectedAt = now.toISOString(), day = collectedAt.slice(0, 10);
    const puller = options.puller ?? new Puller(root, day);
    const existing = await readCounts(root);
    const totals: Record<string, number> = {};
    const failures: {
        source: string;
        detail: string;
    }[] = [];
    let activeRawPath = "";
    const save = async (source: string, rows: Observation[], rawPath: string) => {
        // WARN retains complete successful snapshots, including duplicate rows published by a source.
        // Blog IDs are append-only first sightings; monthly and job counts retain every pull.
        const seen = new Set(existing.filter(r => r.source === source && r.id).map(r => r.id));
        const counts: Count[] = rows.filter(r => r.metric === "notice" || !r.id || !seen.has(r.id)).map(r => ({ ...r, source, rawPath, collectedAt }));
        await appendCounts(root, counts);
        existing.push(...counts);
        totals[source] = (totals[source] ?? 0) + counts.length;
    };
    const isolate = async (source: string, work: () => Promise<void>) => {
        try {
            activeRawPath = "";
            await work();
        }
        catch (e) {
            const detail = e instanceof Error ? e.message : "Collection failed";
            failures.push({ source, detail });
            await appendCounts(root, [{ date: day, source, entity: source, metric: "failure", value: 1, rawPath: (e as {
                        rawPath?: string;
                    })?.rawPath ?? activeRawPath, collectedAt, detail }]);
        }
    };
    const due = (source: string, days: number) => options.force || !existing.some(r => r.source === source && r.metric === "pull_complete" && Date.parse(collectedAt) - Date.parse(r.collectedAt) < days * 86400000);
    const complete = (source: string, rawPath: string) => save(source, [{ date: day, entity: source, metric: "pull_complete", value: 1 }], rawPath);
    // Archived files are immutable inputs. Reuse saved raw responses by URL, while current
    // files are pulled only on the source's published/terms-safe cadence.
    const archived = async (source: string, url: string, onlyToday = false): Promise<Resource> => {
        let dirs: string[] = [];
        try {
            dirs = await readdir(join(root, "raw", source));
        }
        catch { }
        for (const dir of dirs.sort().reverse().filter(d => !onlyToday || d === day))
            for (const file of await readdir(join(root, "raw", source, dir))) {
                if (!file.endsWith(".raw.json"))
                    continue;
                const meta = JSON.parse(await readFile(join(root, "raw", source, dir, file), "utf8"));
                if (meta.url === url && meta.status === 200) {
                    const rawPath = join(root, "raw", source, dir, file.slice(0, -5));
                    return { body: new Uint8Array(await readFile(rawPath)), rawPath, ...(meta.lastModified ? { fileDate: parse.date(meta.lastModified) } : {}) };
                }
            }
        return puller.get(source, url);
    };
    const decode = (r: Resource) => new TextDecoder().decode(r.body);
    for (const company of config.companies.filter(c => c.board))
        await isolate(`jobs:${company.name}`, async () => {
            const b = company.board!;
            const slug = encodeURIComponent(b.slug);
            const url = b.kind === "greenhouse" ? `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true` : b.kind === "lever" ? `https://api.lever.co/v0/postings/${slug}?mode=json` : `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
            const r = await puller.get("jobs", url);
            activeRawPath = r.rawPath;
            const rows = parse.jobs(b.kind, JSON.parse(decode(r)), company.name, day);
            // A disappearing department is a real zero, provided the whole board succeeded.
            const present = new Set(rows.map(r => r.department));
            for (const department of new Set(existing.filter(r => r.source === "jobs" && r.entity === company.name && r.department).map(r => r.department!)))
                if (!present.has(department))
                    rows.push({ date: day, entity: company.name, metric: "openings", department, value: 0 });
            await save("jobs", [...rows, { date: day, entity: company.name, metric: "pull_complete", value: 1 }], r.rawPath);
        });
    if (due("warn-ca", config.warn.cadenceDays))
        await isolate("warn-ca", async () => {
            const page = await archived("warn-ca", config.warn.californiaPage, true);
            const urls = links(decode(page), config.warn.californiaPage).filter(u => /\/warn\/.*\.(xlsx|pdf)$/i.test(u));
            if (!urls.length)
                throw new Error("No published WARN files");
            let failed = false;
            for (const url of urls) {
                const n = failures.length;
                await isolate("warn-ca", async () => {
                    const r = /\.pdf$/i.test(url) ? await archived("warn-ca", url) : await archived("warn-ca", url, true);
                    activeRawPath = r.rawPath;
                    let rows: Observation[];
                    if (/\.pdf$/i.test(url))
                        rows = parse.californiaPdf(command(["pdftotext", "-layout", r.rawPath, "-"]), config.companies, config.autonomousEmployers);
                    else {
                        const shared = command(["unzip", "-p", r.rawPath, "xl/sharedStrings.xml"]);
                        const sheets = command(["unzip", "-Z1", r.rawPath]).split("\n").filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
                        rows = [];
                        for (const name of sheets) {
                            const table = parse.sheet(shared, command(["unzip", "-p", r.rawPath, name]));
                            if (table.some(row => row.some(v => /Notice\s+Date/.test(v))))
                                rows.push(...parse.california(table, config.companies, config.autonomousEmployers));
                        }
                        if (!rows.length)
                            throw new Error("No detailed notice worksheet");
                    }
                    await save("warn-ca", rows, r.rawPath);
                });
                if (failures.length > n)
                    failed = true;
            }
            if (!failed)
                await complete("warn-ca", page.rawPath);
        });
    if (due("warn-tx", config.warn.cadenceDays))
        await isolate("warn-tx", async () => {
            // Socrata's default is only 1,000 rows. Page explicitly, recording every response.
            const pageSize = 5000;
            let last = "";
            for (let offset = 0;; offset += pageSize) {
                const url = new URL(config.warn.texasUrl);
                url.searchParams.set("$limit", String(pageSize));
                url.searchParams.set("$offset", String(offset));
                url.searchParams.set("$order", ":id");
                const r = await archived("warn-tx", url.href, true);
                activeRawPath = r.rawPath;
                const payload = JSON.parse(decode(r));
                await save("warn-tx", parse.texas(payload, config.companies, config.autonomousEmployers), r.rawPath);
                last = r.rawPath;
                if (payload.length < pageSize)
                    break;
            }
            await complete("warn-tx", last);
        });
    if (due("cpuc", config.cpuc.cadenceDays))
        await isolate("cpuc", async () => {
            const page = await archived("cpuc", config.cpuc.page, true);
            const urls = links(decode(page), config.cpuc.page).filter(u => new RegExp(config.cpuc.archivePattern ?? "deployment.*\\.zip$", "i").test(u));
            if (!urls.length)
                throw new Error("No published deployment files");
            let failed = false;
            for (const url of urls) {
                const n = failures.length;
                await isolate("cpuc", async () => {
                    const r = await archived("cpuc", url, url === urls[0]);
                    activeRawPath = r.rawPath;
                    let found = 0;
                    const visit = async (path: string, depth = 0): Promise<void> => {
                        if (depth > 2)
                            throw new Error("Archive nesting exceeds limit");
                        const names = command(["unzip", "-Z1", path]).split("\n").filter(f => f && !/__MACOSX/.test(f));
                        for (const member of names.filter(f => /\.zip$/i.test(f))) {
                            const extracted = `${r.rawPath}.${randomUUID()}.zip`;
                            const result = Bun.spawnSync(["unzip", "-p", path, member.replace(/[\\*?\[\]]/g, "\\$&")]);
                            if (result.exitCode !== 0)
                                throw new Error("Nested archive extraction failed");
                            await privateFile(extracted, result.stdout);
                            await visit(extracted, depth + 1);
                        }
                        // Select month-level summaries, never the large trip or census-tract tables.
                        for (const file of names.filter(f => /\.csv$/i.test(f) && /month|monthy/i.test(f) && !/tract/i.test(f))) {
                            const text = unzipMember(path, file);
                            if (!/TotalTrips/.test(text))
                                continue;
                            const table = parse.records(parse.csv(text)).filter(row => row.TCPID === config.cpuc.carrierId || (!row.TCPID && file.includes(config.cpuc.carrierId)));
                            if (!table.length)
                                continue;
                            const header = Object.keys(table[0]!);
                            const encoded = [header.join(","), ...table.map(row => header.map(k => `"${(row[k] ?? "").replaceAll('"', '""')}"`).join(","))].join("\n");
                            const mode = /driverless/i.test(file) ? "driverless" : /drivered/i.test(file) ? "drivered" : "unsplit";
                            await save("cpuc", parse.cpuc(encoded, config.cpuc.entity).map(row => ({ ...row, mode })), r.rawPath);
                            found += table.length;
                        }
                    };
                    await visit(r.rawPath);
                    if (!found)
                        throw new Error("No matching carrier monthly summary in archive");
                });
                if (failures.length > n)
                    failed = true;
            }
            if (!failed)
                await complete("cpuc", page.rawPath);
        });
    if (due("nhtsa", config.nhtsa.cadenceDays))
        await isolate("nhtsa", async () => {
            const all: Record<string, string>[] = [];
            const paths: string[] = [];
            let fileDate = day;
            for (const url of config.nhtsa.urls) {
                const r = /Archive/i.test(url) ? await archived("nhtsa", url) : await archived("nhtsa", url, true);
                activeRawPath = r.rawPath;
                if (paths.length === 0)
                    fileDate = r.fileDate ?? day;
                all.push(...parse.records(parse.csv(decode(r))));
                paths.push(r.rawPath);
            }
            const headers = [...new Set(all.flatMap(Object.keys))];
            const text = [headers.join(","), ...all.map(row => headers.map(k => `"${(row[k] ?? "").replaceAll('"', '""')}"`).join(","))].join("\n");
            const maturity = measureNhtsaMaturity(all, config.companies, fileDate);
            await save("nhtsa", parse.crashes(text, config.companies).map(r => ({ ...r, nhtsaMaturity: maturity.get(r.entity), fileDate, inputRawPaths: paths, detail: "Deduplicated report IDs by incident month; latest report version." })), paths[0]!);
            await complete("nhtsa", paths[0]!);
        });
    await isolate("blog", async () => { const r = await puller.get("blog", config.blog.url); activeRawPath = r.rawPath; await save("blog", parse.blog(decode(r), config.blog.entity), r.rawPath); await complete("blog", r.rawPath); });
    // The old category feed is dropped; never replace it with an overall-app chart.
    return { date: day, rows: totals, failures, gaps: [{ source: "apps", detail: APP_RANKING_GAP }] };
}

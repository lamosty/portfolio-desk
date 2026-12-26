import { SaxesParser } from "saxes";
import type { Company, Count, Observation } from "./types";
export function csv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        if (c === '"') {
            if (quoted && text[i + 1] === '"') {
                cell += '"';
                i++;
            }
            else
                quoted = !quoted;
        }
        else if (c === "," && !quoted) {
            row.push(cell);
            cell = "";
        }
        else if ((c === "\n" || c === "\r") && !quoted) {
            if (c === "\r" && text[i + 1] === "\n")
                i++;
            row.push(cell);
            if (row.some(Boolean))
                rows.push(row);
            row = [];
            cell = "";
        }
        else
            cell += c;
    }
    if (quoted)
        throw new Error("Unclosed CSV quote");
    row.push(cell);
    if (row.some(Boolean))
        rows.push(row);
    return rows;
}
export function records(rows: string[][]): Record<string, string>[] {
    const header = rows[0];
    if (!header)
        throw new Error("Empty table");
    return rows.slice(1).map(row => Object.fromEntries(header.map((key, i) => [key.trim().replace(/^\uFEFF/, ""), row[i]?.trim() ?? ""])));
}
export function number(value: string): number { const n = Number(value.replace(/[,\s]/g, "")); if (!value.trim() || !Number.isFinite(n))
    throw new Error("Invalid number"); return n; }
/** Dates without a clock are calendar labels; never run them through local midnight. */
export function date(value: string): string {
    const text = value.trim();
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
    const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (iso || us) {
        const year = iso?.[1] ?? us![3]!, month = iso?.[2] ?? us![1]!.padStart(2, "0"), day = iso?.[3] ?? us![2]!.padStart(2, "0");
        const calendar = `${year}-${month}-${day}`;
        const instant = new Date(`${calendar}T00:00:00Z`);
        if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== calendar) throw new Error("Invalid calendar date");
        return calendar;
    }
    if (/^[A-Z]{3}-\d{4}$/i.test(text)) return `${incidentMonth(text)}-01`;
    // RSS publication clocks and HTTP modification headers declare their zone explicitly.
    if (!/(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i.test(text)) throw new Error("Date needs a supported calendar format or an explicit timezone");
    const t = Date.parse(text);
    if (!Number.isFinite(t)) throw new Error("Invalid date");
    return new Date(t).toISOString().slice(0, 10);
}
/** Re-key an existing notice without changing its baseline time, payload or location identity. */
export function rekeyWarnCalendar(row: Count, when: string, effectiveDate: string): Count {
    const parts = row.id?.split("|");
    if (row.metric !== "notice" || !["warn-ca", "warn-tx"].includes(row.source) || parts?.length !== 4 || parts[0] !== row.date || parts[2] !== row.effectiveDate)
        throw new Error("Cannot re-key an inconsistent WARN notice");
    const fixedDate = date(when), fixedEffective = date(effectiveDate);
    parts[0] = fixedDate; parts[2] = fixedEffective;
    return {...row, date: fixedDate, effectiveDate: fixedEffective, id: parts.join("|"), calendarDates: true};
}
export const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function matchEmployer(name: string, companies: Company[], autonomous: string[]): string | undefined {
    const n = ` ${normalize(name)} `;
    for (const c of companies)
        if ([c.name, ...c.aliases].some(a => n.includes(` ${normalize(a)} `)))
            return c.name;
    if (autonomous.some(a => n.includes(` ${normalize(a)} `)) || /\bautonomous\b|\brobotaxi\b|\bself driving\b/.test(n))
        return name;
}
export function jobs(kind: string, payload: any, entity: string, day: string): Observation[] {
    const items = kind === "lever" ? payload : payload.jobs;
    if (!Array.isArray(items))
        throw new Error("Missing job list");
    const counts = new Map<string, number>();
    const seen = new Set<string>();
    for (const item of items) {
        if (kind === "ashby" && item.isListed === false)
            continue;
        const id = String(item.id ?? item.jobUrl ?? "");
        if (!id)
            throw new Error("Job missing ID");
        if (seen.has(id))
            continue;
        seen.add(id);
        const departments: string[] = kind === "greenhouse" ? (item.departments ?? []).map((d: any) => d.name) : [kind === "lever" ? item.categories?.department ?? item.categories?.team : item.department ?? item.team];
        for (const d of new Set(departments.filter(Boolean).length ? departments.filter(Boolean) : ["Unspecified"]))
            counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    return [{ date: day, entity, metric: "openings_total", value: seen.size }, ...[...counts].map(([department, value]) => ({ date: day, entity, metric: "openings", department, value }))];
}
export function texas(payload: any, companies: Company[], autonomous: string[]): Observation[] {
    if (!Array.isArray(payload))
        throw new Error("Missing notice list");
    return payload.map((row: any) => {
        const employer = row.job_site_name ?? row.company_name ?? row.company ?? row.employer_name ?? "Unspecified employer";
        const notice = row.notice_date ?? row.warn_notice_date ?? row.date_received;
        if (!employer || !notice)
            throw new Error("Unknown Texas notice columns");
        const when = date(notice), effectiveDate = row.layoff_date ?? row.effective_date;
        const entity = matchEmployer(employer, companies, autonomous);
        return { date: when, entity: entity ?? employer, employer, watched: !!entity, metric: "notice", calendarDates: true, value: number(String(row.total_layoff_number ?? row.number_affected ?? row.employees_affected ?? row.employees ?? 0)), id: [when, employer, effectiveDate, row.job_site_address ?? row.address ?? ""].join("|"), ...(effectiveDate ? { effectiveDate: date(effectiveDate) } : {}) };
    });
}
export function cpuc(text: string, entity: string): Observation[] {
    const rows = records(csv(text));
    return rows.map(row => {
        if (!row.Year || !row.Month || !row.TotalTrips)
            throw new Error("Unknown monthly trip columns");
        return { date: `${row.Year}-${row.Month.padStart(2, "0")}-01`, entity, metric: "trips", value: number(row.TotalTrips) };
    });
}
/** Month-only SGO dates are calendar labels, not local-midnight timestamps. */
export function incidentMonth(value: string): string {
    const named = value.trim().match(/^([A-Z]{3})-(\d{4})$/i);
    if (named) {
        const index = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(named[1]!.toUpperCase());
        if (index < 0) throw new Error("Invalid incident month");
        return `${named[2]}-${String(index + 1).padStart(2, "0")}`;
    }
    const numeric = value.trim().match(/^(\d{1,2})\/(\d{4})$/);
    if (numeric && Number(numeric[1]) >= 1 && Number(numeric[1]) <= 12) return `${numeric[2]}-${numeric[1]!.padStart(2, "0")}`;
    if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(value)) return value.slice(0, 7);
    const full = value.trim().match(/^(\d{1,2})\/\d{1,2}\/(\d{4})$/);
    if (full && Number(full[1]) >= 1 && Number(full[1]) <= 12) return `${full[2]}-${full[1]!.padStart(2, "0")}`;
    throw new Error("Unknown incident month format");
}
export function crashes(text: string, companies: Company[]): Observation[] {
    const rows = records(csv(text));
    const latest = new Map<string, Record<string, string>>();
    for (const row of rows) {
        if (!row["Report ID"] || !row["Reporting Entity"] || !("Incident Date" in row))
            throw new Error("Unknown crash columns");
        const prev = latest.get(row["Report ID"]);
        if (!prev || Number(row["Report Version"] ?? 0) > Number(prev["Report Version"] ?? 0))
            latest.set(row["Report ID"], row);
    }
    const counts = new Map<string, number>();
    let first = "9999-99", last = "0000-00";
    for (const row of latest.values()) {
        if (!row["Incident Date"] || /unknown|redacted/i.test(row["Incident Date"]))
            continue;
        const raw = row["Incident Date"]!;
        // SGO uses MON-YYYY or M/YYYY as well as full dates; month precision is intentional.
        const month = incidentMonth(raw);
        first = month < first ? month : first;
        last = month > last ? month : last;
        const entity = matchEmployer(row["Operating Entity"] || row["Reporting Entity"]!, companies, []);
        if (entity) {
            const key = `${entity}|${month}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    if (first > last)
        throw new Error("No dated crash reports");
    const out: Observation[] = [];
    for (let month = first; month <= last;) {
        for (const c of companies)
            out.push({ date: `${month}-01`, entity: c.name, metric: "reports", value: counts.get(`${c.name}|${month}`) ?? 0 });
        const next = new Date(`${month}-01T00:00:00Z`);
        next.setUTCMonth(next.getUTCMonth() + 1);
        month = next.toISOString().slice(0, 7);
    }
    return out;
}
type Xml = {
    name: string;
    attrs: Record<string, string>;
    text: string;
    children: Xml[];
};
export function xml(text: string): Xml {
    const root: Xml = { name: "root", attrs: {}, text: "", children: [] };
    const stack = [root];
    const p = new SaxesParser();
    p.on("doctype", () => { throw new Error("XML DTD is unsupported"); });
    p.on("opentag", tag => { const n: Xml = { name: tag.name, attrs: tag.attributes as Record<string, string>, text: "", children: [] }; stack.at(-1)!.children.push(n); stack.push(n); });
    const add = (s: string) => { stack.at(-1)!.text += s; };
    p.on("text", add);
    p.on("cdata", add);
    p.on("closetag", () => { const n = stack.pop()!; stack.at(-1)!.text += n.text; });
    p.write(text).close();
    return root;
}
export function descendants(node: Xml, name: string): Xml[] { return node.children.flatMap(n => [...(n.name === name ? [n] : []), ...descendants(n, name)]); }
export function blog(text: string, entity: string): Observation[] {
    const root = xml(text);
    const items = descendants(root, "item");
    if (!items.length)
        throw new Error("RSS has no posts");
    return items.map(n => { const get = (key: string) => n.children.find(c => c.name === key)?.text.trim() ?? ""; const title = get("title"), url = get("link"), id = get("guid") || url; if (!title || !id)
        throw new Error("Incomplete RSS post"); return { date: date(get("pubDate")), entity, metric: "post", value: 1, id, title, url }; });
}
export function apps(payload: any, companies: Company[], day: string): Observation[] {
    const entries = payload.feed?.entry;
    if (!Array.isArray(entries))
        throw new Error("Missing chart entries");
    return companies.filter(c => c.appId).map(c => {
        const index = entries.findIndex((e: any) => String(e.id?.attributes?.["im:id"]) === c.appId);
        // Zero is explicitly unranked, never rank 201; flags do not invent a numeric move.
        return { date: day, entity: c.name, metric: "rank", value: index < 0 ? 0 : index + 1, ...(index < 0 ? { detail: `Outside published chart of ${entries.length} apps` } : {}) };
    });
}
export function sheet(sharedXml: string, sheetXml: string): string[][] {
    const strings = descendants(xml(sharedXml), "si").map(n => n.text);
    return descendants(xml(sheetXml), "row").map(row => { const out: string[] = []; for (const c of row.children.filter(c => c.name === "c")) {
        let col = 0;
        for (const ch of (c.attrs.r ?? "A").replace(/[0-9]/g, ""))
            col = col * 26 + ch.charCodeAt(0) - 64;
        const value = c.children.find(n => n.name === "v")?.text ?? c.children.find(n => n.name === "is")?.text ?? "";
        out[col - 1] = c.attrs.t === "s" ? strings[Number(value)] ?? "" : value;
    } return out; });
}
export function california(rows: string[][], companies: Company[], autonomous: string[]): Observation[] {
    const clean = (s: string) => s.replace(/\s+/g, " ").trim();
    const headerIndex = rows.findIndex(r => r.some(c => clean(c ?? "") === "Company") && r.some(c => /Notice Date/i.test(clean(c ?? ""))));
    if (headerIndex < 0)
        throw new Error("Unknown California notice columns");
    const headers = rows[headerIndex]!.map(s => clean(s ?? ""));
    const find = (pattern: RegExp) => headers.findIndex(s => pattern.test(s));
    const company = find(/^Company$/), notice = find(/Notice Date/), affected = find(/Employees|Affected/), address = find(/^Address$/), effective = find(/Effective Date/);
    const excelDate = (s: string) => /^\d{5}(\.\d+)?$/.test(s) ? new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000).toISOString().slice(0, 10) : date(s);
    return rows.slice(headerIndex + 1).filter(r => r[company]?.trim() && r[notice]?.trim()).map(r => {
        const employer = clean(r[company]!), when = excelDate(r[notice]!), entity = matchEmployer(employer, companies, autonomous), effectiveDate = r[effective] ? excelDate(r[effective]!) : undefined;
        return { date: when, entity: entity ?? employer, employer, watched: !!entity, metric: "notice", calendarDates: true, value: number(r[affected] ?? "0"), id: [when, employer, effectiveDate, r[address] ?? ""].join("|"), ...(effectiveDate ? { effectiveDate } : {}) };
    });
}
/** Layout is inferred per PDF page: archive years use different column widths. */
export function californiaPdf(text: string, companies: Company[], autonomous: string[]): Observation[] {
    const out: Observation[] = [];
    const header = text.match(/Notice[ \t]*(?:Date)?[^\n]*[\s\S]{0,500}?Company[^\n]*/)?.[0];
    if (!header)
        throw new Error("Unknown PDF notice layout");
    const effectiveSecond = header.indexOf("Effective") < header.indexOf("Received");
    for (const page of text.split("\f")) {
        const candidates = page.split(/\r?\n/).flatMap(line => {
            const leading = line.match(/^\s*(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+(.*)$/);
            if (!leading)
                return [];
            const rest = leading[4]!;
            const count = rest.match(/\s+([\d,]+)(?:\s+(?:Layoff|Closure|Relocation|Unknown|Other).*|\s*)$/i);
            if (!count) {
                const kind = rest.search(/\s+(?:Layoff|Closure|Relocation)/i);
                if (kind < 0)
                    throw new Error("Cannot locate PDF notice headcount");
                const unknown = rest.slice(0, kind) + "  0 " + rest.slice(kind).trim();
                const substitute = unknown.match(/\s+([\d,]+)(?:\s+(?:Layoff|Closure|Relocation).*|\s*)$/i)!;
                const before = unknown.slice(0, substitute.index);
                const split = [...before.matchAll(/\s{2,}(?=\S)/g)][0];
                return [{ leading, rest, before, count: substitute, cityStart: split ? split.index! + split[0].length : -1, missingHeadcount: true }];
            }
            const before = rest.slice(0, count.index);
            const separators = [...before.matchAll(/\s{2,}(?=\S)/g)];
            const split = separators[0];
            const cityStart = split ? split.index! + split[0].length : -1;
            return [{ leading, rest, before, count, cityStart }];
        });
        if (!candidates.length)
            continue;
        const positions = new Map<number, number>();
        for (const c of candidates)
            if (c.cityStart >= 0)
                positions.set(c.cityStart, (positions.get(c.cityStart) ?? 0) + 1);
        const boundary = [...positions].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (boundary === undefined)
            throw new Error("Cannot locate PDF employer boundary");
        for (const c of candidates) {
            const employer = c.before.slice(0, boundary).trim(), location = c.before.slice(boundary).trim();
            if (!employer)
                throw new Error("Cannot locate PDF employer");
            const when = date(c.leading[1]!), effectiveDate = date(c.leading[effectiveSecond ? 2 : 3]!);
            const entity = matchEmployer(employer, companies, autonomous);
            const value = number(c.count[1]!);
            const address = c.rest.match(/(?:Layoff|Closure|Relocation)\s+.*?\s{2,}(.+)$/i)?.[1] ?? location;
            out.push({ date: when, entity: entity ?? employer, employer, watched: !!entity, metric: "notice", calendarDates: true, value, effectiveDate, id: [when, employer, effectiveDate, address].join("|"), ...("missingHeadcount" in c ? { detail: "Employee count not published; zero is a missing-count placeholder, not a reported headcount." } : {}) });
        }
    }
    if (!out.length)
        throw new Error("No notices found in PDF");
    return out;
}

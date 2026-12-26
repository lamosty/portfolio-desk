import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "../src/builders/parsers";
import { measureNhtsaMaturity } from "../src/builders/nhtsa-maturity";
import { flags } from "../src/builders/flags";
import { collect } from "../src/builders/collect";
import { privateFile, readCounts, appendCounts } from "../src/builders/store";
import type { Config, Count } from "../src/builders/types";
const companies = [{ name: "Ficab", aliases: ["Ficab LLC"], appId: "123" }];
const observation = (date: string, value: number, metric = "openings", extra: Partial<Count> = {}): Count => ({ date, value, metric, source: "jobs", entity: "Ficab", department: "Engineering", rawPath: `raw/${date}`, collectedAt: `${date}T10:00:00Z`, ...(metric === "reports" ? {nhtsaMaturity: {referenceStart:"2021-07",referenceThrough:"2025-06",referenceMonths:48,cohorts:48,meanMonthlyReports:25,medianLag90Months:16,lag90Months:16,canFlag:true,lagDistribution:{"16":48}}} : {}), ...extra });
test("CSV handles quoted commas, embedded lines and doubled quotes", () => { expect(p.csv('a,b\r\n"a,b","say ""hi""\nnext"')).toEqual([["a", "b"], ["a,b", 'say "hi"\nnext']]); expect(() => p.csv('a,"bad')).toThrow(); });
test("public boards count departments and distinct listed IDs", () => {
    expect(p.jobs("greenhouse", { jobs: [{ id: 1, departments: [{ name: "Engineering" }] }, { id: 1 }, { id: 2, departments: [] }] }, "Ficab", "2026-10-22").map(r => r.value)).toEqual([2, 1, 1]);
    expect(p.jobs("lever", [{ id: 1, categories: { team: "Operations" } }], "Ficab", "2026-10-22")[1]?.department).toBe("Operations");
    expect(p.jobs("ashby", { jobs: [{ id: 1, department: "Engineering" }, { id: 2, isListed: false }] }, "Ficab", "2026-10-22")[0]?.value).toBe(1);
    expect(() => p.jobs("greenhouse", {}, "Ficab", "2026-10-22")).toThrow();
});
test("Texas keeps every notice, matches names by words and records effective dates", () => {
    const rows = p.texas([{ job_site_name: "Ficab LLC - test address", notice_date: "2026-10-01T00:00:00", total_layoff_number: "12", layoff_date: "2026-11-01" }, { job_site_name: "Example Autonomous Vehicles", notice_date: "2026-10-02", total_layoff_number: "5" }, { job_site_name: "Example Factory", notice_date: "2026-10-02", total_layoff_number: "3" }], companies, []);
    expect(rows.length).toBe(3);
    expect(rows.map(r => r.watched)).toEqual([true, true, false]);
    expect(rows[0]?.effectiveDate).toBe("2026-11-01");
    expect(p.matchEmployer("Ficabby", companies, [])).toBeUndefined();
});
test("California XLSX XML cells and header/date parser", () => {
    const shared = '<sst><si><t>Company</t></si><si><t>Notice Date</t></si><si><t>No. Of Employees</t></si><si><t>Ficab</t></si></sst>';
    const sheet = '<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row><c r="A2" t="s"><v>3</v></c><c r="B2"><v>45952</v></c><c r="C2"><v>7</v></c></row></worksheet>';
    const rows = p.california(p.sheet(shared, sheet), companies, []);
    expect(rows[0]?.date).toBe("2025-10-22");
    expect(rows[0]?.value).toBe(7);
    expect(rows[0]?.watched).toBe(true);
});
test("California PDF layouts keep received/effective order and fixed employer boundaries", () => {
    const text = 'Notice Date   Effective Date   Received Date   Company                       City           No. Of Employees   Layoff/Closure\n10/01/2026   11/01/2026   10/02/2026   Ficab                         Example City   12  Layoff Permanent\n10/02/2026   11/02/2026   10/03/2026   Example Mobility              Example City   5   Closure Permanent';
    const rows = p.californiaPdf(text, companies, []);
    expect(rows.length).toBe(2);
    expect(rows[0]?.employer).toBe("Ficab");
    expect(rows[0]?.effectiveDate).toBe("2026-11-01");
});
test("monthly trip summary parses quoted thousands", () => { expect(p.cpuc('TCPID,Year,Month,TotalTrips\nEXAMPLE,2026,6,"1,234"', "Ficab")[0]).toMatchObject({ date: "2026-06-01", value: 1234 }); });
test("crashes deduplicate report versions by incident month and fill zero months", () => {
    const rows = p.crashes('Report ID,Report Version,Reporting Entity,Operating Entity,Incident Date\na,1,Ficab,,6/2026\na,2,Ficab,,7/2026\nb,1,Ficab,,5/2026\nc,1,Example Factory,,6/2026', companies);
    expect(rows.map(r => r.value)).toEqual([1, 0, 1]);
    expect(rows[2]?.date).toBe("2026-07-01");
});
test("RSS titles dates and Apple chart ranks", () => {
    expect(p.blog('<rss><channel><item><title>New &amp; improved</title><link>https://example.com/post</link><pubDate>Tue, 20 Oct 2026 10:00:00 GMT</pubDate></item></channel></rss>', "Ficab")[0]).toMatchObject({ title: "New & improved", date: "2026-10-20" });
    expect(p.apps({ feed: { entry: [{ id: { attributes: { "im:id": "456" } } }, { id: { attributes: { "im:id": "123" } } }] } }, companies, "2026-10-22")[0]?.value).toBe(2);
    expect(p.apps({ feed: { entry: [] } }, companies, "2026-10-22")[0]?.value).toBe(0);
});
test("opening thresholds require both limits, with first snapshot for short baseline", () => {
    expect(flags([observation("2026-10-01", 20), observation("2026-10-08", 24)], "2026-10-08").flags).toHaveLength(0);
    const result = flags([observation("2026-10-01", 20), observation("2026-10-08", 25)], "2026-10-08").flags[0];
    expect(result).toMatchObject({ before: 20, after: 25, shortBaseline: true });
    expect(result?.rawPaths).toHaveLength(2);
    expect(flags([observation("2026-10-01", 0), observation("2026-10-08", 5)], "2026-10-08").flags).toHaveLength(1);
});
test("weekly medians use spaced snapshots, not four daily pulls", () => {
    const rows = [observation("2026-09-03", 10), observation("2026-09-10", 20), observation("2026-09-17", 30), observation("2026-09-24", 40), observation("2026-10-01", 50), observation("2026-09-30", 999)];
    const f = flags(rows, "2026-10-01").flags[0];
    expect(f?.before).toBe(25);
    expect(f?.shortBaseline).toBe(false);
    expect(f?.beforeDates).toHaveLength(4);
});
test("rank threshold is ten places; unranked is missing not fabricated", () => {
    const rank = (day: string, n: number) => observation(day, n, "rank", { source: "apps", department: undefined });
    expect(flags([rank("2026-10-01", 3), rank("2026-10-08", 13)], "2026-10-08").flags[0]?.before).toBe(3);
    expect(flags([rank("2026-10-01", 3), rank("2026-10-08", 0)], "2026-10-08").flags).toHaveLength(0);
});
test("CPUC threshold, crash three-month mean and reporting-lag cutoff", () => {
    const trip = (date: string, n: number) => observation(date, n, "trips", { source: "cpuc", department: undefined, collectedAt: "2026-10-15T00:00:00Z" });
    expect(flags([trip("2026-05-01", 100), trip("2026-06-01", 115)], "2026-10-22").flags[0]?.after).toBe(115);
    const reports = [3, 4, 5, 6, 7].map((m, i) => observation(`2025-0${m}-01`, i < 3 ? 10 : i === 3 ? 13 : 999, "reports", { source: "nhtsa", department: undefined, collectedAt: "2026-10-15T00:00:00Z" }));
    const f = flags(reports, "2026-10-22").flags[0];
    expect(f?.before).toBe(10);
    expect(f?.after).toBe(13);
    expect(f?.detail).toContain("2025-06");
    expect(flags(reports.map(r => ({ ...r, value: r.date === "2025-06-01" ? 12 : r.value })), "2026-10-22").flags).toHaveLength(0);
});
test("initial event history is context only, late arrivals become flags", () => {
    const first = observation("2026-10-01", 1, "post", { source: "blog", department: undefined, collectedAt: "2026-10-22T00:00:00Z", id: "old", title: "Old" });
    expect(flags([first], "2026-10-22")).toMatchObject({ flags: [], recentContext: [{ reason: "before baseline" }] });
    const next = { ...first, id: "new", collectedAt: "2026-10-23T00:00:00Z" };
    expect(flags([first, next], "2026-10-23", "2026-10-22T12:00:00Z").flags).toHaveLength(1);
});
test("failure isolation, append-only counts and exclusive private raw files", async () => {
    const root = await mkdtemp(join(tmpdir(), "builders-"));
    try {
        const config: Config = { companies: [{ name: "Example Mobility", aliases: [], board: { kind: "greenhouse", slug: "example" } }], autonomousEmployers: [], warn: { californiaPage: "https://example.com/warn", texasUrl: "https://example.com/texas", cadenceDays: 7 }, cpuc: { page: "https://example.com/cpuc", entity: "Example Mobility", carrierId: "EXAMPLE", cadenceDays: 7 }, nhtsa: { urls: ["https://example.com/crashes"], cadenceDays: 30 }, blog: { url: "https://example.com/rss", entity: "Example Mobility" }, apps: { url: "https://example.com/apps" } };
        const visited: string[] = [];
        const puller = { async get(source: string, url: string) { visited.push(source); if (source !== "apps")
                throw new Error("Synthetic source failure"); return { body: new TextEncoder().encode('{"feed":{"entry":[]}}'), rawPath: "synthetic.raw" }; } };
        const result = await collect(config, root, { puller, now: new Date("2026-10-22T00:00:00Z") });
        expect(result.failures.length).toBe(6);
        expect(visited).not.toContain("apps");
        expect(result.gaps).toEqual([{ source: "apps", detail: "Apple app ranking is off: the official feed generator's robots check redirected, and an equivalent US travel-app ranking was not verified." }]);
        expect((await readCounts(root)).filter(r => r.metric === "failure")).toHaveLength(6);
        const path = join(root, "raw", "test.raw");
        await privateFile(path, "original");
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        await expect(privateFile(path, "overwrite")).rejects.toThrow();
        expect(await readFile(path, "utf8")).toBe("original");
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test("WARN baselines require a complete snapshot and flags preserve only new event IDs", () => {
    const event = (id: string, at: string) => observation("2026-10-20", 12, "notice", { source: "warn-ca", department: undefined, id, watched: true, collectedAt: at });
    const complete = (at: string) => observation("2026-10-22", 1, "pull_complete", { source: "warn-ca", department: undefined, collectedAt: at });
    const a = "2026-10-22T00:00:00Z", b = "2026-10-23T00:00:00Z";
    expect(flags([event("old", a)], "2026-10-22").flags).toHaveLength(0);
    expect(flags([event("old", a), complete(a)], "2026-10-22").recentContext).toHaveLength(1);
    const result = flags([event("old", a), complete(a), event("old", b), event("new", b), complete(b)], "2026-10-23", a);
    expect(result.flags).toHaveLength(1);
    expect(result.flags[0]?.after).toBe(12);
});
test("CPUC never crosses mode boundaries or uses the drivered series", () => {
    const row = (date: string, value: number, mode: "unsplit" | "driverless" | "drivered") => observation(date, value, "trips", { source: "cpuc", department: undefined, mode, collectedAt: "2026-10-22T00:00:00Z" });
    expect(flags([row("2026-04-01", 100, "unsplit"), row("2026-05-01", 300, "driverless")], "2026-10-22").flags).toHaveLength(0);
    const f = flags([row("2026-04-01", 100, "drivered"), row("2026-05-01", 300, "drivered"), row("2026-04-01", 100, "driverless"), row("2026-05-01", 115, "driverless")], "2026-10-22").flags;
    expect(f).toHaveLength(1);
    expect(f[0]?.after).toBe(115);
});
test("NHTSA cutoff uses file publication date, with every input raw path", () => {
    const rows = [2, 3, 4, 5, 6].map(m => observation(`2025-0${m}-01`, m === 5 ? 16 : 10, "reports", { source: "nhtsa", department: undefined, collectedAt: "2026-10-22T00:00:00Z", fileDate: "2026-09-15", inputRawPaths: ["current.raw", "archive.raw"] }));
    const f = flags(rows, "2026-10-22").flags[0];
    expect(f?.afterDate).toBe("2025-05-01");
    expect(f?.provisional).toBe(false);
    expect(f?.rawPaths).toEqual(["current.raw", "archive.raw"]);
});
test("source recovery stays visible as a count without a current failure alarm", () => {
    const failure = observation("2026-10-22", 1, "failure", { source: "cpuc", department: undefined, collectedAt: "2026-10-22T00:00:00Z" });
    const done = { ...failure, metric: "pull_complete", collectedAt: "2026-10-22T01:00:00Z" };
    expect(flags([failure, done], "2026-10-22")).toMatchObject({ failures: [], resolvedFailureCount: 1 });
});
test("unknown employer and headcount remain explicit, rather than losing notices", () => {
    const rows = p.texas([{ notice_date: "2026-10-01", total_layoff_number: "12" }], companies, []);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.employer).toBe("Unspecified employer");
    const text = 'Notice Date   Effective Date   Received Date   Company                       City           No. Of Employees   Layoff/Closure\n10/01/2026   11/01/2026   10/02/2026   Ficab                         Example City   12  Layoff Permanent\n10/02/2026   11/02/2026   10/03/2026   Example Mobility              Example City       Layoff Temporary';
    const pdf = p.californiaPdf(text, companies, []);
    expect(pdf).toHaveLength(2);
    expect(pdf[1]?.detail).toContain("not published");
});
test("current-file report wins a tied archive version, and recovered ranks clear gaps", () => {
    const rows=p.crashes('Report ID,Report Version,Reporting Entity,Operating Entity,Incident Date\na,2,Ficab,Ficab,7/2026\na,2,Ficab,Ficab,6/2026',companies);
    expect(rows.map(r=>r.value)).toEqual([1]);
    const missing=observation("2026-10-22",0,"rank",{source:"apps",department:undefined,collectedAt:"2026-10-22T00:00:00Z"});
    const recovered={...missing,value:9,collectedAt:"2026-10-22T01:00:00Z"};
    expect(flags([missing,recovered],"2026-10-22").coverage).toEqual([]);
});

test("SGO named months preserve their calendar label in Berlin and UTC", () => {
    expect(p.incidentMonth("AUG-2026")).toBe("2026-08");
    expect(p.incidentMonth("SEP-2026")).toBe("2026-09");
    expect(p.incidentMonth("JAN-2026")).toBe("2026-01");
    expect(p.incidentMonth("8/2026")).toBe("2026-08");
    expect(p.incidentMonth("2026-08-01")).toBe("2026-08");
    expect(() => p.incidentMonth("BAD-2026")).toThrow();
    const rows=p.crashes('Report ID,Report Version,Reporting Entity,Operating Entity,Incident Date\na,1,Ficab,Ficab,AUG-2026\nb,1,Ficab,Ficab,SEP-2026',companies);
    expect(rows.map(r => [r.date,r.value])).toEqual([["2026-08-01",1],["2026-09-01",1]]);
});
test("immature crash months never flag, and a corrected full parse excludes the old calendar interpretation", () => {
    const old=observation("2025-06-01",999,"reports",{source:"nhtsa",department:undefined,collectedAt:"2026-10-21T00:00:00Z",fileDate:"2026-10-15"});
    const young=[6,7,8,9].map(m=>observation(`2026-0${m}-01`,m===8?999:10,"reports",{source:"nhtsa",department:undefined,collectedAt:"2026-10-22T00:00:00Z",fileDate:"2026-10-15"}));
    const result=flags([old,...young],"2026-10-22");
    expect(result.flags).toEqual([]);
    expect(result.nhtsaMaturity).toMatchObject({strictLagMonths:16,strictTolerancePct:5,strictCutoff:"2025-06"});
});

test("operator maturity measures the median 90% lag and the average including zero months", () => {
    const rows:Record<string,string>[]=[];
    for (const [entity,size] of [["Ficab",20],["Ficzo",19]] as const) for (const month of [1,2]) for(let i=0;i<size;i++) rows.push({"Report ID":`${entity}-${month}-${i}`,"Report Version":"1","Reporting Entity":entity,"Operating Entity":entity,"Incident Date":`2024-0${month}`,"Report Submission Date":`2024-0${entity==="Ficab"&&i>=5?month+1:month}`});
    const profiles=measureNhtsaMaturity(rows,[...companies,{name:"Ficzo",aliases:[]}],"2025-06-15");
    expect(profiles.get("Ficab")).toMatchObject({meanMonthlyReports:20,medianLag90Months:2,lag90Months:2,canFlag:true,cohorts:2});
    expect(profiles.get("Ficzo")).toMatchObject({meanMonthlyReports:19,medianLag90Months:1,canFlag:false});
    const withZeroMonth=measureNhtsaMaturity(rows.filter(r=>r["Incident Date"]==="2024-01"),companies,"2025-06-15");
    expect(withZeroMonth.get("Ficab")).toMatchObject({referenceMonths:2,cohorts:1,meanMonthlyReports:10,canFlag:false});
    const halfMedian=measureNhtsaMaturity(rows.filter(r=>r["Reporting Entity"]==="Ficab").map(r=>({...r,"Report Submission Date":r["Incident Date"]==="2024-01"?"2024-01":"2024-03"})),companies,"2025-06-15");
    expect(halfMedian.get("Ficab")).toMatchObject({medianLag90Months:1.5,lag90Months:2});
});
test("the timely crash setting flags only qualifying operators and marks provisional months", () => {
    const rows=[5,6,7,8,9].map(m=>observation(`2026-0${m}-01`,m===8?16:m===9?999:10,"reports",{source:"nhtsa",department:undefined,collectedAt:"2026-10-22T00:00:00Z",fileDate:"2026-10-15"}));
    const mature=rows.map(r=>({...r,nhtsaMaturity:{...r.nhtsaMaturity!,meanMonthlyReports:20,medianLag90Months:2,lag90Months:2}}));
    const result=flags(mature,"2026-10-22");
    expect(result.flags[0]).toMatchObject({afterDate:"2026-08-01",before:10,after:16,provisional:true,completenessLagMonths:2});
    expect(result.nhtsaMaturity.operators[0]).toMatchObject({canFlag:true,cutoff:"2026-08",latestEligibleReports:16,provisionalMonths:["2026-05","2026-06","2026-07","2026-08"],provisional:true});
    const sparse=mature.map(r=>({...r,nhtsaMaturity:{...r.nhtsaMaturity!,meanMonthlyReports:19.99}}));
    const context=flags(sparse,"2026-10-22");expect(context.flags).toEqual([]);
    expect(context.nhtsaMaturity.operators[0]).toMatchObject({contextOnly:true,canFlag:false,latestEligibleReports:16});
    expect(flags(mature.map(r=>({...r,nhtsaMaturity:undefined})),"2026-10-22").flags).toEqual([]);
});
test("shared date helper keeps calendar dates literal and converts only explicitly zoned clocks", () => {
    expect(p.date("11/01/2026")).toBe("2026-11-01");
    expect(p.date("7/1/2025")).toBe("2025-07-01");
    expect(p.date("2026-11-01")).toBe("2026-11-01");
    expect(p.date("02/29/2024")).toBe("2024-02-29");
    expect(()=>p.date("02/29/2025")).toThrow();
    expect(p.date("Sat, 31 Oct 2026 23:30:00 -0400")).toBe("2026-11-01");
    expect(p.date("AUG-2026")).toBe("2026-08-01");
});
test("append-only WARN calendar repairs preserve baseline, duplicates and future notice detection", async () => {
    const root=await mkdtemp(join(tmpdir(),"builders-calendar-"));
    try {
        const at="2026-10-22T00:00:00Z",next="2026-10-23T00:00:00Z";
        const notice=observation("2026-09-30",7,"notice",{source:"warn-ca",department:undefined,collectedAt:at,employer:"Ficab",watched:true,effectiveDate:"2026-10-31",id:"2026-09-30|Ficab|2026-10-31|Example City"});
        const complete=observation("2026-10-22",1,"pull_complete",{source:"warn-ca",department:undefined,collectedAt:at});
        const original=[notice,{...notice},complete,{...notice,collectedAt:next},{...complete,collectedAt:next}];
        await appendCounts(root,original);const prefix=await readFile(join(root,"counts.jsonl"),"utf8");
        const corrected=original.flatMap((row,index):Count[]=>row.metric==="notice"?[{...p.rekeyWarnCalendar(row,"2026-10-01","2026-11-01"),replacesRow:index+1}]:[]);
        await appendCounts(root,corrected);
        expect((await readFile(join(root,"counts.jsonl"),"utf8")).startsWith(prefix)).toBe(true);
        const after=await readCounts(root);expect(after).toHaveLength(original.length);
        const withoutDates=(row:Count)=>{const {date,effectiveDate,id,calendarDates,...rest}=row;return rest;};
        expect(after.map(withoutDates)).toEqual(original.map(withoutDates));
        expect(after.filter(r=>r.metric==="notice").every(r=>r.date==="2026-10-01"&&r.effectiveDate==="2026-11-01")).toBe(true);
        expect(flags(after,"2026-10-23",at).flags).toEqual([]);
        const arrival={...after[0]!,date:"2026-10-24",id:"2026-10-24|Ficab|2026-11-01|Example City",collectedAt:"2026-10-24T00:00:00Z"};
        await appendCounts(root,[arrival,{...complete,collectedAt:arrival.collectedAt}]);
        expect(flags(await readCounts(root),"2026-10-24",next).flags).toHaveLength(1);
    } finally {await rm(root,{recursive:true,force:true});}
});

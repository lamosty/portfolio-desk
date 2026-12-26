import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeResultsExtra, formatResultsNames, probeResults, readResultsExtra, readResultsWatchState, resultsClock, resultsExhibits, resultsHit, resultsNames, resultsPlainText, runResultsWatch as runResultsWatchImpl, saveResultsNames, saveResultsRelease, type WatchName } from "../src/results-watch";
import { parseNewsFeed } from "../src/data/news";
import { notifyResultsLead } from "../src/level-notify";
import { resolveResultsReport } from "../src/results-prep";
import { openIdeaMembership } from "../src/open-ideas";
import type { Idea } from "../src/store";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
import { PoliteRefusal } from "../src/data/polite-http";
import { resultsIrEntries, resultsIrSources, resultsIrWindow } from "../src/results-ir";
import { notifyResultsNotice } from "../src/level-notify";
import { resultsConfirmationGaps } from "../src/results-watch";
import { config } from "../src/config";
useFictionalCoplora();
// Invented issuers stand in for the installation's reviewed IR listings: one HTML page, one RSS feed.
const irSources = {
  FICX: { url: "https://ir.ficx.example/news-events/press-releases", format: "html" as const, releasePath: "/news-events/press-releases/detail/" },
  FICY: { url: "https://investor.ficy.example/rss/PressRelease.aspx", format: "rss" as const, releasePath: "/news-events/news/press-release-details/" },
};
const previousIr = config().resultsIr;
config().resultsIr = irSources;
afterAll(() => { config().resultsIr = previousIr; });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temporary() { const dir = mkdtempSync(join(tmpdir(), "desk-results-watch-test-")); dirs.push(dir); return dir; }
// Source-health notifications are tested separately; no fixture may reach the
// installed delivery client when exercising release preparation failures.
const runResultsWatch = (input: Parameters<typeof runResultsWatchImpl>[0]) => runResultsWatchImpl({ sendNotice: async () => "accepted", ...input });
const signal = new AbortController().signal, now = Date.parse("2026-11-02T21:10:00Z"), accession = "0900000001-26-000001";
const name: WatchName = { symbol: "SYNTA", company: "Synthetic Company", cik: "0900000001", date: "2026-11-02", timing: "after market close", dateSource: "issuer", why: ["holding"] };
const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
const entry = (id: string, items: string, time = "2026-11-02T16:06:00-05:00", form = "8-K") => `<entry><title>${form} - Current report</title><link href="https://www.sec.gov/Archives/edgar/data/900000001/${id.replaceAll("-", "")}/${id}-index.htm"/><updated>${time}</updated><category label="form type" term="${form}"/><content type="text/xml"><filing-info><accession-number>${id}</accession-number><filing-type>${form}</filing-type><items-desc>${items}</items-desc></filing-info></content></entry>`;
const atom = `<feed>${entry("0900000001-26-000002", "1.01, 9.01")}${entry(accession, "2.02, 9.01")}</feed>`;
const index = `<table><tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th></tr><tr><td>1</td><td>Current report</td><td><a href="report.htm">report.htm</a></td><td>8-K</td></tr><tr><td>2</td><td>Release</td><td><a href="release.htm">release.htm</a></td><td>EX-99.1</td></tr><tr><td>3</td><td>Presentation</td><td><a href="slides.htm">slides.htm</a></td><td>EX-99.2</td></tr></table>`;
const release = `<html><head><title>Synthetic Company reports quarterly results</title><style>Revenue hidden</style></head><body><h1>Synthetic Company reports quarterly results</h1><p>Revenue grew &amp; expanded.</p><table><tr><th>Revenue</th><th>2026</th><th>2025</th></tr><tr><td>Total revenue</td><td>$100&nbsp;million</td><td>$80 million</td></tr><tr><td><p>GAAP earnings per share</p></td><td>$0.25</td><td>$0.20</td></tr><tr><td>Adjusted non-GAAP earnings per share</td><td>$0.30</td><td>$0.22</td></tr></table><p>Full year outlook: expects revenue growth.</p><p>Revenue grew &amp; expanded.</p><script>Revenue hidden</script></body></html>`;
const parsed = () => parseNewsFeed(atom).entries;

test("confirmation gaps cover scoped names and extras, keep nearer unconfirmed events, and respect the horizon", async () => {
  const root = temporary();
  writeFileSync(join(root, "extra.json"), JSON.stringify({ EXTRA: "2026-11-10" }));
  const calls: string[] = [];
  const calendars = {
    HELD: [{ fiscal: "2026Q3", reportDate: "2026-11-02" }],
    PLAN: [{ fiscal: "2026Q3", reportDate: "2026-11-01" }, { fiscal: "2026Q4", reportDate: "2026-11-15", dateSource: "issuer" as const }],
    IDEA: [{ fiscal: "2026Q3", reportDate: "2026-12-02" }],
    UNKNOWN: [], EXTRA: [],
  };
  const result = await resultsConfirmationGaps(root, "2026-11-01", 30, signal, {
    scope: async () => ({ names: new Map(), reasons: new Map([["HELD", ["holding"]], ["PLAN", ["plan"]], ["IDEA", ["open idea"]], ["UNKNOWN", ["holding"]]]) }),
    calendar: symbol => { calls.push(symbol); return calendars[symbol as keyof typeof calendars]; },
  });
  expect(result).toMatchObject({ from: "2026-11-01", through: "2026-12-01", cacheOnly: true, missing: [
    { symbol: "PLAN", date: "2026-11-01", fiscal: "2026Q3", status: "unconfirmed", why: ["plan"] },
    { symbol: "HELD", date: "2026-11-02", fiscal: "2026Q3", status: "unconfirmed", why: ["holding"] },
    { symbol: "EXTRA", date: "2026-11-10", status: "unconfirmed", why: ["added"] },
    { symbol: "UNKNOWN", date: null, status: "no_cached_date", why: ["holding"] },
  ] });
  expect(calls.sort()).toEqual(["EXTRA", "HELD", "IDEA", "PLAN", "UNKNOWN"]);
});

test("confirmation gaps match the nearest in-horizon event and never hide a watched date behind a later cached release", async () => {
  const root = temporary();
  writeFileSync(join(root, "extra.json"), JSON.stringify({ WATCHED: "2026-11-05", CONFIRMED: "2026-11-05" }));
  const result = await resultsConfirmationGaps(root, "2026-11-01", 30, signal, {
    scope: async () => ({ names: new Map(), reasons: new Map([["QUARTERS", ["holding"]], ["OUTSIDE", ["open idea"]]]) }),
    calendar: symbol => symbol === "CONFIRMED"
      ? [{ fiscal: "2026Q3", reportDate: "2026-11-05", dateSource: "issuer" }]
      : symbol === "QUARTERS"
        ? [{ fiscal: "2026Q3", reportDate: "2026-11-08" }, { fiscal: "2026Q4", reportDate: "2026-11-20", dateSource: "issuer" }]
        : [{ fiscal: "2026Q4", reportDate: "2026-12-15", dateSource: "issuer" }],
  });
  expect(result.missing).toEqual([
    { symbol: "WATCHED", date: "2026-11-05", why: ["added"], status: "unconfirmed" },
    { symbol: "QUARTERS", date: "2026-11-08", fiscal: "2026Q3", why: ["holding"], status: "unconfirmed" },
  ]);
});

test("confirmation gap input is bounded before reading cached scope", async () => {
  for (const days of [0, -1, 101, 1.5]) await expect(resultsConfirmationGaps(temporary(), "2026-11-01", days, signal, {
    scope: async () => { throw new Error("Scope must not be read"); },
  })).rejects.toThrow("horizon");
});

function source(requests: string[]) {
  return async (url: string) => { requests.push(url); return url.includes("output=atom") ? atom : url.endsWith("-index.html") ? index : release; };
}
test("only item 2.02 is a recent hit; old, future, seen and non-results filings are excluded", () => {
  expect(resultsHit(parsed(), name.date, now, new Set())?.accession).toBe(accession);
  expect(resultsHit(parsed(), name.date, now, new Set([accession]))).toBeUndefined();
  expect(resultsHit(parsed(), name.date, now + 864e5, new Set())).toBeUndefined();
  expect(resultsHit(parsed(), name.date, now - 864e5, new Set())).toBeUndefined();
  const foreign = parseNewsFeed(`<feed>${entry(accession, "", "2026-11-02T16:06:00-05:00", "6-K")}</feed>`).entries;
  expect(resultsHit(foreign, name.date, now, new Set())?.form).toBe("6-K");
  expect(resultsHit(foreign, "2026-11-03", now, new Set())).toBeUndefined();
});
test("release saves every EX-99 exhibit and exact matched text with table cells, basis, links and both clocks", async () => {
  const root = temporary(), requests: string[] = [], f = resultsHit(parsed(), name.date, now, new Set())!;
  const saved = await saveResultsRelease(name, f, root, signal, source(requests));
  expect(saved.texts.length).toBe(2);
  expect(existsSync(join(root, "EX-99.1-1.html"))).toBe(true);
  const text = readFileSync(saved.texts[0]!, "utf8"), extract = readFileSync(saved.extract, "utf8");
  expect(text).toContain("Total revenue | $100 million | $80 million"); expect(text).not.toContain("hidden");
  expect(extract).toStartWith("These are matched lines from the exhibits, not checked figures.");
  expect(extract).toContain("2026-11-02 16:06:00 New York; 2026-11-02 22:06:00 Berlin");
  expect(extract).toContain("[EX-99.2](https://www.sec.gov/");
  expect(extract).toContain("## Revenue\n- [EX-99.1]");
  expect(extract).toContain("### Reported (GAAP)\n- [EX-99.1] GAAP earnings per share | $0.25 | $0.20");
  expect(extract).toContain("### Adjusted (non-GAAP)\n- [EX-99.1] Adjusted non-GAAP earnings per share | $0.30 | $0.22");
  expect(extract).toContain("## Guidance and outlook\n- [EX-99.1] Full year outlook: expects revenue growth.");
  expect(extract.match(/\[EX-99\.1\] Revenue grew & expanded\./g)?.length).toBe(1);
  expect(requests.length).toBe(3);
  expect(requests[0]).toEndWith(`/${accession}-index.html`);
});
test("a missing -index.html page falls back to the -index.htm alias; other failures do not", async () => {
  const requests: string[] = [], f = resultsHit(parsed(), name.date, now, new Set())!;
  const saved = await saveResultsRelease(name, f, temporary(), signal, async url => {
    requests.push(url);
    if (url.endsWith("-index.html")) throw new Error("SEC results source unavailable (HTTP 404).");
    return url.endsWith("-index.htm") ? index : release;
  });
  expect(requests.slice(0, 2).map(url => url.slice(url.lastIndexOf("-")))).toEqual(["-index.html", "-index.htm"]);
  expect(saved.index).toEndWith("-index.htm");
  expect(saved.texts.length).toBe(2);
  const unavailable = saveResultsRelease(name, f, temporary(), signal, async url => {
    if (url.endsWith("-index.html")) throw new Error("SEC results source unavailable (HTTP 503).");
    return url.endsWith("-index.htm") ? index : release;
  });
  await expect(unavailable).rejects.toThrow("HTTP 503");
});
test("extract caps each matched list at 15 lines and each copied line at 400 characters", async () => {
  const root = temporary(), f = resultsHit(parsed(), name.date, now, new Set())!;
  const saved = await saveResultsRelease(name, f, root, signal, async url => url.endsWith("-index.html") ? index : Array.from({ length: 20 }, (_, i) => `<p>Revenue ${i} ${"x".repeat(500)}</p>`).join(""));
  const rows = readFileSync(saved.extract, "utf8").split("## Revenue\n")[1]!.split("## Per-share")[0]!.trim().split("\n");
  expect(rows.length).toBe(15); expect(rows.every(r => r.slice("- [EX-99.1] ".length).length <= 400)).toBe(true);
});
test("index only accepts EX-99 HTML documents inside this filing directory", () => {
  expect(resultsExhibits(index, "https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/0900000001-26-000001-index.htm").length).toBe(2);
  const bad = index.replace("release.htm", "https://evil.example/release.htm").replace("slides.htm", "../slides.htm");
  expect(resultsExhibits(bad, "https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/0900000001-26-000001-index.htm")).toEqual([]);
  expect(resultsPlainText("<p>Revenue &amp; profit &#x20AC; &#8212;</p>")).toContain("Revenue & profit € —");
});
for (const outcome of ["accepted", "uncertain"] as const) test(`${outcome} is final; one immediate send and no second poll or send`, async () => {
  const root = temporary(), requests: string[] = [], sends: Record<string, unknown>[] = [];
  const input = { root, now, signal, lead: link, names: async () => [name], read: source(requests),
    send: (lead: string, text: string, s: AbortSignal) => notifyResultsLead(lead, text, s, async (method, args) => {
      expect(method).toBe("send"); expect(readResultsWatchState(root).filings[accession]!.status).toBe("uncertain");
      sends.push(args); return outcome === "accepted" ? { ok: true } : {};
    }) };
  await runResultsWatch(input); const count = requests.length;
  await runResultsWatch({ ...input, now: now + 120000 });
  expect(sends.length).toBe(1); expect(requests.length).toBe(count); expect(sends[0]!.now).toBe(true);
  expect(sends[0]!.text).toStartWith("Results watch. Information only; no order is authorized. The release is saved; write the verdict in this conversation.");
  expect(readResultsWatchState(root).filings[accession]!.status).toBe(outcome);
});
test("definite failed delivery retries without another source request and stops after five attempts", async () => {
  const root = temporary(), requests: string[] = []; let attempts = 0;
  const input = { root, now, signal, lead: link, names: async () => [name], read: source(requests), send: async () => { attempts++; return "failed" as const; } };
  for (let i = 0; i < 7; i++) await runResultsWatch(input);
  expect(attempts).toBe(5); expect(requests.length).toBe(4);
  expect(readResultsWatchState(root).filings[accession]!.outcomes.map(o => o.status)).toEqual(Array(5).fill("failed"));
});
test("failed delivery can become accepted on next run", async () => {
  const root = temporary(); let count = 0;
  const input = { root, now, signal, lead: link, names: async () => [name], read: source([]), send: async () => ++count === 1 ? "failed" as const : "accepted" as const };
  await runResultsWatch(input); await runResultsWatch(input); await runResultsWatch(input);
  expect(count).toBe(2); expect(readResultsWatchState(root).filings[accession]!.status).toBe("accepted");
});
test("found name is not polled again while exhibits are not yet available", async () => {
  const root = temporary(), requests: string[] = [];
  const input = { root, now, signal, lead: link, names: async () => [name], read: async (url: string) => { requests.push(url); return url.includes("output=atom") ? atom : "<html>No exhibits yet</html>"; }, send: async () => { throw new Error("Must not send"); } };
  await runResultsWatch(input); await runResultsWatch(input);
  expect(requests.filter(u => u.includes("output=atom")).length).toBe(1);
  expect(readResultsWatchState(root).filings[accession]!.status).toBe("preparing");
});
test("dates outside yesterday, today and tomorrow are never polled", async () => {
  let requests = 0;
  await runResultsWatch({ root: temporary(), now, signal, lead: link, names: async () => [{ ...name, date: "2026-11-04" }, { ...name, symbol: "SYNTB", date: "2026-10-31" }], read: async () => { requests++; return atom; } });
  expect(requests).toBe(0);
});
test("outside the weekday 06:00–20:00 New York window makes no requests, including name construction", async () => {
  for (const time of ["2026-11-02T10:59:59Z", "2026-11-03T01:00:00Z", "2026-11-07T15:00:00Z", "2026-11-08T15:00:00Z"]) {
    let calls = 0;
    const result = await runResultsWatch({ root: temporary(), now: Date.parse(time), signal, lead: link, names: async () => { calls++; return [name]; }, read: async () => { calls++; return atom; } });
    expect(result.active).toBe(false); expect(calls).toBe(0);
  }
  expect(resultsClock(Date.parse("2026-11-02T11:00:00Z")).active).toBe(true);
  expect(resultsClock(Date.parse("2026-07-06T10:00:00Z")).active).toBe(true);
});
test("explicit builds save the list atomically and failed or aborted builds retain the previous file", async () => {
  const root = temporary(), file = join(root, name.date, "names.json"); let builds = 0;
  const build = async (date: string, s: AbortSignal) => { expect(date).toBe(name.date); expect(s).toBe(signal); builds++; return { names: [name], warnings: [] }; };
  await saveResultsNames(root, name.date, signal, build);
  const saved = readFileSync(file, "utf8");
  expect(JSON.parse(saved)).toMatchObject({ date: name.date, names: [name], warnings: [] });
  expect(JSON.parse(saved).slot).toBeUndefined(); expect(JSON.parse(saved).extra).toBeUndefined();
  await resultsNames(root, name.date, signal); await resultsNames(root, name.date, signal);
  expect(builds).toBe(1); expect(readFileSync(file, "utf8")).toBe(saved);
  await expect(saveResultsNames(root, name.date, signal, async () => { throw Error("Synthetic failure"); })).rejects.toThrow("Synthetic failure");
  const controller = new AbortController(); controller.abort();
  await expect(saveResultsNames(root, name.date, controller.signal, async () => ({ names: [], warnings: [] }))).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe(saved);
  await saveResultsNames(root, name.date, signal, build); expect(builds).toBe(2);
});
test("manual additions save identity once, merge only within one day and never change the stored list", async () => {
  const root = temporary(); let lookups = 0;
  const company = async () => { lookups++; return { name: name.company, cik: name.cik! }; };
  await saveResultsNames(root, name.date, signal, async () => ({ names: [name], warnings: [] }));
  const file = join(root, name.date, "names.json"), saved = readFileSync(file, "utf8");
  await changeResultsExtra(root, "synta", "2026-11-03", company);
  await changeResultsExtra(root, "SYNTB", "2026-11-01", company);
  await changeResultsExtra(root, "SYNTC", "2026-11-04", company);
  expect(readResultsExtra(root).SYNTA).toEqual({ symbol: "SYNTA", date: "2026-11-03", company: name.company, cik: name.cik! });
  const noLookup = async () => { throw Error("Identity must be retained"); };
  const list = await resultsNames(root, name.date, signal, { company: noLookup });
  expect(list.names.map(n => n.symbol)).toEqual(["SYNTA", "SYNTB"]);
  expect(list.names[0]).toMatchObject({ date: "2026-11-03", why: ["holding", "added"], cik: name.cik });
  expect(formatResultsNames(list)).toContain("SYNTA | 2026-11-03 | unknown | added | holding, added");
  expect(lookups).toBe(3); expect(readFileSync(file, "utf8")).toBe(saved);
  await changeResultsExtra(root, "SYNTA", undefined, noLookup);
  expect((await resultsNames(root, name.date, signal)).names[0]).toEqual(name);
  expect(readFileSync(file, "utf8")).toBe(saved);
  await expect(changeResultsExtra(root, "../bad", name.date, company)).rejects.toThrow();
  await expect(changeResultsExtra(root, "SYNTA", "2026-02-30", company)).rejects.toThrow();
  await expect(changeResultsExtra(root, "SYNTD", name.date, async () => undefined)).rejects.toThrow("SEC issuer identity unavailable");
});
test("legacy manual additions look up identity on read, only for dates within the watched margin", async () => {
  const root = temporary(), lookedUp: string[] = [];
  writeFileSync(join(root, "extra.json"), JSON.stringify({ SYNTA: name.date, OLD: "2026-10-30" }));
  const list = await resultsNames(root, name.date, signal, { company: async symbol => { lookedUp.push(symbol); return { name: name.company, cik: name.cik! }; } });
  expect(lookedUp).toEqual(["SYNTA"]);
  expect(list.names).toEqual([{ ...name, timing: "unknown", dateSource: "added", why: ["added"] }]);
  expect(formatResultsNames(list)).toContain(`No results list has been built for ${name.date}.`);
  expect(existsSync(join(root, name.date, "names.json"))).toBe(false);
});

test("manual additions poll without either daily list and builds include them in names.json", async () => {
  const root = temporary(), requests: string[] = [];
  await changeResultsExtra(root, name.symbol, name.date, async () => ({ name: name.company, cik: name.cik! }));
  const list = await resultsNames(root, name.date, signal, { fallback: true });
  expect(list.available).toBe(true); expect(list.names.map(n => n.symbol)).toEqual([name.symbol]);
  await runResultsWatch({ root, now, signal, lead: link, read: async url => { requests.push(url); return `<feed>${entry(accession, "1.01")}</feed>`; } });
  expect(requests).toHaveLength(1);
  await saveResultsNames(root, name.date, signal, async () => ({ names: [], warnings: [] }));
  expect(JSON.parse(readFileSync(join(root, name.date, "names.json"), "utf8")).names[0].symbol).toBe(name.symbol);
  await changeResultsExtra(root, name.symbol);
  expect((await resultsNames(root, name.date, signal)).names).toEqual([]);
});

test("same-day manual additions retain issuer reporting windows, including after rebuilding", async () => {
  const root = temporary();
  await changeResultsExtra(root, name.symbol, name.date, async () => ({ name: name.company, cik: name.cik! }));
  await saveResultsNames(root, name.date, signal, async () => ({ names: [name], warnings: [] }));
  expect((await resultsNames(root, name.date, signal)).names[0]).toMatchObject({ timing: name.timing, dateSource: "issuer", why: ["holding", "added"] });
  await changeResultsExtra(root, name.symbol);
  expect((await resultsNames(root, name.date, signal)).names).toEqual([name]);
});

const ficx: WatchName = { ...name, symbol: "FICX", date: "2026-11-03" };
const ficxNow = Date.parse("2026-11-03T21:20:00Z");
const ficxArticle = (title = "Fictional Cloud Reports Third Quarter 2026 Financial Results", date = "Nov 3, 2026 4:15 pm EST", host = "https://ir.ficx.example") =>
  `<article class="media"><a href="${host}/news-events/press-releases/detail/1300/results">${title}</a><time datetime="2026-11-03T16:15:00">${date}</time></article>`;
const ficyRss = (title = "Fictional Freight Announces Results for Third Quarter 2026", date = "Wed, 04 Nov 2026 07:00:00 -0500") =>
  `<rss><channel><item><title>${title}</title><link>https://investor.ficy.example/news-events/news/press-release-details/2026/results/default.aspx</link><pubDate>${date}</pubDate></item></channel></rss>`;

test("paused sources wake once per source per reporting day with end time and all affected names, without SEC requests", async () => {
  const root = temporary(), notices: string[] = []; let reads = 0;
  const input = { root, now: ficxNow, signal, lead: link, names: async () => [ficx, { ...ficx, symbol: "SYNTB" }],
    pause: () => ({ until: Date.parse("2026-11-04T08:01:05Z") }), read: async () => { reads++; return atom; }, irRead: async () => ficxArticle("Fictional Cloud to Report Third Quarter 2026 Financial Results"),
    sendNotice: async (_link: string, text: string) => { notices.push(text); return "accepted" as const; } };
  await runResultsWatch(input); await runResultsWatch(input);
  expect(reads).toBe(0); expect(notices).toHaveLength(2);
  expect(notices[0]).toContain("SEC EDGAR is paused"); expect(notices[1]).toContain("GlobeNewswire is paused");
  expect(notices.every(s => s.includes("2026-11-04 09:01:05 Berlin") && s.includes("FICX, SYNTB"))).toBe(true);
  await runResultsWatch({ ...input, now: ficxNow + 864e5, names: async () => [{ ...ficx, date: "2026-11-04" }] });
  expect(notices).toHaveLength(4);
});

for (const failure of ["network", "refusal"] as const) test(`${failure} during a SEC read alerts immediately once and still finds the issuer release on IR`, async () => {
  const root = temporary(), notices: string[] = [], requests: string[] = []; let secCalls = 0;
  const input = { root, now: ficxNow, signal, lead: link, names: async () => [ficx], pause: () => undefined,
    read: async () => { secCalls++; throw failure === "refusal" ? new PoliteRefusal("www.sec.gov", 403, "block page", ficxNow, ficxNow + 864e5) : new Error("Private error must never be forwarded"); },
    irRead: async (url: string) => { requests.push(url); return ficxArticle(); },
    sendNotice: async (_link: string, text: string) => { notices.push(text); return "accepted" as const; } };
  await runResultsWatch(input); await runResultsWatch(input);
  expect(notices).toHaveLength(2); expect(notices[0]).toContain(failure === "refusal" ? "paused" : "failing");
  expect(notices[1]).toContain("Fictional Cloud Reports Third Quarter"); expect(notices[1]).toContain("listing metadata");
  expect(notices.join("\n")).not.toContain("Private error");
  // A failed feed read tries the submissions file once; a refusal pauses SEC and tries nothing else.
  expect(requests).toEqual([irSources.FICX.url]); expect(secCalls).toBe(failure === "refusal" ? 1 : 2);
});
test("a failed Atom read falls back to the SEC submissions file and finds the results 8-K", async () => {
  const root = temporary(), requests: string[] = [];
  const submissions = JSON.stringify({ filings: { recent: {
    accessionNumber: ["0900000001-26-000002", accession, "0900000001-26-000003"], form: ["8-K", "8-K", "10-Q"],
    acceptanceDateTime: ["2026-11-02T21:07:00.000Z", "2026-11-02T21:06:00.000Z", "2026-11-02T21:05:00.000Z"], items: ["1.01,9.01", "2.02,9.01", ""] } } });
  const read = async (url: string) => {
    requests.push(url);
    if (url.includes("output=atom")) throw new Error("SEC results source unavailable (HTTP 400).");
    return url.startsWith("https://data.sec.gov/submissions/") ? submissions : url.endsWith("-index.html") ? index : release;
  };
  const result = await runResultsWatch({ root, now, signal, lead: link, names: async () => [name], read, send: async () => "accepted" as const });
  expect(requests[1]).toBe("https://data.sec.gov/submissions/CIK0900000001.json");
  const found = readResultsWatchState(root).filings[accession]!;
  expect(found.filing).toMatchObject({ form: "8-K", accession, items: ["2.02", "9.01"], publishedAt: "2026-11-02T21:06:00.000Z" });
  expect(found.status).toBe("accepted"); expect(result.errors).toEqual([]);
});

test("IR parser uses printed time zones and excludes announcements, old/future releases, and foreign links", () => {
  expect(resultsIrEntries("FICX", ficxArticle())[0]?.publishedAt).toBe("2026-11-03T21:15:00.000Z");
  expect(resultsIrEntries("FICX", ficxArticle("Fictional Cloud to Report Third Quarter 2026 Financial Results"))).toEqual([]);
  expect(resultsIrEntries("FICX", ficxArticle(undefined, undefined, "https://evil.example"))).toEqual([]);
  expect(resultsIrEntries("FICY", ficyRss("Fictional Freight Announces Date of Third Quarter 2026 Results Conference Call"))).toEqual([]);
  expect(resultsIrEntries("FICX", ficxArticle(undefined, "Nov 3, 2026 4:15 pm"))[0]?.publishedAt).toBeNull();
});

test("IR sources come only from configuration: none configured reads no listing, an invalid one is refused", async () => {
  expect(resultsIrSources({})).toEqual({});
  expect(resultsIrSources(irSources)).toEqual(irSources);
  expect(() => resultsIrSources({ FICX: { ...irSources.FICX, url: "http://ir.ficx.example/x" } })).toThrow("resultsIr");
  expect(() => resultsIrSources({ FICX: { ...irSources.FICX, releasePath: "detail/" } })).toThrow("resultsIr");
  config().resultsIr = undefined;
  try {
    const requests: string[] = [];
    await runResultsWatch({ root: temporary(), now: ficxNow, signal, lead: link, names: async () => [ficx], pause: () => undefined,
      read: async () => `<feed>${entry(accession, "1.01")}</feed>`, irRead: async (url: string) => { requests.push(url); return ficxArticle(); } });
    expect(requests).toEqual([]);
  } finally { config().resultsIr = irSources; }
});

test("IR requests stay inside each reporting window and make one metadata request per name per poll", async () => {
  const root = temporary(), calls: string[] = [];
  const ficy = { ...ficx, symbol: "FICY", date: "2026-11-04", timing: "before market open" };
  for (const [n, time, expected] of [[ficx, "2026-11-03T20:59:00Z", false], [ficx, "2026-11-03T21:00:00Z", true],
    [ficy, "2026-11-04T10:59:00Z", false], [ficy, "2026-11-04T12:00:00Z", true], [ficy, "2026-11-04T14:30:00Z", false],
    [ficy, "2026-11-03T12:00:00Z", false]] as const) expect(resultsIrWindow(n, resultsClock(Date.parse(time)))).toBe(expected);
  const input = { root, now: Date.parse("2026-11-04T12:01:00Z"), signal, lead: link, names: async () => [ficy], pause: () => undefined,
    read: async () => `<feed>${entry(accession, "1.01")}</feed>`, irRead: async (url: string) => { calls.push(url); return ficyRss(); } };
  await runResultsWatch(input); await runResultsWatch(input);
  expect(calls).toEqual([irSources.FICY.url]);
  expect(readResultsWatchState(root).irReleases?.["FICY:2026-11-04"]?.status).toBe("accepted");
});

test("IR old, future and undated results cannot wake; failed listing alerts once and uncertain notices never replay", async () => {
  for (const date of ["Nov 2, 2026 4:15 pm EST", "Nov 3, 2026 4:45 pm EST", "Nov 3, 2026 4:15 pm"]) {
    let sent = 0;
    await runResultsWatch({ root: temporary(), now: ficxNow, signal, lead: link, names: async () => [ficx], pause: () => undefined,
      read: async () => `<feed>${entry(accession, "1.01")}</feed>`, irRead: async () => ficxArticle(undefined, date),
      sendNotice: async () => { sent++; return "accepted"; } });
    expect(sent).toBe(0);
  }
  const root = temporary(); let sends = 0;
  const input = { root, now: ficxNow, signal, lead: link, names: async () => [ficx], pause: () => undefined,
    read: async () => `<feed>${entry(accession, "1.01")}</feed>`, irRead: async () => { throw Error("Synthetic failure"); },
    sendNotice: async () => { sends++; throw Error("Dispatch uncertain"); } };
  await runResultsWatch(input); await runResultsWatch(input); expect(sends).toBe(1);
});

for (const status of ["accepted", "uncertain", "failed"] as const) test(`IR ${status} delivery is persisted before dispatch and bounded without re-reading the issuer`, async () => {
  const root = temporary(); let sends = 0, reads = 0;
  const input = { root, now: ficxNow, signal, lead: link, names: async () => [ficx], pause: () => undefined,
    read: async () => `<feed>${entry(accession, "1.01")}</feed>`, irRead: async () => { reads++; return ficxArticle(); },
    sendNotice: async () => { sends++; expect(readResultsWatchState(root).irReleases?.["FICX:2026-11-03"]?.status).toBe("uncertain"); return status; } };
  for (let i = 0; i < 7; i++) await runResultsWatch(input);
  expect(sends).toBe(status === "failed" ? 5 : 1); expect(reads).toBe(1);
});

test("source/IR notification wakes the lead without claiming an unsaved release is saved", async () => {
  let message: any;
  expect(await notifyResultsNotice(link, "SEC EDGAR paused", signal, async (_name, args) => { message = args; return { ok: true }; })).toBe("accepted");
  expect(message.now).toBe(true); expect(message.text).not.toContain("release is saved"); expect(message.text).toContain("SEC EDGAR paused");
});

test("an unrelated pending SEC exhibit cannot delay the issuer fallback, and a later SEC hit cannot duplicate an IR wake", async () => {
  const root = temporary(), events: string[] = [];
  await runResultsWatch({ root, now, signal, lead: link, names: async () => [name], read: async url => url.includes("output=atom") ? atom : "No exhibits" });
  await runResultsWatch({ root, now: ficxNow, signal, lead: link, names: async () => [ficx], pause: host => host === "sec.gov" ? { until: ficxNow + 3600_000 } : undefined,
    read: async () => { events.push("pending SEC exhibit"); return "No exhibits"; }, irRead: async () => { events.push("FICX IR"); return ficxArticle(); } });
  expect(events).toEqual(["FICX IR", "pending SEC exhibit"]);
  let reads = 0, sends = 0;
  await runResultsWatch({ root, now: ficxNow + 120000, signal, lead: link, names: async () => [ficx], pause: () => undefined,
    read: async url => { if (url.includes("output=atom")) reads++; return "No exhibits"; }, irRead: async () => { reads++; return ficxArticle(); },
    sendNotice: async () => { sends++; return "accepted"; } });
  expect(reads).toBe(0); expect(sends).toBe(0);
});
test("poller uses today's retained list without rebuilding or reading yesterday's corrupt list", async () => {
  const root = temporary(), requests: string[] = [];
  mkdirSync(join(root, "2026-11-01")); writeFileSync(join(root, "2026-11-01/names.json"), "not JSON");
  await saveResultsNames(root, name.date, signal, async () => ({ names: [name], warnings: [] }));
  const saved = readFileSync(join(root, name.date, "names.json"), "utf8");
  const result = await runResultsWatch({ root, now, signal, lead: link, read: async url => { requests.push(url); return `<feed>${entry(accession, "1.01")}</feed>`; }, send: async () => { throw Error("Must not send"); } });
  expect(result.errors).toEqual([]); expect(requests.length).toBe(1);
  expect(readFileSync(join(root, name.date, "names.json"), "utf8")).toBe(saved);
});
test("each poll drops a saved provider date superseded by issuer confirmation or result without rebuilding or changing manual additions", async () => {
  const root = temporary(), data = join(root, "data");
  mkdirSync(join(data, "cache/earnings"), { recursive: true });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ benchmark: "SPY" }));
  writeFileSync(join(data, "cache/earnings/SYNTA.json"), JSON.stringify({ rows: [{ fiscal: "2026Q3", reportDate: "2026-10-19", estimatedEPS: 3 }] }));
  const script = `
    globalThis.fetch = async () => { throw Error("Network forbidden"); };
    const {join} = await import("node:path");
    const {readFileSync,writeFileSync,existsSync,mkdirSync} = await import("node:fs");
    const {saveResultsNames,resultsNames,runResultsWatch,changeResultsExtra} = await import("./src/results-watch");
    const {recordEarningsConfirmation} = await import("./src/data/earnings");
    const root = join(process.env.DESK_DATA_DIR,"watch"), date = "2026-10-19", signal = new AbortController().signal;
    const name = {symbol:"SYNTA", company:"Synthetic Company", cik:"0900000001", date, timing:"after market close", dateSource:"provider estimate", why:["holding"]};
    let builds = 0, reads = 0, sends = 0;
    await saveResultsNames(root,date,signal,async()=>{builds++;return {names:[name],warnings:[]}});
    const file = join(root,date,"names.json"), saved = readFileSync(file,"utf8");
    const poll = () => runResultsWatch({root,now:Date.parse(date+"T15:00:00Z"),signal,lead:"unused",pause:()=>undefined,
      read:async()=>{reads++;return ${JSON.stringify(`<feed>${entry(accession, "1.01", "2026-10-19T10:00:00-04:00")}</feed>`)}}, irRead:async()=>{throw Error("Unexpected IR read")},
      send:async()=>{sends++;return "accepted"},sendNotice:async()=>{sends++;return "accepted"}});
    await poll();
    const before = reads, noManualAdditions = !existsSync(join(root,"extra.json"));
    recordEarningsConfirmation({symbol:"SYNTA",fiscal:"2026Q3",reportDate:"2026-10-08",sourceUrl:"https://issuer.example/results"});
    await poll();
    const confirmedReads = reads, confirmedNames = (await resultsNames(root,date,signal)).names;
    recordEarningsConfirmation({symbol:"SYNTA",fiscal:"2026Q3",reportDate:"2026-10-08",reportedEPS:0.4,sourceUrl:"https://issuer.example/results"});
    await poll();
    const after = reads, names = (await resultsNames(root,date,signal)).names;
    const legacyRoot = join(root,"legacy"), legacy = JSON.parse(saved);
    for (const n of [...legacy.names,...legacy.calendarNames]) delete n.fiscal;
    mkdirSync(join(legacyRoot,date),{recursive:true});
    writeFileSync(join(legacyRoot,date,"names.json"),JSON.stringify(legacy));
    const legacyBeforeCorrection = await resultsNames(legacyRoot,date,signal);
    writeFileSync(join(process.env.DESK_DATA_DIR,"cache/earnings/SYNTA.json"),JSON.stringify({rows:[{fiscal:"2026Q3",reportDate:"2026-10-08",estimatedEPS:3}]}));
    await poll();
    const correctedReads = reads, correctedNames = (await resultsNames(root,date,signal)).names;
    const legacyAfterCorrection = await resultsNames(legacyRoot,date,signal);
    await changeResultsExtra(root,"SYNTA",date,async()=>({name:"Synthetic Company",cik:"0900000001"}));
    const manual = (await resultsNames(root,date,signal)).names;
    await poll();
    console.log(JSON.stringify({before,confirmedReads,confirmedNames,after,names,correctedReads,correctedNames,savedFiscal:JSON.parse(saved).calendarNames[0].fiscal,legacyBeforeCorrection,legacyAfterCorrection,manual,manualReads:reads,builds,sends,noManualAdditions,unchanged:readFileSync(file,"utf8")===saved}));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: join(data, "sources"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.before).toBeGreaterThan(0);
  expect(result.confirmedReads).toBe(result.before);
  expect(result.confirmedNames).toEqual([]);
  expect(result.after).toBe(result.before);
  expect(result.names).toEqual([]);
  expect(result.correctedReads).toBe(result.after);
  expect(result.correctedNames).toEqual([]);
  expect(result.savedFiscal).toBe("2026Q3");
  expect(result.legacyBeforeCorrection.names).toEqual([]);
  expect(result.legacyBeforeCorrection.errors).toEqual([]);
  expect(result.legacyAfterCorrection.names).toEqual([]);
  expect(result.legacyAfterCorrection.warnings.some((w: string) => w.includes("SYNTA") && w.includes("fiscal quarter"))).toBe(true);
  expect(result).toMatchObject({ builds: 1, sends: 0, noManualAdditions: true, unchanged: true });
  expect(result.manual).toEqual([{ symbol: "SYNTA", company: "Synthetic Company", cik: "0900000001", date: "2026-10-19", timing: "after market close", dateSource: "provider estimate", fiscal: "2026Q3", why: ["holding", "added"] }]);
  expect(result.manualReads).toBeGreaterThan(result.after);
});

test("one corrupt provider cache reports a symbol coverage gap while healthy provider and manual watches still poll", async () => {
  const root = temporary(), data = join(root, "data");
  mkdirSync(join(data, "cache/earnings"), { recursive: true });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ benchmark: "SPY" }));
  for (const symbol of ["SYNTA", "SYNTB"]) writeFileSync(join(data, "cache/earnings", symbol + ".json"), JSON.stringify({ rows: [{ fiscal: "2026Q3", reportDate: "2026-10-19" }] }));
  const script = `
    globalThis.fetch=async()=>{throw Error("Network forbidden")};
    const {join}=await import("node:path");
    const {writeFileSync,readFileSync}=await import("node:fs");
    const {saveResultsNames,resultsNames,runResultsWatch,changeResultsExtra}=await import("./src/results-watch");
    const {recordEarningsConfirmation}=await import("./src/data/earnings");
    const root=join(process.env.DESK_DATA_DIR,"watch"),date="2026-10-19",signal=new AbortController().signal;
    const names=["SYNTA","SYNTB"].map((symbol,i)=>({symbol,company:"Synthetic Company",cik:"090000000"+(i+1),date,timing:"unknown",dateSource:"provider estimate",why:["holding"]}));
    await saveResultsNames(root,date,signal,async()=>({names,warnings:[]}));
    const file=join(root,date,"names.json"),saved=readFileSync(file,"utf8");
    writeFileSync(join(process.env.DESK_DATA_DIR,"cache/earnings/SYNTA.json"),"not JSON");
    recordEarningsConfirmation({symbol:"SYNTB",fiscal:"2026Q2",reportDate:"2026-10-08",reportedEPS:0.4,sourceUrl:"https://issuer.example/results"});
    await changeResultsExtra(root,"SYNTC",date,async()=>({name:"Synthetic Manual",cik:"0900000003"}));
    const reads=[];
    const result=await runResultsWatch({root,now:Date.parse(date+"T15:00:00Z"),signal,lead:"unused",pause:()=>undefined,
      read:async url=>{reads.push(url);return ${JSON.stringify(`<feed>${entry(accession, "1.01", "2026-10-19T10:00:00-04:00")}</feed>`)}},
      irRead:async()=>{throw Error("Unexpected IR read")},send:async()=>{throw Error("Unexpected send")},sendNotice:async()=>{throw Error("Unexpected notice")}});
    const list=await resultsNames(root,date,signal);
    console.log(JSON.stringify({result,reads,list,unchanged:readFileSync(file,"utf8")===saved}));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: join(data, "sources"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.result.errors.some((w: string) => w.includes("SYNTA") && w.includes("cache"))).toBe(true);
  expect(result.list.warnings.some((w: string) => w.includes("SYNTA") && w.includes("cache"))).toBe(true);
  expect(result.reads).toHaveLength(2);
  expect(result.reads.every((url: string) => !url.includes("CIK=0900000001"))).toBe(true);
  expect(result.list.names.map((n: WatchName) => n.symbol)).toEqual(["SYNTB", "SYNTC"]);
  expect(result.unchanged).toBe(true);
});

test("poller falls back to yesterday, reports one error and filters dates against today", async () => {
  const root = temporary(), requests: string[] = [];
  await saveResultsNames(root, "2026-11-01", signal, async () => ({ names: [{ ...name, date: "2026-10-31" }, { ...name, symbol: "SYNTB" }], warnings: [] }));
  await changeResultsExtra(root, "SYNTC", "2026-11-03", async () => ({ name: "Tomorrow", cik: "0900000003" }));
  const result = await runResultsWatch({ root, now, signal, lead: link, read: async url => { requests.push(url); return `<feed>${entry(accession, "1.01")}</feed>`; } });
  expect(result.errors).toEqual(["Today's results list is not built yet; using 2026-11-01's list."]);
  expect(requests.length).toBe(2); expect(requests[1]).toContain("CIK=0900000003");
  expect(existsSync(join(root, name.date, "names.json"))).toBe(false);
});
test("missing today and yesterday without additions makes no requests, including pending preparations", async () => {
  const root = temporary(); let requests = 0;
  await runResultsWatch({ root, now, signal, lead: link, names: async () => [name], read: async url => url.includes("output=atom") ? atom : "No exhibits", send: async () => { throw Error("Must not send"); } });
  const result = await runResultsWatch({ root, now, signal, lead: link, read: async () => { requests++; throw Error("Must not request"); }, send: async () => { throw Error("Must not send"); } });
  expect(result.errors).toEqual(["No results list has been built for 2026-11-02 or 2026-11-01; watching manual additions only."]);
  expect(requests).toBe(0); expect(readResultsWatchState(root).filings[accession]!.preparationFailures).toBe(1);
});
test("issuer dates win over provider estimates with only one calendar request for nearby dates", async () => {
  let calls = 0; const warnings: string[] = [];
  const confirmation = { symbol: "SYNTA", fiscal: "2026Q3", reportDate: "2026-11-03", reportTime: "after market close" as const, sourceUrl: "https://issuer.example/results", recordedAt: "2026-10-15T00:00:00Z" };
  const deps = { confirmations: () => [confirmation], calendar: async () => { calls++; return [{ fiscal: "2026Q3", reportDate: "2026-11-02" }]; } };
  expect((await resolveResultsReport("SYNTA", ["2026-11-02", "2026-11-01", "2026-11-03"], [], warnings, deps))?.date).toBe("2026-11-03"); expect(calls).toBe(0);
  expect(await resolveResultsReport("SYNTA", ["2026-11-02"], [], warnings, deps)).toBeUndefined(); expect(calls).toBe(1);
});
test("open idea membership preserves latest amendments, owner-intent exclusions and benchmark ending windows", () => {
  const idea = (id: string, symbol: string, more: Partial<Idea> = {}) => ({ id, symbol, createdAt: "2026-10-01T14:00:00Z", action: "buy", origin: "desk", horizonDays: 2, ...more }) as Idea;
  const ideas = [idea("a", "OLD"), idea("b", "NEW", { amends: "a", horizonDays: 60 }), idea("c", "INTENT", { action: "hold", origin: "owner", horizonDays: 60 }), idea("d", "ENDING", { horizonDays: 31 })];
  expect([...openIdeaMembership(ideas, "2026-11-02", "2026-10-30").openIdeas]).toEqual(["NEW", "ENDING"]);
  expect([...openIdeaMembership(ideas, "2026-11-02", "2026-11-02").openIdeas]).toEqual(["NEW"]);
});
test("watcher eligibility filters latest heads without breaking cross-source amendments", () => {
  const idea = (id: string, symbol: string, more: Partial<Idea> = {}) => ({ id, symbol, createdAt: "2026-11-01T14:00:00Z", action: "buy", origin: "desk", source: "interactive", horizonDays: 60, ...more }) as Idea;
  const ideas = [idea("a", "OLD", { source: "background" }), idea("b", "NEW", { amends: "a" }),
    idea("c", "DROPPED"), idea("d", "DROPPED", { amends: "c", source: "background" }),
    idea("e", "OWNER", { origin: "owner", source: "background" }), idea("f", "BACKGROUND", { source: "background" }),
    idea("g", "LEGACY", { source: undefined }), idea("h", "INTENT", { origin: "owner", action: "hold" }),
    idea("i", "EXPIRED", { horizonDays: 1 })];
  const result = openIdeaMembership(ideas, "2026-11-03", "2026-11-02", i => i.origin === "owner" || i.source !== "background");
  expect([...result.openIdeas]).toEqual(["NEW", "OWNER", "LEGACY"]);
});

test("bars and results membership drops a cancelled family and retains independent calls", () => {
  const plan: Idea = { id: "plan", symbol: "SYNTA", createdAt: "2026-10-01T14:00:00Z", source: "interactive",
    origin: "owner", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic plan." };
  const amended = { ...plan, id: "amendment", amends: plan.id, exitPrice: 90 };
  const cancelled = { ...plan, id: "withdrawal", amends: amended.id, action: "withdrawn" };
  const separate = { ...plan, id: "separate", symbol: "SYNTB" };
  const result = openIdeaMembership([plan, amended, cancelled, separate], "2026-10-02");
  expect([...result.latestIdeas.keys()]).toEqual([separate.id]);
  expect([...result.openIdeas]).toEqual([separate.symbol]);
});
test("probe reads latest results 8-K beyond 24 hours, saves extracts, never touches delivery state", async () => {
  const root = temporary(), requests: string[] = [];
  const saved = await probeResults("synta", root, signal, { company: async () => ({ cik: name.cik!, name: name.company }), read: source(requests) });
  expect(existsSync(saved.extract)).toBe(true); expect(existsSync(join(root, "state.json"))).toBe(false);
});
test("corrupt retained state stops without polling or overwriting evidence", async () => {
  const root = temporary(); writeFileSync(join(root, "state.json"), '{"version":9,"filings":{}}');
  await expect(runResultsWatch({ root, now, signal, lead: link, names: async () => { throw new Error("Must not request"); } })).rejects.toThrow("Invalid results-watch state");
  expect(readFileSync(join(root, "state.json"), "utf8")).toContain('"version":9');
});
test("corrupt optional notice state stops before any request or notification", async () => {
  for (const extra of [{ sourceNotices: [] }, { irReleases: [] }, { irReleases: { invalid: {} } }]) {
    const root = temporary(), saved = JSON.stringify({ version: 1, filings: {}, ...extra });
    writeFileSync(join(root, "state.json"), saved);
    await expect(runResultsWatch({ root, now, signal, lead: link, names: async () => { throw Error("Must not request"); } })).rejects.toThrow("Invalid results-watch");
    expect(readFileSync(join(root, "state.json"), "utf8")).toBe(saved);
  }
});

test("CLI add/remove/list use isolated synthetic retained data without network or external delivery", async () => {
  const root = temporary(), data = join(root, "data");
  mkdirSync(join(data, "cache/sec"), { recursive: true }); mkdirSync(join(data, "book"), { recursive: true });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ bookDir: "book", omlDir: "sources", benchmark: "SPY" }));
  writeFileSync(join(data, "cache/sec/company_tickers.json"), JSON.stringify({ at: Date.now(), text: JSON.stringify({ "0": { cik_str: 900000001, ticker: "SYNTA", title: "Synthetic Company" } }) }));
  const script = `globalThis.fetch=async()=>{throw Error('Network forbidden')}; Bun.spawn=()=>{throw Error('External delivery forbidden')}; const {resultsWatchMain}=await import('./scripts/results-watch'); const {resultsClock}=await import('./src/results-watch'); const date=resultsClock(Date.now()).date; await resultsWatchMain(['add','synta',date]); await resultsWatchMain(['list','--date',date]); await resultsWatchMain(['remove','SYNTA']);`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, DESK_DATA_DIR: data, OML_DIR: join(data, "sources"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(0); expect(stdout.match(/SYNTA \|/g)?.length).toBe(2);
  expect(readResultsExtra(join(data, "results-watch"))).toEqual({});
  expect(existsSync(join(data, "results-watch", new Date().toLocaleDateString("sv-SE", { timeZone: "America/New_York" }), "names.json"))).toBe(false);
  expect(stdout).toContain("No results list has been built");
});

test("CLI build has its own nonblocking lock, writes a stored list and list never builds", async () => {
  const root = temporary(), data = join(root, "data"), watch = join(data, "results-watch");
  const guard = join(root, "guard.ts"), forbidden = join(root, "forbidden"), guarded = join(root, "guarded");
  mkdirSync(watch, { recursive: true }); mkdirSync(join(data, "book"));
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ bookDir: "book", omlDir: "sources", benchmark: "SPY" }));
  writeFileSync(guard, `import {appendFileSync} from 'node:fs';
    appendFileSync(${JSON.stringify(guarded)}, process.pid+'\\n');
    globalThis.fetch=async()=>{appendFileSync(${JSON.stringify(forbidden)},'fetch');throw Error('Network forbidden')};
    const spawn=Bun.spawn; Bun.spawn=(...args)=>{if(args[0]?.[0]!=='flock'){appendFileSync(${JSON.stringify(forbidden)},'spawn');throw Error('External delivery forbidden')};return spawn(...args)};`);
  const env = { PATH: process.env.PATH!, DESK_DATA_DIR: data, OML_DIR: join(data, "sources"),
    DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0", BUN_OPTIONS: `--preload=${guard}` };
  const cli = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, "scripts/results-watch.ts", ...args], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0); return stdout;
  };
  const withLock = async (file: string, action: () => Promise<void>) => {
    const holder = Bun.spawn(["flock", "-n", file, process.execPath, "-e", "console.log('locked'); await Bun.stdin.text()"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const ready = await holder.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toContain("locked");
      await action();
    } finally { holder.stdin.end(); expect(await holder.exited).toBe(0); }
  };
  await withLock(join(watch, "watch.lock"), async () => {
    expect(await cli(["build", "--date", name.date])).toContain(`Results watch for ${name.date}`);
    expect(JSON.parse(readFileSync(join(watch, name.date, "names.json"), "utf8")).date).toBe(name.date);
  });
  await withLock(join(watch, "build.lock"), async () => {
    expect(await cli(["build", "--date", "2026-11-03"])).toBe("");
    expect(existsSync(join(watch, "2026-11-03", "names.json"))).toBe(false);
    expect(await cli(["list", "--date", "2026-11-03"])).toContain("No results list has been built for 2026-11-03.");
    expect(existsSync(join(watch, "2026-11-03", "names.json"))).toBe(false);
  });
  // The offline guard must also have loaded in flock's re-executed CLI children.
  expect(readFileSync(guarded, "utf8").trim().split("\n").length).toBe(5);
  expect(existsSync(forbidden)).toBe(false);
});

test("CLI confirmations returns cached coverage while the poller lock is held, without spawning or fetching", async () => {
  const root = temporary(), data = join(root, "data"), watch = join(data, "results-watch"), guard = join(root, "guard.ts");
  mkdirSync(watch, { recursive: true }); mkdirSync(join(data, "book"));
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ bookDir: "book", omlDir: "sources", benchmark: "SPY" }));
  writeFileSync(guard, "globalThis.fetch=async()=>{throw Error('Network forbidden')}; Bun.spawn=()=>{throw Error('Subprocess forbidden')};");
  const holder = Bun.spawn(["flock", "-n", join(watch, "watch.lock"), process.execPath, "-e", "console.log('locked'); await Bun.stdin.text()"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    const ready = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("locked");
    const child = Bun.spawn([process.execPath, "scripts/results-watch.ts", "confirmations"], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: join(data, "sources"),
        DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0", BUN_OPTIONS: `--preload=${guard}` }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ cacheOnly: true, missing: [] });
  } finally { holder.stdin.end(); expect(await holder.exited).toBe(0); }
});

test("results notification certifies only an explicit rejection as failed and never retries within the send", async () => {
  let calls = 0;
  expect(await notifyResultsLead(link, "Synthetic results", signal, async (_method, args) => { calls++; expect(args.now).toBe(true); return { ok: false, waiting: false }; })).toBe("failed");
  expect(calls).toBe(1);
  expect(await notifyResultsLead(link, "Synthetic results", signal, async () => { throw new Error("Unknown dispatch outcome"); })).toBe("uncertain");
  expect(await notifyResultsLead("invalid", "Synthetic results", signal, async () => { throw new Error("Must not dispatch"); })).toBe("failed");
});

for (const failure of ["missing exhibits", "unreadable exhibit"] as const) {
  for (const outcome of ["accepted", "uncertain"] as const) test(`three ${failure} preparation failures wake the lead once; ${outcome} is final`, async () => {
    const root = temporary(), requests: string[] = [], sends: Record<string, unknown>[] = [];
    const input = { root, now, signal, lead: link, names: async () => [name],
      read: async (url: string) => {
        requests.push(url);
        if (url.includes("output=atom")) return atom;
        if (url.endsWith("-index.html")) return failure === "missing exhibits" ? "<html>No exhibits yet</html>" : index;
        throw new Error("Synthetic exhibit read failure");
      },
      send: (lead: string, text: string, s: AbortSignal, releaseSaved: boolean) => notifyResultsLead(lead, text, s, async (_method, args) => {
        expect(releaseSaved).toBe(false);
        expect(readResultsWatchState(root).filings[accession]).toMatchObject({ preparationFailures: 3, attempts: 1, status: "uncertain" });
        sends.push(args); return outcome === "accepted" ? { ok: true } : {};
      }, releaseSaved),
    };
    for (let i = 1; i <= 2; i++) {
      await runResultsWatch({ ...input, now: now + (i - 1) * 120000 });
      expect(readResultsWatchState(root).filings[accession]!.preparationFailures).toBe(i);
      expect(sends.length).toBe(0);
    }
    await runResultsWatch({ ...input, now: now + 240000 });
    const requestCount = requests.length;
    await runResultsWatch({ ...input, now: now + 360000 });
    expect(requests.length).toBe(requestCount); expect(sends.length).toBe(1);
    expect(sends[0]!.now).toBe(true);
    expect(sends[0]!.text).toContain("The release could not be saved;");
    expect(sends[0]!.text).not.toContain("The release is saved;");
    expect(sends[0]!.text).toContain(`/090000000126000001/${accession}-index.html`);
    expect(sends[0]!.text).toContain(failure === "missing exhibits"
      ? "The release could not be saved because the filing index has no EX-99 release exhibits yet."
      : "The release could not be saved because the filing index or an exhibit could not be read or saved.");
    expect(readResultsWatchState(root).filings[accession]!.status).toBe(outcome);
  });
}

test("fallback notice retries definite delivery failures five times without further preparations", async () => {
  const root = temporary(), requests: string[] = []; let sends = 0;
  const input = { root, now, signal, lead: link, names: async () => [name],
    read: async (url: string) => { requests.push(url); return url.includes("output=atom") ? atom : "<html>No exhibits yet</html>"; },
    send: async (_lead: string, text: string, _signal: AbortSignal, releaseSaved: boolean) => {
      expect(releaseSaved).toBe(false); expect(text).toContain("The release could not be saved because"); sends++; return "failed" as const;
    } };
  for (let i = 0; i < 9; i++) await runResultsWatch({ ...input, now: now + i * 120000 });
  expect(sends).toBe(5); expect(requests.length).toBe(4);
  expect(readResultsWatchState(root).filings[accession]).toMatchObject({ preparationFailures: 3, attempts: 5, status: "failed" });
  expect(readResultsWatchState(root).filings[accession]!.outcomes.map(o => o.status)).toEqual(Array(5).fill("failed"));
});

test("successful third preparation sends the saved release instead of the failure notice", async () => {
  const root = temporary(); let preparations = 0; const sends: string[] = [];
  const input = { root, now, signal, lead: link, names: async () => [name],
    read: async (url: string) => url.includes("output=atom") ? atom : url.endsWith("-index.html") ? ++preparations < 3 ? "<html>No exhibits yet</html>" : index : release,
    send: async (_lead: string, text: string, _signal: AbortSignal, releaseSaved: boolean) => {
      expect(releaseSaved).toBe(true); sends.push(text); return "accepted" as const;
    } };
  for (let i = 0; i < 4; i++) await runResultsWatch({ ...input, now: now + i * 120000 });
  expect(preparations).toBe(3); expect(sends.length).toBe(1); expect(sends[0]).toContain("Extract:"); expect(sends[0]).not.toContain("could not be saved");
  expect(readResultsWatchState(root).filings[accession]).toMatchObject({ preparationFailures: 2, status: "accepted" });
});

for (const form of ["8-K", "8-K/A"]) test(`a non-results ${form} entry suppresses the domestic filer's 6-K feed`, async () => {
  const requests: string[] = [];
  const result = await runResultsWatch({ root: temporary(), now, signal, lead: link, names: async () => [name],
    read: async (url: string) => { requests.push(url); return `<feed>${entry(accession, "1.01, 9.01", "2026-11-02T16:06:00-05:00", form)}</feed>`; },
    send: async () => { throw new Error("Must not send"); } });
  expect(result.found).toBe(0); expect(requests.length).toBe(1); expect(requests[0]).toContain("type=8-K&");
});

test("an issuer with no 8-K entries still gets the results-day 6-K fallback", async () => {
  const requests: string[] = [], sends: string[] = [];
  const result = await runResultsWatch({ root: temporary(), now, signal, lead: link, names: async () => [name],
    read: async (url: string) => {
      requests.push(url);
      if (url.includes("type=8-K&")) return "<feed></feed>";
      if (url.includes("type=6-K&")) return `<feed>${entry(accession, "", "2026-11-02T16:06:00-05:00", "6-K")}</feed>`;
      return url.endsWith("-index.html") ? index : release;
    },
    send: async (_lead: string, text: string) => { sends.push(text); return "accepted" as const; } });
  expect(result.found).toBe(1); expect(requests.filter(u => u.includes("output=atom")).length).toBe(2);
  expect(sends.length).toBe(1); expect(sends[0]).toContain("6-K on results day; release relevance unverified");
});

const triage = "https://board.example.org/hosts/example-host/codex/22222222-2222-2222-2222-222222222222";
const notHeld: WatchName = { ...name, why: ["plan", "open idea"] };
for (const [label, watched, noticeLink, expected] of [["a holding", { ...name, why: ["plan", "holding"] }, triage, link],
  ["a name added by hand that the calendar did not list", { ...name, why: ["added"] }, triage, link],
  ["a name not held", notHeld, triage, triage], ["a name not held without a notice link", notHeld, undefined, link]] as [string, WatchName, string | undefined, string][])
  test(`the filing notice on ${label} goes to the ${expected === link ? "lead" : "notice link"}`, async () => {
    const links: string[] = [];
    await runResultsWatch({ root: temporary(), now, signal, lead: link, noticeLink, names: async () => [watched], read: source([]),
      send: async (to: string) => { links.push(to); return "accepted" as const; } });
    expect(links).toEqual([expected]);
  });

for (const [label, watched, expected] of [["a holding", ficx, link], ["a name not held", { ...ficx, why: ["open idea"] }, triage]] as [string, WatchName, string][])
  test(`the issuer release notice on ${label} goes to the ${expected === link ? "lead" : "notice link"}`, async () => {
    const sent: { to: string; text: string }[] = [];
    await runResultsWatch({ root: temporary(), now: ficxNow, signal, lead: link, noticeLink: triage, names: async () => [watched], pause: () => undefined,
      read: async () => "<feed></feed>", irRead: async () => ficxArticle(),
      sendNotice: async (to: string, text: string) => { sent.push({ to, text }); return "accepted" as const; } });
    expect(sent).toHaveLength(1); expect(sent[0]!.text).toContain("Fictional Cloud Reports Third Quarter"); expect(sent[0]!.to).toBe(expected);
  });

for (const [label, names, expected] of [["mixed names, one held", [{ ...ficx, why: ["open idea"] }, { ...ficx, symbol: "SYNTB" }], link],
  ["only names not held", [{ ...ficx, why: ["plan"] }, { ...ficx, symbol: "SYNTB", why: ["open idea"] }], triage]] as [string, WatchName[], string][])
  test(`a source problem with ${label} goes to the ${expected === link ? "lead" : "notice link"}`, async () => {
    const links: string[] = [];
    await runResultsWatch({ root: temporary(), now: ficxNow, signal, lead: link, noticeLink: triage, names: async () => [...names],
      pause: () => ({ until: ficxNow + 3600_000 }), irRead: async () => ficxArticle("Fictional Cloud to Report Third Quarter 2026 Financial Results"),
      sendNotice: async (to: string) => { links.push(to); return "accepted" as const; } });
    expect(links).toEqual([expected, expected]);
  });

test("a state file saved before notice routing still parses and its pending filings route by their saved reasons", async () => {
  const root = temporary(), hit = resultsHit(parsed(), name.date, now, new Set())!, other = "0900000001-26-000003";
  const { why: _why, ...withoutWhy } = { ...name, symbol: "SYNTB" };
  const pending = (n: unknown, filing: typeof hit) => ({ name: n, filing, preparationFailures: 3, attempts: 1, status: "failed", outcomes: [{ at: new Date(now).toISOString(), status: "failed" }] });
  writeFileSync(join(root, "state.json"), JSON.stringify({ version: 1, filings: { [accession]: pending(name, hit), [other]: pending(withoutWhy, { ...hit, accession: other }) } }));
  const sent: string[] = [];
  const result = await runResultsWatch({ root, now, signal, lead: link, noticeLink: triage, names: async () => [],
    send: async (to: string, text: string) => { sent.push(`${to} ${text.includes("(SYNTB)") ? "other" : "held"}`); return "accepted" as const; } });
  expect(result.errors).toEqual([]);
  expect(sent.sort()).toEqual([`${link} held`, `${triage} other`].sort());
});

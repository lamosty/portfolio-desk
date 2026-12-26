import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatOfficialNewsNotice,
  OFFICIAL_NEWS_STATE,
  OFFICIAL_NEWS_STATUS,
  OFFICIAL_SEC_FORMS,
  parseSecSubmissions,
  readOfficialNewsState,
  runOfficialNewsWatch,
  savedOfficialNewsReader,
  type Delivery,
  type OfficialFiling,
  type OfficialNewsItem,
  type OfficialNewsReader,
  type OfficialRelease,
} from "../src/official-news-watch";
import { officialNewsWatchMain, parseOfficialNewsArgs } from "../scripts/official-news-watch";

const TZ = "Europe/Berlin";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "official-news-watch-"));
    try { await fn(dir); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

test("watched SEC forms include all required filing types and candidate forms", () => {
  for (const form of [
    "8-K", "8-K/A", "6-K", "6-K/A",
    "S-3", "S-3/A", "S-3ASR",
    "424B1", "424B2", "424B3", "424B4", "424B5", "424B6", "424B7",
    "4", "4/A", "NT 10-K", "NT 10-Q",
    "S-4", "S-4/A", "425", "DEFM14A", "10-12B", "10-12B/A",
  ]) {
    expect(OFFICIAL_SEC_FORMS).toContain(form);
  }
  expect(OFFICIAL_SEC_FORMS).not.toContain("10-Q");
  expect(OFFICIAL_SEC_FORMS).not.toContain("144");
});

test("first run seeds items older than 24h quietly, sends items within 24h in one message, skips funds and bitcoin, and writes mode 600 state", withTempDir(async root => {
  const sent: string[] = [];
  const filings: OfficialFiling[] = [
    { form: "8-K", filed: "2026-11-12", accession: "0000000001-26-000001", doc: "old.htm", items: ["8.01"], acceptedAt: "2026-11-12T21:00:00.000Z" },
    { form: "8-K", filed: "2026-11-17", accession: "0000000001-26-000002", doc: "fresh.htm", items: ["5.03", "5.05", "5.07"], acceptedAt: "2026-11-17T21:37:40.000Z" },
    { form: "4", filed: "2026-11-17", accession: "0000000001-26-000003", doc: "xslF345X06/f4a.xml", acceptedAt: "2026-11-17T21:05:00.000Z" },
    { form: "4/A", filed: "2026-11-17", accession: "0000000001-26-000004", doc: "xslF345X06/f4b.xml", acceptedAt: "2026-11-17T21:45:00.000Z" },
    { form: "10-Q", filed: "2026-11-17", accession: "0000000001-26-000005", doc: "q.htm", acceptedAt: "2026-11-17T21:10:00.000Z" },
  ];
  const releases: OfficialRelease[] = [
    { title: "Fictex Old Release", link: "https://ir.ficx.example/news/old", publishedAt: "2026-11-13T14:00:00.000Z" },
    { title: "Fictex Undated Archive", link: "https://ir.ficx.example/news/undated", publishedAt: null },
    { title: "Fictex Names a New Finance Chief", link: "https://ir.ficx.example/news/finance-chief?utm_source=rss", publishedAt: "2026-11-17T21:12:00.000Z" },
  ];
  const reader: OfficialNewsReader = {
    company: async s => (s === "FICX" ? { cik: "0000000001", name: "FICTEX CORP" } : undefined),
    filings: async () => filings,
    releases: async s => (s === "FICX" ? releases : undefined),
  };

  const result = await runOfficialNewsWatch({
    root,
    asOf: "2026-11-17T22:00:00.000Z",
    signal: new AbortController().signal,
    timeZone: TZ,
    holdings: ["FICX", "SPY", "QQQ", "BTC", "BTC-USD"],
    reader,
    send: async text => { sent.push(text); return "accepted"; },
  });

  expect(result.holdings).toEqual(["FICX"]);
  expect(result.seededQuietly).toBe(3); // old 8-K, old release, undated release
  expect(result.newItems).toBe(4); // fresh 8-K, fresh release, two Form 4s
  expect(result.sentItems).toBe(4);
  expect(result.delivery).toBe("accepted");
  expect(sent.length).toBe(1);

  const lines = sent[0]!.split("\n");
  expect(lines.length).toBe(3); // 8-K, company release, grouped Form 4 line
  expect(lines[0]).toContain("Fictex Corp (FICX): Form 8-K (items 5.03 (Amendments to Articles of Incorporation or Bylaws), 5.05 (Amendments or Waiver of Code of Ethics), 5.07 (Submission of Matters to a Vote of Security Holders)), 2026-11-17 22:37 CET");
  expect(lines[0]).toContain("https://www.sec.gov/Archives/edgar/data/1/000000000126000002/fresh.htm");
  expect(lines[1]).toContain('Fictex Corp (FICX): company release, 2026-11-17 22:12 CET — "Fictex Names a New Finance Chief"');
  expect(lines[2]).toContain("Fictex Corp (FICX): 2 Form 4 filings (incl. 1 Form 4/A), latest 2026-11-17 22:45 CET");
  expect(lines[2]).toContain("f4b.xml | ");
  expect(lines[2]).toContain("f4a.xml");

  expect(statSync(join(root, OFFICIAL_NEWS_STATE)).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, OFFICIAL_NEWS_STATUS)).mode & 0o777).toBe(0o600);

  // Second run with nothing new sends no message.
  const second = await runOfficialNewsWatch({
    root,
    asOf: "2026-11-17T23:00:00.000Z",
    signal: new AbortController().signal,
    timeZone: TZ,
    holdings: ["FICX"],
    reader,
    send: async text => { sent.push(text); return "accepted"; },
  });
  expect(second.newItems).toBe(0);
  expect(second.delivery).toBe("none");
  expect(sent.length).toBe(1);
}));

test("failed or uncertain send leaves items unseen and retries on the next run even past 24 hours", withTempDir(async root => {
  const filings: OfficialFiling[] = [
    { form: "8-K", filed: "2026-11-12", accession: "0000000001-26-000010", doc: "old.htm", items: ["8.01"], acceptedAt: "2026-11-12T20:00:00.000Z" },
    { form: "NT 10-Q", filed: "2026-11-17", accession: "0000000001-26-000011", doc: "nt10q.htm", acceptedAt: "2026-11-17T21:00:00.000Z" },
  ];
  const reader: OfficialNewsReader = {
    company: async () => ({ cik: "0000000001", name: "FICTEX CORP" }),
    filings: async () => filings,
  };

  let nextDelivery: Delivery = "failed";
  const attempts: string[] = [];
  const run = (asOf: string) => runOfficialNewsWatch({
    root,
    asOf,
    signal: new AbortController().signal,
    timeZone: TZ,
    holdings: ["FICX"],
    isSkipped: () => false,
    reader,
    send: async text => { attempts.push(text); return nextDelivery; },
  });

  const r1 = await run("2026-11-17T22:00:00.000Z");
  expect(r1.delivery).toBe("failed");
  expect(r1.sentItems).toBe(0);
  expect(r1.seededQuietly).toBe(1);
  expect(r1.errors[0]).toContain("left unseen for retry");
  const state1 = readOfficialNewsState(root);
  expect(state1.seen["0000000001-26-000010"]).toBeDefined(); // old item seeded quietly
  expect(state1.seen["0000000001-26-000011"]).toBeUndefined(); // failed item stays unseen

  // Uncertain delivery also retries.
  nextDelivery = "uncertain";
  const r2 = await run("2026-11-17T23:00:00.000Z");
  expect(r2.delivery).toBe("uncertain");
  expect(r2.newItems).toBe(1);
  expect(readOfficialNewsState(root).seen["0000000001-26-000011"]).toBeUndefined();

  // Accepted 26 hours later still delivers the pending filing without re-sending the old backlog.
  nextDelivery = "accepted";
  const r3 = await run("2026-11-19T00:00:00.000Z");
  expect(r3.delivery).toBe("accepted");
  expect(r3.newItems).toBe(1);
  expect(r3.sentItems).toBe(1);
  expect(r3.text).toContain("Form NT 10-Q (late quarterly report)");
  expect(readOfficialNewsState(root).seen["0000000001-26-000011"]).toBeDefined();
  expect(attempts.length).toBe(3);

  // Subsequent run sends nothing.
  const r4 = await run("2026-11-19T01:00:00.000Z");
  expect(r4.delivery).toBe("none");
  expect(attempts.length).toBe(3);
}));

test("newly entered holdings seed backlog quietly and sold holdings drop out automatically", withTempDir(async root => {
  const bySymbol: Record<string, OfficialFiling[]> = {
    FICX: [{ form: "8-K", filed: "2026-11-12", accession: "0000000001-26-000020", doc: "a.htm", items: ["8.01"], acceptedAt: "2026-11-12T18:00:00.000Z" }],
    NMBR: [
      { form: "S-3", filed: "2026-11-13", accession: "0000000002-26-000001", doc: "s3.htm", acceptedAt: "2026-11-13T18:00:00.000Z" },
      { form: "6-K", filed: "2026-11-18", accession: "0000000002-26-000002", doc: "6k.htm", acceptedAt: "2026-11-18T11:00:00.000Z" },
    ],
  };
  const reader: OfficialNewsReader = {
    company: async s => s === "FICX" ? { cik: "0000000001", name: "Fictex" } : s === "NMBR" ? { cik: "0000000002", name: "Nimbra" } : undefined,
    filings: async cik => cik === "0000000001" ? bySymbol.FICX! : bySymbol.NMBR!,
  };

  // Run 1: only FICX held.
  const sent: string[] = [];
  const r1 = await runOfficialNewsWatch({
    root, asOf: "2026-11-17T12:00:00.000Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FICX"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(r1.delivery).toBe("none");

  // Run 2: FICX sold, NMBR enters with one old S-3 (>24h) and one fresh 6-K (<24h).
  const r2 = await runOfficialNewsWatch({
    root, asOf: "2026-11-18T12:00:00.000Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["NMBR"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(r2.holdings).toEqual(["NMBR"]);
  expect(r2.seededQuietly).toBe(1);
  expect(r2.sentItems).toBe(1);
  expect(sent[0]).toContain("Nimbra (NMBR): Form 6-K");
  expect(sent[0]).not.toContain("S-3");
  expect(Object.keys(readOfficialNewsState(root).seeded)).toEqual(["NMBR"]);
}));

test("dry-run prints what it would send without writing state or sending; --as-of replay catches filings at the exact hour", withTempDir(async root => {
  const submissionsFile = join(root, "submissions-FICX.json");
  const rssFile = join(root, "ir-FICX.xml");
  writeFileSync(submissionsFile, JSON.stringify({
    cik: "0000000001",
    name: "Fictex Corp",
    filings: {
      recent: {
        form: ["8-K", "4", "4"],
        filingDate: ["2026-11-17", "2026-11-14", "2026-11-06"],
        acceptanceDateTime: ["2026-11-17T21:37:40.000Z", "2026-11-14T20:15:00.000Z", "2026-11-06T20:41:05.000Z"],
        accessionNumber: ["0000000001-26-000100", "0000000001-26-000099", "0000000001-26-000098"],
        items: ["5.03,5.05,5.07", "", ""],
        primaryDocument: ["f8k.htm", "xslF345X06/f4-recent.xml", "xslF345X06/f4-old.xml"],
      },
    },
  }));
  writeFileSync(rssFile, `<rss version="2.0"><channel><title>Fictex</title>
    <item><title>Fictex Opens a Second Plant</title><link>https://ir.ficx.example/news/second-plant</link><pubDate>Tue, 17 Nov 2026 21:18:00 +0000</pubDate></item>
  </channel></rss>`);

  const reader = savedOfficialNewsReader([{
    symbol: "FICX",
    cik: "0000000001",
    name: "Fictex Corp",
    submissionsFile,
    ir: { source: { url: "https://ir.ficx.example/rss.xml", format: "rss", releasePath: "/news/" }, bodyFile: rssFile },
  }]);

  // Verify parser keeps acceptanceDateTime and items.
  const parsed = parseSecSubmissions(JSON.stringify(JSON.parse(await Bun.file(submissionsFile).text())), "2026-11-03", OFFICIAL_SEC_FORMS);
  expect(parsed[0]).toMatchObject({ form: "8-K", acceptedAt: "2026-11-17T21:37:40.000Z", items: ["5.03", "5.05", "5.07"] });

  // Dry-run at 23:00 CET prints the message and writes nothing.
  const out: string[] = [], errs: string[] = [], sent: string[] = [];
  const dry = await officialNewsWatchMain(["--dry-run", "--as-of", "2026-11-17T22:00:00Z"], {
    root, timeZone: TZ, holdings: ["FICX"], isSkipped: () => false, reader,
    send: async t => { sent.push(t); return "accepted"; },
    print: line => out.push(line), printError: line => errs.push(line),
  });
  expect(dry.code).toBe(0);
  expect(sent.length).toBe(0);
  expect(existsSync(join(root, OFFICIAL_NEWS_STATE))).toBe(false);
  expect(existsSync(join(root, OFFICIAL_NEWS_STATUS))).toBe(false);
  expect(JSON.parse(out[0]!).text).toContain("2026-11-17 22:37 CET");
  expect(JSON.parse(out[0]!).text).toContain("2026-11-17 22:18 CET");

  // Hourly live replay: 22:00 CET sees nothing yet (only old Nov 6 Form 4 seeded quietly).
  const h22 = await officialNewsWatchMain(["--as-of", "2026-11-17T21:00:00Z"], {
    root, timeZone: TZ, holdings: ["FICX"], isSkipped: () => false, reader,
    send: async t => { sent.push(t); return "accepted"; },
    print: () => {}, printError: () => {},
  });
  expect(h22.result?.delivery).toBe("none");
  expect(h22.result?.seededQuietly).toBe(1);

  // 23:00 CET catches both the 22:18 CET release and 22:37 CET 8-K in one message.
  const h23 = await officialNewsWatchMain(["--as-of", "2026-11-17T22:00:00Z"], {
    root, timeZone: TZ, holdings: ["FICX"], isSkipped: () => false, reader,
    send: async t => { sent.push(t); return "accepted"; },
    print: () => {}, printError: () => {},
  });
  expect(h23.result?.delivery).toBe("accepted");
  expect(h23.result?.sentItems).toBe(2);
  expect(sent.length).toBe(1);

  // 00:00 CET next hour sees nothing new.
  const h00 = await officialNewsWatchMain(["--as-of", "2026-11-17T23:00:00Z"], {
    root, timeZone: TZ, holdings: ["FICX"], isSkipped: () => false, reader,
    send: async t => { sent.push(t); return "accepted"; },
    print: () => {}, printError: () => {},
  });
  expect(h00.result?.delivery).toBe("none");
  expect(sent.length).toBe(1);

  // Invalid CLI flags return code 2.
  expect(() => parseOfficialNewsArgs(["--as-of", "2026-11-17"])).toThrow();
  const bad = await officialNewsWatchMain(["--unknown"], { print: () => {}, printError: line => errs.push(line) });
  expect(bad.code).toBe(2);
}));

test("notice formatting respects the 3500-char ceiling and defers overflow items to the next run", withTempDir(async root => {
  const many: OfficialNewsItem[] = Array.from({ length: 30 }, (_, i) => ({
    kind: "release",
    key: `https://ir.ficx.example/news/release-${i}`,
    symbol: "FICX",
    company: "Fictex Corp",
    title: `Fictex Announces Milestone Update Number ${i} Covering Quarterly Operations and Supply Chain Expansion`,
    at: new Date(Date.parse("2026-11-17T20:00:00Z") + i * 60_000).toISOString(),
    url: `https://ir.ficx.example/news/release-${i}`,
  }));
  const formatted = formatOfficialNewsNotice(many, TZ, 3500);
  expect(formatted.text.length).toBeLessThanOrEqual(3500);
  expect(formatted.includedKeys.length).toBeGreaterThan(0);
  expect(formatted.includedKeys.length + formatted.deferredCount).toBe(30);
  expect(formatted.text).toContain(`(+${formatted.deferredCount} more queued for the next run)`);

  // End-to-end: overflow items go out on the next run.
  const reader: OfficialNewsReader = {
    company: async () => ({ cik: "0000000001", name: "Fictex Corp" }),
    filings: async () => [],
    releases: async () => many.map(m => ({ title: m.kind === "release" ? m.title : "", link: m.url, publishedAt: m.at })),
  };
  const sent: string[] = [];
  const r1 = await runOfficialNewsWatch({
    root, asOf: "2026-11-17T22:00:00Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FICX"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(r1.deferredItems).toBeGreaterThan(0);
  expect(r1.text.length).toBeLessThanOrEqual(3500);

  const r2 = await runOfficialNewsWatch({
    root, asOf: "2026-11-17T23:00:00Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FICX"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(r2.sentItems).toBe(r1.deferredItems);
  expect(r2.deferredItems).toBe(0);
  expect(sent.length).toBe(2);
}));

test("fault isolation: a failing IR feed or failing holding never blocks the rest", withTempDir(async root => {
  const reader: OfficialNewsReader = {
    company: async s => {
      if (s === "FAIL") throw new Error("lookup failed");
      return { cik: "0000000001", name: "Fictex Corp" };
    },
    filings: async () => [
      { form: "424B5", filed: "2026-11-17", accession: "0000000001-26-000055", doc: "p.htm", acceptedAt: "2026-11-17T21:10:00.000Z" },
    ],
    releases: async () => { throw new Error("IR listing unavailable."); },
  };
  const sent: string[] = [];
  const r = await runOfficialNewsWatch({
    root, asOf: "2026-11-17T22:00:00Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FAIL", "FICX"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(r.delivery).toBe("accepted");
  expect(r.sentItems).toBe(1);
  expect(sent[0]).toContain("Form 424B5");
  expect(r.errors.length).toBe(3); // FAIL SEC lookup, FAIL IR, FICX IR
}));

test("slow-publishing IR releases stay marked seen across 90-day retention while still in the feed", withTempDir(async root => {
  const oldRelease: OfficialRelease = { title: "Annual Note", link: "https://ir.ficx.example/news/annual", publishedAt: "2026-01-05T12:00:00.000Z" };
  const reader: OfficialNewsReader = {
    company: async () => ({ cik: "0000000001", name: "Fictex Corp" }),
    filings: async () => [],
    releases: async () => [oldRelease],
  };
  const sent: string[] = [];
  const run = (asOf: string) => runOfficialNewsWatch({
    root, asOf, signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FICX"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });

  await run("2026-06-01T12:00:00Z"); // seeds quietly
  await run("2026-08-15T12:00:00Z"); // refreshes seen timestamp while still present
  const later = await run("2026-10-01T12:00:00Z"); // >90 days after first seed, <90 days after refresh
  expect(later.delivery).toBe("none");
  expect(sent.length).toBe(0);
}));

test("dual-class tickers sharing a CIK fetch SEC once and emit one line; Form 4 links cap cleanly", withTempDir(async root => {
  let filingCalls = 0;
  const form4s: OfficialFiling[] = Array.from({ length: 7 }, (_, i) => ({
    form: "4",
    filed: "2026-11-17",
    accession: `0000000001-26-00020${i}`,
    doc: `xslF345X06/f4-${i}.xml`,
    acceptedAt: new Date(Date.parse("2026-11-17T20:00:00Z") + i * 60_000).toISOString(),
  }));
  const reader: OfficialNewsReader = {
    company: async () => ({ cik: "0000000001", name: "Fictex Corp" }),
    filings: async () => { filingCalls++; return form4s; },
  };
  const sent: string[] = [];
  const r = await runOfficialNewsWatch({
    root, asOf: "2026-11-17T22:00:00Z", signal: new AbortController().signal, timeZone: TZ,
    holdings: ["FICXA", "FICXB"], isSkipped: () => false, reader, send: async t => { sent.push(t); return "accepted"; },
  });
  expect(filingCalls).toBe(1);
  expect(r.sentItems).toBe(7);
  expect(sent.length).toBe(1);
  expect(sent[0]).toContain("7 Form 4 filings");
  expect(sent[0]).toContain("(+2 more)");
}));

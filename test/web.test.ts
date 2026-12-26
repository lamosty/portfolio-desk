import { expect, test } from "bun:test";

async function probe(mode: string) {
  const child = Bun.spawn(["bun", "run", "test/fixtures/web-probe.ts", mode], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0);
  if (errors) throw new Error(errors);
  return JSON.parse(output);
}
test("web privacy boundaries reject public binds and foreign Hosts and redact note credentials", async () => {
  expect(await probe("privacy")).toEqual({ nonLoopbackRejected: true, foreignHost: 403, leaked: false });
});
test("demo cannot reuse an initialized private config or appear as a private installation", async () => {
  expect(await probe("preloaded")).toEqual({ rejected: true, privateIntact: true });
  expect(await probe("reverse")).toEqual({ rejected: true, privateIntact: true });
});
test("every demo HTML route labels its synthetic data in the header and normal pages do not", async () => {
  for (const mode of ["banner-demo", "banner-normal"]) {
    const demo = mode === "banner-demo";
    expect(await probe(mode)).toEqual({ pages: Array.from({ length: 7 }, () => ({ status: 200, banner: demo, inHeader: demo })), externalRequests: 0 });
  }
});
test("HTTP reads do not persist grades or caches, while normal MCP calls still do", async () => {
  expect(await probe("readonly")).toEqual({ unchanged: true, mcpStillRetainsGrades: true, externalRequests: 0 });
});
test("rendered panels preserve missing coverage and old dates, reject unsafe links and detect refresh failures", async () => {
  expect(await probe("ui")).toEqual({ unsafeLink: false, earningsGapShown: true, falseNoEarnings: false, staleBarYearShown: true,
    unknownFlowsShown: true, falseNoFlows: false, configuredComparatorsShown: true, symbolRendered: true, refreshFailureDetected: true, refreshSuccess: true });
});
test("all six demo panels expose the same MCP calculations, synthetic account and model history", async () => {
  const r = await probe("panels");
  expect(r).toEqual({ statuses: [200, 200, 200, 200, 200, 200], demo: true, isolated: true, leaked: false,
    holdings: 6, wealth: 15.29, wealthPoints: 290, ideas: 13, models: ["Claude / demo model", "Codex / demo model", "Codex / fictional demo", "Gemini / demo model"], sameGrades: true,
    alertCount: 1, firstNote: "Fictional demand update", marketRows: 22, macroRows: 16, clusters: 4, events: 4,
    optionsRows: 4, barCount: 400, quarters: 8, terms: 3, sameSymbol: true, externalRequests: 0, credits: 0, stateWritten: false });
});
test("expired permitted caches remain dated, FRED is unavailable and GET never refreshes providers", async () => {
  expect(await probe("expired")).toEqual({ quoteTime: "2026-09-30T19:59:00.000Z", nextEPS: 1.45, quarters: 8, macroRowsMissing: 16,
    cryptoAssets: 2, shortStatus: "reported", shortShares: 1200000, retainedFetchTime: "2000-01-01T00:00:00Z", externalRequests: 0, credits: 0 });
});
test("explicit refresh has a zero-cost demo preview and rejects writes, cross-origin spending and basket arguments", async () => {
  expect(await probe("refresh")).toEqual({ previewCredits: [0, 0, 0, 0, 0], post: 200, postAccess: "cached", badOrigin: 403, form: 403,
    mutation: 405, invalid: 400, unknown: 404, injected: 400, externalRequests: 0 });
});
test("writes from another site's page are refused at the entry, while the own origin, no origin and reads pass", async () => {
  expect(await probe("origin")).toEqual({ own: 200, foreign: 403, foreignError: "Writes need this site's own origin", none: 200, nullOrigin: 403,
    otherWrite: 403, ownWrite: 405, foreignRead: 200, externalRequests: 0 });
});
test("cache-only and symbol-scoped refresh boundaries preserve normal MCP budget rejection", async () => {
  const r = await probe("boundary");
  expect(r.missing).toBe("MarketData: no cached coverage; page reads do not refresh providers.");
  expect(r.cross).toBe("MarketData refresh is restricted to the requested symbol.");
  expect(r.normal).toBe("Desk MarketData.app budget used (0/0 credits in 24h, counting requests in flight). Use cached/EOD data or raise marketdata.dailyBudget in private desk.config.json.");
  expect(r.ordinaryScope).toBe(r.normal);
  expect(r.supporting).toBe(r.normal);
  expect(r.externalRequests).toBe(0);
  expect(r.previewCredits).toBe(0);
});
test("demo generation refuses an occupied directory and static serving cannot escape web", async () => {
  const r = await probe("generator");
  expect(r).toMatchObject({ refused: true, privateIntact: true, staticStatus: 200, traversal: 404 });
  expect(r.staticSize).toBeGreaterThan(0);
});

test("a page and preview spend zero, an explicit per-symbol POST spends one and respects the desk budget", async () => {
  expect(await probe("paid")).toEqual({ initiallyUnavailable: true, previewCredits: 1, before: 0, postStatus: 200, price: 123,
    sameCachedPrice: 123, rejected: true, externalRequests: 1, used: 1 });
});


test("open ideas expose recorded model and thesis beyond the recent-record window", async () => {
  expect(await probe("open-fields")).toEqual({ status: 200,
    older: { model: "Fixture / older model", thesis: "Synthetic older open thesis." },
    unknown: { model: null, thesis: "Synthetic unknown model thesis." }, outsideRecent: true, externalRequests: 0 });
});

test("market tape returns exactly the last 30 dated local closes, preserving short and absent coverage", async () => {
  const r = await probe("closes");
  expect(r.status).toBe(200);
  expect(r.spy).toEqual([
    { date: "2026-09-01", close: 102 },
    { date: "2026-09-02", close: 103 },
    { date: "2026-09-03", close: 104 },
    { date: "2026-09-04", close: 105 },
    { date: "2026-09-05", close: 106 },
    { date: "2026-09-06", close: 107 },
    { date: "2026-09-07", close: 108 },
    { date: "2026-09-08", close: 109 },
    { date: "2026-09-09", close: 110 },
    { date: "2026-09-10", close: 111 },
    { date: "2026-09-11", close: 112 },
    { date: "2026-09-12", close: 113 },
    { date: "2026-09-13", close: 114 },
    { date: "2026-09-14", close: 115 },
    { date: "2026-09-15", close: 116 },
    { date: "2026-09-16", close: 117 },
    { date: "2026-09-17", close: 118 },
    { date: "2026-09-18", close: 119 },
    { date: "2026-09-19", close: 120 },
    { date: "2026-09-20", close: 121 },
    { date: "2026-09-21", close: 122 },
    { date: "2026-09-22", close: 123 },
    { date: "2026-09-23", close: 124 },
    { date: "2026-09-24", close: 125 },
    { date: "2026-09-25", close: 126 },
    { date: "2026-09-26", close: 127 },
    { date: "2026-09-27", close: 128 },
    { date: "2026-09-28", close: 129 },
    { date: "2026-09-29", close: 130 },
    { date: "2026-09-30", close: 131 },
  ]);
  expect(r.iwm).toEqual([{ date: "2026-09-27", close: 10 }, { date: "2026-09-28", close: 11 }, { date: "2026-09-29", close: 12 }, { date: "2026-09-30", close: 13 }]);
  expect(r.qqq).toEqual([]);
  expect(r.qqqMissing).toBe(true);
  expect(r.externalRequests).toBe(0);
});

test("jobs HTTP route is bounded, read-only and distinguishes recorded exits from missing metadata", async () => {
  expect(await probe("jobs")).toEqual({ status: 200, mutation: 405, total: 55, returned: 50, omitted: 5, unchanged: true, externalRequests: 0,
    first: [
      { job: "proof", start: "2026-10-01T10:00:00Z", startBasis: "logged", end: "2026-10-01T10:02:00Z", engine: "Fixture", model: "model-one", outcome: "ok", exitCode: 0, marketDataCredits: 7 },
      { job: "proof", start: "2026-09-30T10:00:00Z", startBasis: "logged", end: "2026-09-30T10:02:00Z", engine: "Fixture", model: "model-one", outcome: "failed", exitCode: 1, marketDataCredits: null },
      { job: "proof", start: "2026-09-29T10:00:00Z", startBasis: "logged", end: "2026-09-29T10:02:00Z", engine: "Fixture", model: "model-one", outcome: "alert", exitCode: 3, marketDataCredits: null },
      { job: "proof", start: "2026-09-28T10:00:00Z", startBasis: "logged", end: "2026-09-28T10:02:00Z", engine: "Fixture", model: "model-one", outcome: "timeout", exitCode: 124, marketDataCredits: null },
      { job: "legacy", start: "2026-09-27T10:00:00Z", startBasis: "filename (UTC, minute precision)", end: null, engine: "Codex", model: "fixture-model", outcome: "unknown", exitCode: null, marketDataCredits: null },
      { job: "proof", start: "2026-09-26T10:00:00Z", startBasis: "filename (UTC, minute precision)", end: null, engine: null, model: null, outcome: "alert", exitCode: null, marketDataCredits: null },
    ] });
});

test("Today renders HTTP data as bounded tables and expandable note previews with full evidence retained", async () => {
  expect(await probe("ui-length")).toEqual({ expandableNote: true, fullNoteRetained: true, firstLinesShown: true,
    boundedTable: true, showAllCount: true, sparklineWired: true, jobsPlaceholder: false, externalRequests: 0 });
});


test("overview normalizes compact Flex account dates to ISO at the HTTP boundary", async () => {
  expect(await probe("compact-date")).toEqual({ status: 200, asOf: "2026-09-29", externalRequests: 0 });
});

const followup = { headline: "Wait below 10.50 after earnings.", btcChange: true, cachedAge: true, priceWithoutChange: true,
  missingCrypto: false, missingCryptoNames: true, currentAlert: false, oldAlertCurrent: false, sameTimeCurrent: false,
  earlierRetained: true, externalRequests: 0 };

test("Today uses the first bold report line or complete first sentence, preserving decimal prices", async () => {
  expect(await probe("ui-followup-bold")).toEqual({ ...followup, headline: "Wait for the pullback." });
  expect(await probe("ui-followup-plain")).toEqual(followup);
});

test("Today displays expired cached crypto with its observation age and actual 1d field", async () => {
  expect(await probe("ui-followup-crypto")).toEqual(followup);
});

test("Today shows one plain unavailable label instead of crypto names with missing prices", async () => {
  expect(await probe("ui-followup-crypto-missing")).toEqual({ ...followup, btcChange: false, cachedAge: false,
    priceWithoutChange: false, missingCrypto: true, missingCryptoNames: false });
});

test("only alerts newer than the morning report are current; earlier and equal-time alerts remain accessible", async () => {
  expect(await probe("ui-followup-alerts")).toEqual({ ...followup, currentAlert: true });
});


const polishPreview = { status: 200, bodyIntact: true,
  links: ["https://example.org/reports/synthetic-company-guidance"],
  cells: ["Alpha", "2.3%", "90 days", "Beta", "1.2%", "30 days"], bold: ["a complete conclusion"], fullEvidence: true, externalRequests: 0 };

test("HTTP note bodies render as whole preview blocks with intact links, bold and complete tables", async () => {
  expect(await probe("ui-polish-preview")).toEqual(polishPreview);
});

test("HTTP note tables keep seven complete columns with labelled phone cells and intact links", async () => {
  expect(await probe("ui-polish-table")).toEqual({ status: 200, bodyIntact: true,
    headers: ["Idea", "Action", "Size", "Entry", "Exit", "Horizon", "Why &amp; timing"],
    scopes: ["col", "col", "col", "col", "col", "col", "col"],
    labels: ["Idea", "Action", "Size", "Entry", "Exit", "Horizon", "Why &amp; timing",
      "Idea", "Action", "Size", "Entry", "Exit", "Horizon", "Why &amp; timing"],
    values: ["Alpha", "Wait", "2.3%", "10–12", "9", "90 days", "Better evidence", "before buying.",
      "Beta", "Hold", "—", "—", "8", "30 days", "Review after results."],
    links: ["https://example.org/alpha"], externalRequests: 0 });
});

test("HTTP note metadata takes precedence over title conventions and links ideas with legacy fallback", async () => {
  expect(await probe("ui-polish-meta")).toEqual({ ...polishPreview,
    metadata: { model: "Codex / fixture-model", job: "premarket", ideaIds: ["demo-6", "older-unlisted"] },
    header: true, legacy: true, reportRecognized: true, reportDatedToday: true, linkedIdea: true, ideaRow: true });
});

for (const mode of ["ui-polish-meta-old", "ui-polish-meta-early"]) test(`${mode}: undated report freshness uses its New York creation date`, async () => {
  const r = await probe(mode);
  expect(r.reportRecognized).toBe(true);
  expect(r.reportDatedToday).toBe(false);
});


const orderedNotes = { status: 200, unchanged: true, externalRequests: 0, credits: 0 };

test("notes HTTP route gives past, equal-time and undated alerts no priority over newer reports", async () => {
  expect(await probe("alert-order-past")).toEqual({ ...orderedNotes, alerts: 3, titles: [
    "Pre-market 2099-01-01 · postclose context", "Newest research", "Morning decision",
    "Alert: Same-time observation", "ALERT: Previously flagged", "Alert: Missing timestamp",
  ] });
});

test("notes HTTP route promotes only newer alerts, newest first, using job metadata and source aliases", async () => {
  expect(await probe("alert-order-current")).toEqual({ ...orderedNotes, alerts: 5, titles: [
    "ALERT: Newer trigger", "New filing", "Pre-market 2099-01-01 · postclose context", "Newest research",
    "Morning decision", "Alert: Same-time observation", "ALERT: Previously flagged", "Alert: Missing timestamp",
  ] });
});

test("notes HTTP route cannot promote the latest morning report as its own alert", async () => {
  expect(await probe("alert-order-self")).toEqual({ ...orderedNotes, alerts: 4, titles: [
    "Pre-market 2099-01-01 · postclose context", "Newest research", "ALERT: Pre-market 2026-10-01",
    "Alert: Same-time observation", "ALERT: Previously flagged", "Alert: Missing timestamp",
  ] });
});

test("without a morning report, notes HTTP route retains alert priority with explicit newest-first ordering", async () => {
  expect(await probe("alert-order-no-report")).toEqual({ ...orderedNotes, alerts: 2, titles: [
    "ALERT: Alpha older title", "ALERT: Zulu newer title", "Newest research", "Older research",
  ] });
});

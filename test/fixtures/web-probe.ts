import { withPoliteHttp } from "../../src/data/polite-http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync, unlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
import { startWebServer } from "../../src/web/server";
import { withCachedData, withSymbolRefresh } from "../../src/data/access";

const mode = process.argv[2] ?? "";
const NativeDate = Date;
const clock = Date.parse("2026-10-01T14:00:00Z");
const FixtureDate = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [clock]), get: (target, key) => key === "now" ? () => clock : Reflect.get(target, key) });
globalThis.Date = FixtureDate;
const privateDir = mkdtempSync(join(tmpdir(), "desk-web-private-"));
let pacingElapsed = 0;
await withPoliteHttp({ stateDir: join(privateDir, "http-pacing"), now: () => clock + pacingElapsed, sleep: async ms => { pacingElapsed += ms; } }, async () => {
writeFileSync(join(privateDir, "owner.md"), "PRIVATE_OWNER_MARKER");
process.env.DESK_DATA_DIR = privateDir;
process.env.OML_DIR = privateDir;
process.env.DESK_DEMO = "1";
process.env.MARKETDATA_API_TOKEN = "synthetic-test-token";
process.env.FRED_API_KEY = "synthetic-test-key";
let externalRequests = 0;
if (mode === "paid" || mode === "banner-normal") {
  process.env.DESK_DEMO = "0";
  process.env.DESK_DATA_DIR = generateDemoData();
  unlinkSync(join(process.env.DESK_DATA_DIR, "DEMO.json")); // Synthetic fixture acting as a private provider-backed installation.
  process.env.OML_DIR = join(process.env.DESK_DATA_DIR, "sources");
  const file = join(process.env.DESK_DATA_DIR, "desk.config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8")); cfg.marketdata.dailyBudget = 1;
  writeFileSync(file, JSON.stringify(cfg));
  for (const name of readdirSync(join(process.env.DESK_DATA_DIR, "cache/md"))) unlinkSync(join(process.env.DESK_DATA_DIR, "cache/md", name));
}
const nativeFetch = fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
  externalRequests++;
  if (mode === "paid" && url.pathname === "/v1/stocks/quotes/AAA/") return Response.json({ s: "ok", symbol: ["AAA"], last: [123], currency: ["USD"], updated: [clock / 1000] }, { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": "2000" } });
  throw new Error("Test forbids provider network");
}) as typeof fetch;
if (mode === "preloaded" || mode === "reverse") {
  if (mode === "preloaded") (await import("../../src/config")).config();
  else { process.env.DESK_DATA_DIR = generateDemoData(); process.env.DESK_DEMO = "0"; }
  let rejected = false;
  try { const unexpected = await startWebServer({ port: 0 }); unexpected.stop(true); }
  catch { rejected = true; }
  console.log(JSON.stringify({ rejected, privateIntact: readFileSync(join(privateDir, "owner.md"), "utf8") === "PRIVATE_OWNER_MARKER" }));
  rmSync(privateDir, { recursive: true, force: true });
  process.exit(0);
}
const server = await startWebServer({ port: 0 });
// The demo stops its clock at its own evening. The panels are read on that evening, as a visitor sees them;
// the other modes add records that belong to this fixture's own moment.
if (mode !== "panels") globalThis.Date = FixtureDate;
const generated = process.env.DESK_DATA_DIR!;
const root = server.url.origin;
async function get(path: string, method = "GET", headers: Record<string, string> = {}, body?: string) {
  const response = await fetch(`${root}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : undefined };
}
try {
  const tools = await import("../../src/tools");
  const md = await import("../../src/data/marketdata");
  let result: unknown;
  if (mode === "banner-demo" || mode === "banner-normal") {
    const pages = [];
    for (const path of ["/", "/index.html", "/book", "/desk", "/watching", "/co/AAA", "/login.html"]) {
      const response = await fetch(`${root}${path}`), html = await response.text();
      pages.push({ status: response.status, banner: html.includes("Demo: every number here is made up."),
        inHeader: /<header\b[^>]*>[\s\S]*?Demo: every number here is made up\.[\s\S]*?<\/header>/.test(html) });
    }
    result = { pages, externalRequests };
  } else if (mode.startsWith("alert-order-")) {
    for (const file of readdirSync(join(generated, "notes"))) unlinkSync(join(generated, "notes", file));
    const store = await import("../../src/store");
    const put = (title: string, createdAt: string, source = "background", job?: "premarket" | "postclose") => {
      const note = store.writeNote({ title, source, job, symbols: [], sources: [], body: "Synthetic ordering fixture." });
      const file = join(generated, "notes", note.file);
      writeFileSync(file, readFileSync(file, "utf8").replace(/^createdAt:.*$/m, `createdAt: ${createdAt}`));
    };
    if (mode === "alert-order-no-report") {
      put("ALERT: Alpha older title", "2026-10-01T09:00:00Z");
      put("ALERT: Zulu newer title", "2026-10-01T08:00:00Z");
      put("Newest research", "2026-10-01T14:00:00Z");
      put("Older research", "2026-10-01T12:00:00Z");
    } else {
      put(mode === "alert-order-self" ? "ALERT: Pre-market 2026-10-01" : "Morning decision", "2026-10-01T11:00:00Z", "background", "premarket");
      put("Newest research", "2026-10-01T14:00:00Z");
      put("Pre-market 2099-01-01 · postclose context", "2026-10-01T14:30:00Z", "background", "postclose");
      put("ALERT: Previously flagged", "2026-09-30T20:00:00Z");
      put("Alert: Same-time observation", mode === "alert-order-self" ? "2026-10-01T10:00:00Z" : "2026-10-01T11:00:00Z");
      put("Alert: Missing timestamp", "");
      if (mode === "alert-order-current") {
        put("ALERT: Newer trigger", "2026-10-01T13:00:00Z");
        put("New filing", "2026-10-01T12:00:00Z", "alert");
      }
    }
    const snapshot = () => JSON.stringify(readdirSync(join(generated, "notes")).sort().map((file) => [file,
      Bun.hash(readFileSync(join(generated, "notes", file))).toString(), statSync(join(generated, "notes", file)).mtimeMs]));
    const before = snapshot(), notes = await get("/api/notes");
    result = { status: notes.status, titles: notes.json.data.notes.map((n: any) => n.title), alerts: notes.json.data.alerts,
      unchanged: before === snapshot(), externalRequests, credits: md.budgetStatus().usedLast24h };
  } else if (mode === "compact-date") {
    rmSync(join(generated, "account-readings"), {recursive:true, force:true});
    const file = join(generated, "sources/data/latest.xml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/toDate="[^"]+"/, 'toDate="20260929"'));
    const overview = await get("/api/overview");
    result = { status: overview.status, asOf: overview.json.data.account.asOf, externalRequests };
  } else if (mode === "open-fields") {
    const original = { symbol: "AAA", direction: "long", source: "interactive", action: "buy", horizonDays: 120,
      createdAt: "2026-09-01T14:00:00Z", observationBasis: "next_common_close", thesis: "Synthetic older open thesis." };
    writeFileSync(join(generated, "ideas.jsonl"), [
      { ...original, id: "older-open", model: "Fixture / older model" }, { ...original, id: "unknown-model", thesis: "Synthetic unknown model thesis." },
      ...Array.from({ length: 35 }, (_, n) => ({ ...original, id: `expired-${n}`, createdAt: "2026-01-01T14:00:00Z", horizonDays: 1 })),
    ].map((i) => JSON.stringify(i)).join("\n") + "\n");
    const ideas = await get("/api/ideas");
    const older = ideas.json.data.openIdeas.ideas.find((i: any) => i.id === "older-open");
    const unknown = ideas.json.data.openIdeas.ideas.find((i: any) => i.id === "unknown-model");
    result = { status: ideas.status, older: { model: older.model ?? null, thesis: older.thesis ?? null },
      unknown: { model: unknown.model ?? null, thesis: unknown.thesis ?? null },
      outsideRecent: !ideas.json.data.recentIdeas.some((i: any) => i.id === "older-open"), externalRequests };
  } else if (mode === "closes") {
    const history = join(generated, "sources/data/market-history");
    writeFileSync(join(history, "spy.json"), JSON.stringify({ series: { TRADES: Array.from({ length: 32 }, (_, n) => ({
      date: new Date(Date.UTC(2026, 7, 30 + n)).toISOString().slice(0, 10), close: 100 + n,
    })) } }));
    writeFileSync(join(history, "iwm.json"), JSON.stringify({ series: { TRADES: [
      { date: "2026-09-27", close: 10 }, { date: "2026-09-28", close: 11 }, { date: "2026-09-29", close: 12 }, { date: "2026-09-30", close: 13 },
    ] } }));
    unlinkSync(join(history, "qqq.json"));
    const market = await get("/api/market");
    const row = (symbol: string) => market.json.data.market.rows.find((r: any) => r.symbol === symbol);
    result = { status: market.status, spy: row("SPY").closes30 ?? null, iwm: row("IWM").closes30 ?? null,
      qqq: row("QQQ").closes30 ?? null, qqqMissing: row("QQQ").missing, externalRequests };
  } else if (mode === "jobs") {
    const dir = join(generated, "logs"); mkdirSync(dir, { recursive: true });
    rmSync(join(dir, "runs.jsonl"), { force: true }); // The demo's own runs.
    for (let n = 0; n < 55; n++) {
      const date = new Date(clock - n * 864e5).toISOString().slice(0, 10), job = n === 4 ? "legacy" : "proof";
      const start = `${date}T10:00:00Z`, end = `${date}T10:02:00Z`;
      const content = n === 4 ? "OpenAI Codex v0.1\nmodel: fixture-model\nuser\nSynthetic transcript; no exit recorded.\n" : n === 5 ? "ALERT: Synthetic alert.\n" :
        JSON.stringify({ event: "job_start", job, startedAt: start, engine: "Fixture", model: "model-one" }) + "\n" +
        JSON.stringify({ event: "job_end", job, endedAt: end, exitCode: [0, 1, 3, 124][n] ?? 0, ...(n === 0 ? { marketDataCredits: 7 } : {}) }) + "\n";
      writeFileSync(join(dir, `job-${job}-${date}T10-00.log`), content);
    }
    const snapshot = () => JSON.stringify(readdirSync(dir).sort().map((f) => [f, statSync(join(dir, f)).mtimeMs, Bun.hash(readFileSync(join(dir, f))).toString()]));
    const before = snapshot(), jobs = await get("/api/jobs"), mutation = await get("/api/jobs", "POST");
    result = { status: jobs.status, mutation: mutation.status, total: jobs.json.data.total ?? null, returned: jobs.json.data.returned ?? null,
      omitted: jobs.json.data.omitted ?? null, first: jobs.json.data.runs?.slice(0, 6) ?? null, unchanged: before === snapshot(), externalRequests };
  } else if (mode === "ui" || mode === "ui-length" || mode.startsWith("ui-followup-") || mode.startsWith("ui-polish-")) {
    const store = await import("../../src/store");
    store.writeNote({ title: "Pre-market 2099-01-01", source: "background", symbols: [], sources: ["javascript:alert(1)"], body: "Call: Synthetic UI check." });
    if (mode === "ui-length") {
      const note = store.writeNote({ title: "Alert: Pre-market 2099-01-02", source: "background", symbols: [], sources: [],
        body: "First preview line.\n" + Array.from({ length: 80 }, (_, n) => `Synthetic long note line ${n}.`).join("\n") + "\nFINAL_NOTE_LINE" });
      const file = join(generated, "notes", note.file);
      writeFileSync(file, readFileSync(file, "utf8").replace(`createdAt: ${note.createdAt}`, "createdAt: 2026-10-01T14:01:00Z"));
    }
    if (mode.startsWith("ui-followup-")) {
      for (const file of readdirSync(join(generated, "notes"))) unlinkSync(join(generated, "notes", file));
      const body = mode === "ui-followup-bold" ? "**Wait for the pullback.**\n\nNext paragraph is supporting research." :
        "Wait below 10.50 after earnings. Next sentence is supporting research.\n\nAnother paragraph.";
      const putNote = (title: string, createdAt: string, body: string) => {
        const note = store.writeNote({ title, source: "background", symbols: [], sources: [], body });
        const file = join(generated, "notes", note.file);
        writeFileSync(file, readFileSync(file, "utf8").replace(/^createdAt:.*$/m, `createdAt: ${createdAt}`));
      };
      putNote("Pre-market 2026-10-01", "2026-10-01T10:00:00Z", body);
      putNote("Alert: Earlier observation", "2026-09-30T17:00:00Z", "Earlier alert details.");
      putNote("Alert: Same-time observation", "2026-10-01T10:00:00Z", "Same-time alert details.");
      if (mode === "ui-followup-alerts") putNote("Alert: New observation", "2026-10-01T11:00:00Z", "New alert details.");
      const asOf = "2026-10-01T11:00:00Z";
      writeFileSync(join(generated, "cache/crypto/market.json"), JSON.stringify({ at: 0, data: { observedAt: asOf,
        assets: ["BTC", "ETH"].map((symbol, n) => ({ symbol, spot: mode === "ui-followup-crypto-missing" ?
          { unavailable: true, reason: "Spot unavailable" } : { priceUsd: { value: n ? 20 : 100, asOf, source: "fixture" },
            changes: n ? {} : { "1d": { pct: 2, asOf, source: "fixture" } } } })) } }));
    }
    let polishBody = "";
    if (mode.startsWith("ui-polish-")) {
      for (const file of readdirSync(join(generated, "notes"))) unlinkSync(join(generated, "notes", file));
      polishBody = "**Wait for clearer evidence.**\n\n" + "A synthetic introduction. ".repeat(8) +
        "[Synthetic company](https://example.org/reports/synthetic-company-guidance) reported **a complete conclusion**.\n\n" +
        "| Idea | Size | Horizon |\n| --- | --- | --- |\n| Alpha | 2.3% | 90 days |\n| Beta | 1.2% | 30 days |\n\nFINAL_POLISH_PARAGRAPH";
      if (mode === "ui-polish-table") polishBody = "**Wait for a better entry.**\n\n" +
        "| **Idea** | Action | Size | Entry | Exit | Horizon | Why & timing |\n| --- | --- | ---: | ---: | ---: | --- | --- |\n" +
        "| [Alpha](https://example.org/alpha) | Wait | 2.3% | 10–12 | 9 | 90 days | **Better evidence** before buying. |\n" +
        "| Beta | Hold | — | — | 8 | 30 days | Review after results. |";
      const meta = mode.startsWith("ui-polish-meta") ? { model: "Codex / fixture-model", job: "premarket" as const, ideaIds: ["demo-6", "older-unlisted"] } : {};
      const report = store.writeNote({ title: mode.startsWith("ui-polish-meta") ? "Morning decision" : "Pre-market 2026-10-01", source: "background", symbols: [], sources: [], body: polishBody, ...meta });
      const context = store.writeNote({ title: mode.startsWith("ui-polish-meta") ? "Pre-market 2099-01-01 · Context" : "Context with a misleading pre-market title", source: "background", symbols: [], sources: [], body: "Synthetic follow-through.",
        ...{ model: "Codex / fixture-model", job: "postclose" as const, persona: "Quality lens", ideaIds: ["demo-6"] } });
      const legacy = store.writeNote({ title: "Legacy research", source: "background", symbols: [], sources: [], body: "Synthetic legacy context." });
      const created = mode.endsWith("-old") ? "2026-09-30T14:00:00.000Z" : mode.endsWith("-early") ? "2026-10-01T02:00:00.000Z" : null;
      if (created) {
        const file = join(generated, "notes", report.file);
        writeFileSync(file, readFileSync(file, "utf8").replace(`createdAt: ${report.createdAt}`, `createdAt: ${created}`));
      }
    }
    Object.assign(globalThis, { window: { addEventListener() {} } });
    const read = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const response = await read(typeof input === "string" && input.startsWith("/") ? `${root}${input}` : input, init);
      if (input === "/api/ideas" || input === "/api/overview") {
        const body: any = await response.json();
        if (input === "/api/ideas") { body.data.holdingEarningsNext10d = []; body.data.holdingEarningsUnavailable = [{ symbol: "GAP", reason: "Unavailable" }]; }
        else { body.data.scoreboard.wealth.unknownFlowIntervals = 1; body.data.scoreboard.wealth.coverage.cashTransactionsAvailable = false; body.data.account.holdings[0].barsAsOf = "2025-03-31"; }
        return Response.json(body);
      }
      return response;
    }) as typeof fetch;
    const nodes = new Map<string, any>();
    const node = () => ({ innerHTML: "", outerHTML: "", clientWidth: 0, querySelectorAll: () => [] });
    const rootNode = { ...node(), querySelector: (id: string) => {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    } };
    const uiPath = `${import.meta.dir}/../../web/js/`;
    await (await import(uiPath + "today.js")).renderToday(rootNode);
    const rendered = [...nodes.values()].map((n) => n.innerHTML + n.outerHTML).join("");
    if (mode === "ui-polish-table") {
      const notes = await get("/api/notes"), report = nodes.get("#report").outerHTML;
      const headers: string[] = [], scopes: string[] = [], labels: string[] = [], values: string[] = [], links: string[] = [];
      await new HTMLRewriter()
        .on(".note-preview th", { element: (e) => { scopes.push(e.getAttribute("scope")!); }, text: (t) => { if (t.text.trim()) headers.push(t.text.trim()); } })
        .on(".note-preview .md-cell-label", { text: (t) => { if (t.text.trim()) labels.push(t.text.trim()); } })
        .on(".note-preview .md-cell-value", { text: (t) => { if (t.text.trim()) values.push(t.text.trim()); } })
        .on(".note-preview .md-cell-value a", { element: (e) => { links.push(e.getAttribute("href")!); } })
        .transform(new Response(report)).text();
      result = { status: notes.status, bodyIntact: notes.json.data.notes.some((n: any) => n.body === polishBody), headers, scopes, labels, values, links, externalRequests };
    } else if (mode.startsWith("ui-polish-")) {
      const notes = await get("/api/notes"), report = nodes.get("#report").outerHTML;
      const links: string[] = [], cells: string[] = [], bold: string[] = [];
      await new HTMLRewriter().on(".note-preview a", { element: (e) => { links.push(e.getAttribute("href")!); } })
        .on(".note-preview td .md-cell-value", { text: (t) => { if (t.text.trim()) cells.push(t.text.trim()); } })
        .on(".note-preview strong", { text: (t) => { if (t.text.trim()) bold.push(t.text.trim()); } })
        .transform(new Response(report)).text();
      const recorded = notes.json.data.notes.find((n: any) => n.title === "Morning decision");
      result = { status: notes.status, bodyIntact: notes.json.data.notes.some((n: any) => n.body === polishBody), links, cells, bold,
        fullEvidence: report.includes("FINAL_POLISH_PARAGRAPH"),
        ...(mode.startsWith("ui-polish-meta") ? { metadata: { model: recorded?.model ?? null, job: recorded?.job ?? null, ideaIds: recorded?.ideaIds ?? null },
          header: report.includes("Codex / fixture-model · postclose · Quality lens"), legacy: report.includes("model not recorded · background"),
          reportRecognized: nodes.get("#t-lede").outerHTML.includes("Wait for clearer evidence."),
          reportDatedToday: !nodes.get("#t-lede").outerHTML.includes("not today"),
          linkedIdea: report.includes('href="#idea-demo-6"'), ideaRow: nodes.get("#ideas").outerHTML.includes('id="idea-demo-6"') } : {}), externalRequests };
    } else if (mode.startsWith("ui-followup-")) {
      const lede = nodes.get("#t-lede").outerHTML, strip = nodes.get("#t-strip").outerHTML, report = nodes.get("#report").outerHTML;
      const current = /<div class="emphasis bad">([\s\S]*?)<details class="disclose earlier-alerts">/.exec(report)?.[1] ?? "";
      result = { headline: /<span class="text-lede"[^>]*>([\s\S]*?)<\/span>/.exec(lede)?.[1],
        btcChange: strip.includes("+2.0%"), cachedAge: strip.includes("BTC · cached 3h") && strip.includes("ETH · cached 3h"),
        priceWithoutChange: strip.includes("$20"), missingCrypto: strip.includes("crypto not cached"),
        missingCryptoNames: strip.includes(">BTC") || strip.includes(">ETH"),
        currentAlert: current.includes("Alert: New observation"), oldAlertCurrent: lede.includes("Alert: Earlier observation") || current.includes("Alert: Earlier observation"),
        sameTimeCurrent: lede.includes("Alert: Same-time observation") || current.includes("Alert: Same-time observation"),
        earlierRetained: report.includes("Earlier alerts (2)") && report.includes("Earlier alert details.") && report.includes("Same-time alert details."), externalRequests };
    } else if (mode === "ui-length") {
      result = { expandableNote: rendered.includes('class="disclose note-expand"'), fullNoteRetained: rendered.includes("FINAL_NOTE_LINE"),
        firstLinesShown: rendered.includes("First preview line."), boundedTable: rendered.includes('class="disclose list-expand"'),
        showAllCount: rendered.includes("Show all (22)"), sparklineWired: rendered.includes("Local closes"), jobsPlaceholder: rendered.includes("not in API"), externalRequests };
    } else {
      await (await import(uiPath + "symbol.js")).renderSymbol(rootNode, "AAA");
      const { refreshProblem } = await import(uiPath + "api.js");
      result = { unsafeLink: /href="javascript:/i.test(rendered), earningsGapShown: rendered.includes("Earnings coverage unavailable for GAP"),
        falseNoEarnings: rendered.includes("No holding reports in the next ten days."), staleBarYearShown: rendered.includes("2025"),
        unknownFlowsShown: rendered.includes("external-flow coverage incomplete"), falseNoFlows: rendered.includes("no recorded external flows"),
        configuredComparatorsShown: rendered.includes("vs SPY (EUR)") && rendered.includes("vs QQQ (EUR)"),
        symbolRendered: rootNode.innerHTML.includes("EOD close") && rootNode.innerHTML.includes("SEC company facts"),
        refreshFailureDetected: refreshProblem({ quotes: [{ error: "budget exhausted" }] }) === "budget exhausted",
        refreshSuccess: refreshProblem({ quotes: [{ last: 123 }] }) === null };
    }
  } else if (mode === "privacy") {
    let nonLoopbackRejected = false;
    try { const unexpected = await startWebServer({ hostname: "0.0.0.0", port: 0 }); unexpected.stop(true); }
    catch { nonLoopbackRejected = true; }
    const store = await import("../../src/store");
    store.writeNote({ title: "Privacy canaries", source: "background", symbols: [], sources: [],
      body: "Account U987654321, synthetic-test-token, synthetic-test-key, /home/example/private.env" });
    const notes = await get("/api/notes");
    const foreignHost = await get("/api/notes", "GET", { host: "unrelated.example" });
    result = { nonLoopbackRejected, foreignHost: foreignHost.status,
      leaked: ["U987654321", "synthetic-test-token", "synthetic-test-key", "/home/example"].some((v) => notes.text.includes(v)) };
  } else if (mode === "readonly") {
    const snapshot = () => JSON.stringify(readdirSync(generated, { recursive: true }).sort().map((name) => {
      const file = join(generated, String(name)), stat = statSync(file);
      return [name, stat.isFile() ? Bun.hash(readFileSync(file)).toString() : "directory", stat.mtimeMs];
    }));
    const before = snapshot();
    for (const path of ["overview", "ideas", "notes", "market", "favorites", "discovery", "jobs", "symbol/AAA", "now", "company/AAA", "plan", "book", "market-book", "site-ideas", "desk"]) await get(`/api/${path}`);
    const unchanged = before === snapshot();
    await tools.scoreboard({ limit: 1 });
    result = { unchanged, mcpStillRetainsGrades: existsSync(join(generated, "grades")), externalRequests };
  } else if (mode === "panels") {
    const overview = await get("/api/overview"), ideas = await get("/api/ideas"), notes = await get("/api/notes"), market = await get("/api/market"), discovery = await get("/api/discovery"), symbol = await get("/api/symbol/aaa");
    const direct = await withCachedData(() => tools.symbol({ symbol: "AAA", withFundamentals: true, withVolume: true, volumeSessions: 2, detail: true }));
    const grade = await withCachedData(() => tools.scoreboard({ limit: 30 }));
    result = { statuses: [overview, ideas, notes, market, discovery, symbol].map((r) => r.status),
      demo: overview.json.meta.demo, isolated: generated !== privateDir, leaked: [overview, ideas, notes, market, discovery, symbol].some((r) => r.text.includes("PRIVATE_OWNER_MARKER")),
      holdings: overview.json.data.account.holdings.length, wealth: overview.json.data.scoreboard.wealth.twrPct, wealthPoints: overview.json.data.wealthHistory.length,
      ideas: ideas.json.data.recentIdeas.length, models: Object.keys(ideas.json.data.scoreboard.summary.byModel).sort(), sameGrades: JSON.stringify(grade.summary) === JSON.stringify(ideas.json.data.scoreboard.summary),
      alertCount: notes.json.data.alerts, firstNote: notes.json.data.notes[0].title,
      marketRows: market.json.data.market.rows.length, macroRows: market.json.data.macro.rows.length, clusters: discovery.json.data.insiderClusters.clusters.length, events: discovery.json.data.events.filings.length,
      optionsRows: discovery.json.data.optionsActivity.rows.length, barCount: symbol.json.data.bars.length, quarters: symbol.json.data.symbol.fundamentals.quarters.length,
      terms: symbol.json.data.optionRelativeValue.rows[0].termStructure.length, sameSymbol: JSON.stringify(direct) === JSON.stringify(symbol.json.data.symbol),
      externalRequests, credits: md.budgetStatus().usedLast24h, stateWritten: existsSync(join(generated, "state.json")) };
  } else if (mode === "expired") {
    for (const sub of ["md", "fred", "sec", "crypto", "finra", "earnings"]) {
      const dir = join(generated, "cache", sub);
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const p = join(dir, file), value = JSON.parse(readFileSync(p, "utf8"));
        value.at = 0; if (sub === "earnings") { value.fetched = "2000-01-01"; value.fetchedAt = "2000-01-01T00:00:00Z"; }
        writeFileSync(p, JSON.stringify(value));
      }
    }
    const symbol = await get("/api/symbol/AAA?fetch=true"), market = await get("/api/market?refresh=true"), discovery = await get("/api/discovery");
    const old = JSON.parse(readFileSync(join(generated, "cache/earnings/AAA.json"), "utf8"));
    result = { quoteTime: symbol.json.data.quote.updated, nextEPS: symbol.json.data.symbol.earnings.next.estimatedEPS,
      quarters: symbol.json.data.symbol.fundamentals.quarters.length, macroRowsMissing: market.json.data.macro.rows.filter((r: any) => r.missing).length,
      cryptoAssets: market.json.data.market.crypto.assets.length, shortStatus: discovery.json.data.shortInterest.rows[0].status, shortShares: discovery.json.data.shortInterest.rows[0].shortShares,
      retainedFetchTime: old.fetchedAt, externalRequests, credits: md.budgetStatus().usedLast24h };
  } else if (mode === "refresh") {
    const previews = await Promise.all(["quote", "options", "earnings", "fundamentals", "rvol"].map((kind) => get(`/api/symbol/AAA/refresh?kind=${kind}`)));
    const post = await get("/api/symbol/AAA/refresh", "POST", { "content-type": "application/json" }, "{}");
    const badOrigin = await get("/api/symbol/AAA/refresh", "POST", { "content-type": "application/json", origin: "https://unrelated.example" }, "{}");
    const form = await get("/api/symbol/AAA/refresh", "POST", {}, "{}");
    const mutation = await get("/api/ideas", "POST");
    const invalid = await get("/api/symbol/AAA/refresh?kind=all");
    const unknown = await get("/api/settings");
    const injected = await get("/api/symbol/AAA/refresh", "POST", { "content-type": "application/json" }, '{"symbols":["BBB"]}');
    result = { previewCredits: previews.map((r) => r.json.data.maxNewCredits), post: post.status, postAccess: post.json.meta.dataAccess,
      badOrigin: badOrigin.status, form: form.status, mutation: mutation.status, invalid: invalid.status, unknown: unknown.status, injected: injected.status, externalRequests };
  } else if (mode === "origin") {
    const refresh = (origin?: string) => get("/api/symbol/AAA/refresh", "POST", { "content-type": "application/json", ...(origin === undefined ? {} : { origin }) }, "{}");
    const own = await refresh(root), foreign = await refresh("https://unrelated.example"), none = await refresh(), nullOrigin = await refresh("null");
    const otherWrite = await get("/api/ideas", "POST", { origin: "https://unrelated.example" }), ownWrite = await get("/api/ideas", "POST", { origin: root });
    const foreignRead = await get("/api/ideas", "GET", { origin: "https://unrelated.example" });
    result = { own: own.status, foreign: foreign.status, foreignError: foreign.json.data.error, none: none.status, nullOrigin: nullOrigin.status,
      otherWrite: otherWrite.status, ownWrite: ownWrite.status, foreignRead: foreignRead.status, externalRequests };
  } else if (mode === "boundary") {
    process.env.DESK_DEMO = "0";
    const request = async (fn: () => Promise<unknown>) => { try { await fn(); return "accepted"; } catch (e) { return (e as Error).message; } };
    const missing = await withCachedData(() => request(() => md.quote("ZZZ")));
    const cross = await withSymbolRefresh("AAA", () => request(() => md.quote("ZZZ")));
    const supporting = await withSymbolRefresh("AAA", () => request(() => md.quote("ZZZ")), "ZZZ");
    const normal = await withSymbolRefresh("ZZZ", () => request(() => md.quote("ZZZ")));
    const preview = await get("/api/symbol/AAA/refresh?kind=rvol");
    result = { missing, cross, normal, supporting, externalRequests, previewCredits: preview.json.data.maxNewCredits,
      ordinaryScope: await request(() => md.quote("ZZZ")) };
  } else if (mode === "paid") {
    const page = await get("/api/symbol/AAA?refresh=true");
    const preview = await get("/api/symbol/AAA/refresh?kind=quote");
    const before = externalRequests;
    const post = await get("/api/symbol/AAA/refresh?kind=quote", "POST", { "content-type": "application/json" }, "{}");
    const refreshed = await get("/api/symbol/AAA");
    const rejected = await get("/api/symbol/BBB/refresh?kind=quote", "POST", { "content-type": "application/json" }, "{}");
    result = { initiallyUnavailable: page.json.data.quote.unavailable, previewCredits: preview.json.data.maxNewCredits, before,
      postStatus: post.status, price: post.json.data.result.quotes[0].last, sameCachedPrice: refreshed.json.data.quote.last,
      rejected: rejected.json.data.result.quotes[0].error.includes("budget used (1/1"), externalRequests, used: md.budgetStatus().usedLast24h };
  } else if (mode === "generator") {
    let refused = false;
    try { generateDemoData(privateDir); } catch { refused = true; }
    const staticResponse = await fetch(root);
    const traversal = await fetch(`${root}/%2e%2e%2fdesk.config.json`);
    result = { refused, privateIntact: readFileSync(join(privateDir, "owner.md"), "utf8") === "PRIVATE_OWNER_MARKER", staticStatus: staticResponse.status,
      staticSize: (await staticResponse.text()).length, traversal: traversal.status };
  }
  console.log(JSON.stringify(result));
} finally {
  server.stop(true); rmSync(generated, { recursive: true, force: true }); rmSync(privateDir, { recursive: true, force: true });
}

});

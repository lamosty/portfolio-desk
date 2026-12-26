import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
import { demoMoment, stopClock, stopClockScript } from "../demo-clock";
import { withCachedData as runCached, withSymbolRefresh } from "../data/access";
const withCachedData = <T>(fn: () => T) => runCached(fn, { readOnly: true });
import { planData, marketBookData, deskData, ideasData } from "./pages-data";
import { firstSnapshot, nowSnapshot, companySnapshot, bookSnapshot } from "./snapshot";
// @ts-expect-error Shared no-build browser renderer.
import { renderNow } from "../../web/js/site-view.js";
// @ts-expect-error Shared no-build browser renderer.
import { renderFirstPage } from "../../web/js/first.js";
// @ts-expect-error Shared no-build browser formats.
import { maskAmountsHtml, recordingView } from "../../web/js/util.js";
import { viewSwitch } from "./view-switch";
import { recentJobs } from "./jobs";
import { projectLiveState } from "./live-state";
import { themeStrengthQuery } from "../data/theme-strength-read";
import { isAlert, isMorningReport, reportAlerts, sortNotes } from "../../web/js/notes.js";
import { readSiteConfig, requireSiteBinding, SiteAuth } from "./site-auth";
import { createSitePrices } from "./prices";
import { portfolioPerformance } from "./returns";
import { AskStore } from "./ask-store";
import { AskHttp } from "./ask-http";
import { marketPanelData, marketStrengthData, safe } from "./market-data";

const REFRESH_COSTS = { quote: 1, options: 1, earnings: 3, fundamentals: 1, rvol: 5 } as const;
type RefreshKind = keyof typeof REFRESH_COSTS;

// Static files may sit in the browser's cache if it asks first ("no-cache" with a validator), so a
// phone revalidates about 500 KB of scripts and styles with a 304 instead of downloading them on
// every visit. "private" keeps shared caches out; pages, data and login answers stay no-store.
const revalidated = new WeakSet<Response>();
function staticFile(request: Request, target: string) {
  const info = statSync(target), etag = `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
  const headers = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache", ETag: etag, "Last-Modified": info.mtime.toUTCString() };
  const tags = request.headers.get("if-none-match"), since = Date.parse(request.headers.get("if-modified-since") ?? "");
  const fresh = tags !== null ? tags.split(",").some(t => t.trim() === etag || t.trim() === "*")
    : Number.isFinite(since) && Math.floor(info.mtimeMs / 1000) * 1000 <= since;
  const response = fresh ? new Response(null, { status: 304, headers })
    : new Response(request.method === "HEAD" ? null : Bun.file(target), { headers });
  revalidated.add(response);
  return response;
}
// The first page carries its data inline (about 380 KB of HTML), and nginx passes it through
// uncompressed, so the server gzips text it answers with when the browser accepts gzip.
const COMPRESSIBLE = /^(text\/(html|css|javascript|plain)|application\/(json|javascript|manifest\+json)|image\/svg\+xml)\b/;
async function gzipped(request: Request, response: Response) {
  const accepts = (request.headers.get("accept-encoding") ?? "").split(",").some(part => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    return name === "gzip" && !params.some(p => /^\s*q=0(\.0*)?\s*$/.test(p));
  });
  if (request.method === "HEAD" || response.status !== 200 || !response.body || response.headers.has("Content-Encoding")
    || !COMPRESSIBLE.test(response.headers.get("Content-Type") ?? "")) return response;
  response.headers.append("Vary", "Accept-Encoding");
  if (!accepts) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Encoding", "gzip"); headers.delete("Content-Length");
  return new Response(Bun.gzipSync(new Uint8Array(await response.arrayBuffer())), { status: response.status, headers });
}

/** Local, read-only HTTP view of the same exported functions used by MCP. */
export async function startWebServer(options: { port?: number; hostname?: string; staticDir?: string } = {}) {
  const requestedHost = options.hostname ?? process.env.DESK_WEB_HOST ?? "127.0.0.1";
  const demo = process.env.DESK_DEMO === "1", evening = demo ? demoMoment() : null;
  // Do this before importing any module that reads config. An inherited private directory
  // or source path cannot accidentally supply owner data to demo screenshots.
  const previousData = process.env.DESK_DATA_DIR, previousSource = process.env.OML_DIR;
  if (evening) {
    // Its clock stands still on the day the made-up data ends, here and in the visitor's browser.
    stopClock(evening.getTime());
    process.env.DESK_DATA_DIR = generateDemoData(undefined, evening);
    process.env.OML_DIR = join(process.env.DESK_DATA_DIR, "sources");
  }
  const tools = await import("../tools");
  const { bars, historyBars } = await import("../data/bars");
  const { cachedQuote, earnings, budgetStatus } = await import("../data/marketdata");
  const { fundamentals } = await import("../data/fundamentals");
  const { readIdeas } = await import("../store");
  const { statementWealthPoints, wealthSummary } = await import("../wealth");
  const { flexWealth } = await import("../data/flex");
  const { loadThemes, symbolStats } = await import("../calc/themes");
  const { readWatchlist, watchlistCoverage, watchlistSymbols } = await import("../data/watchlist");
  const { companyFor } = await import("../data/sec");
  const { priceAlertsEnabled } = await import("../price-watch-runner");
  const { config, deskTimeZone } = await import("../config");
  const cfg = config();
  const site = readSiteConfig(cfg.dataDir, demo);
  // A public reverse proxy must never turn missing private config into a login-free site.
  if (process.env.DESK_SITE_LOGIN === "required" && site?.login !== "passkey") {
    throw new Error("Passkey site login is required; configure private/site.json before starting the web server.");
  }
  requireSiteBinding(requestedHost, site);
  if (demo && cfg.dataDir !== process.env.DESK_DATA_DIR || !demo && existsSync(join(cfg.dataDir, "DEMO.json"))) {
    if (previousData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = previousData;
    if (previousSource === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = previousSource;
    throw new Error("Demo and private data cannot share a web process. Start a fresh process with the matching data mode.");
  }
  const { responseRedactor } = await import("./privacy");
  const redact = responseRedactor();
  const staticDir = realpathSync(options.staticDir ?? join(import.meta.dir, "../../web"));
  const json = (data: unknown, status = 200, access = "cached") => Response.json({
    meta: { demo, timeZone: deskTimeZone(), generatedAt: new Date().toISOString(), dataAccess: access,
      note: demo ? "All values and records are generated synthetic demo data, including familiar market symbols." : "Local EOD and stored agent/provider observations; dates are retained. Missing coverage is not zero." }, data: redact(data),
  }, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  const candidates = () => [...new Set(Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, xs]) => xs))];
  const preview = (symbol: string, kind: RefreshKind) => ({ symbol, kind, maxNewRequests: demo ? 0 : REFRESH_COSTS[kind], maxNewCredits: demo ? 0 : REFRESH_COSTS[kind],
    planAllowanceRequestsPerDay: 10000, budget: budgetStatus(), note: "Cache hits cost zero. Desk budget and provider reserve still apply. POST this single-symbol request to spend up to this amount." });
  async function panel(name: string, ticker?: string) {
    if (name === "live-state") {
      const [acct, changes] = await Promise.all([safe(() => tools.account({})),
        safe(() => tools.whatsNew({ since: "1970-01-01T00:00:00Z", peek: true, detail: true }))]);
      const symbols = new Set<string>();
      if (!("unavailable" in acct)) {
        acct.holdings.forEach(h => symbols.add("option" in h ? h.option.underlying : h.symbol));
        acct.restingOrders.orders.forEach(o => symbols.add(o.option?.underlying ?? o.symbol));
      }
      if (!("unavailable" in changes)) {
        changes.openIdeas.ideas.forEach(i => symbols.add(i.symbol));
        changes.priceWatch.plans.forEach(p => symbols.add(p.decision.symbol));
      }
      const names: Record<string, string> = {};
      // Existing exact US identities and cached issuer metadata only. Foreign
      // lookalikes cannot acquire a US company's name by sharing its ticker.
      try { for (const row of readWatchlist()?.entries ?? []) if (row.status === "supported" && row.symbol) names[row.symbol] = row.label; } catch { /* Missing names stay explicit. */ }
      await Promise.all([...symbols].map(async symbol => {
        if (!names[symbol]) { const co = await safe(() => companyFor(symbol)); if (co && "name" in co) names[symbol] = co.name; }
      }));
      const now = Date.now();
      return projectLiveState(acct, changes, names, now, priceAlertsEnabled(cfg, now));
    }
    if (name === "overview") {
      const acct = await safe(() => tools.account({}));
      const record = await safe(() => tools.scoreboard({ period: "all", limit: 10 }));
      const periods = { "30d": await safe(() => tools.scoreboard({ period: "30d", limit: 0 })), "90d": await safe(() => tools.scoreboard({ period: "90d", limit: 0 })) };
      const points = statementWealthPoints(flexWealth(config().ibkr.account), config().ibkr.account), sessions = historyBars("SPY").map((b) => b.date);
      const flows = points.flatMap(p => p.flows);
      const wealthHistory = points.slice(-400).map((p) => {
        const v = wealthSummary(points.slice(0, points.indexOf(p) + 1), sessions, flows);
        return { date: p.date, twrPct: v.twrPct, dailyFlowAdjustedEstimatePct: v.dailyFlowAdjustedEstimatePct,
          primaryPct: v.primary.returnPct, nasdaqPct: v.nasdaq.returnPct, secondaryPct: v.secondary.returnPct };
      });
      // Settings and budget knobs are not a dashboard panel; money remains ratios by default.
      const { budgets: _budgets, ...account } = acct as Awaited<ReturnType<typeof tools.account>>;
      const asOf = typeof account.asOf === "string" ? account.asOf.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : account.asOf;
      return { account: { ...account, asOf }, scoreboard: record, tradingPeriods: Object.fromEntries(Object.entries(periods).map(([k, v]) => [k, "ownerTrading" in v ? v.ownerTrading : v])), wealthHistory };
    }
    if (name === "ideas") {
      const changes = await tools.whatsNew({ since: "1970-01-01T00:00:00Z", peek: true, detail: true });
      const records = readIdeas(), byId = new Map(records.map((i) => [i.id, i]));
      const openIdeas = { ...changes.openIdeas, ideas: changes.openIdeas.ideas.map((i) => ({ ...i,
        model: byId.get(i.id)?.model ?? null, thesis: byId.get(i.id)?.thesis ?? null })) };
      return { openIdeas, recentIdeas: records.slice(-30).reverse(), scoreboard: await tools.scoreboard({ limit: 30 }),
        holdingEarningsNext10d: changes.holdingEarningsNext10d, holdingEarningsUnavailable: changes.holdingEarningsUnavailable };
    }
    if (name === "notes") {
      const notes = sortNotes(tools.readNotesTool({ limit: 100 }).notes);
      const report = notes.find(isMorningReport);
      const current = new Set(reportAlerts(notes, report).current);
      return { notes: notes.sort((a, b) => Number(current.has(b)) - Number(current.has(a))), alerts: notes.filter(isAlert).length,
        alertConvention: "Agent-authored alerts lead only when strictly newer than the latest morning report, excluding the report itself; otherwise newest first. Without a morning report, alerts lead. No inferred alerts." };
    }
    if (name === "market") return marketPanelData(tools);
    if (name === "favorites") {
      let list: ReturnType<typeof readWatchlist>;
      try { list = readWatchlist(); }
      catch { return { unavailable: true, status: "source_invalid", reason: "Saved Favorites could not be read because membership is invalid. The rest of Today remains available.", entries: [] }; }
      if (!list) return { unavailable: true, status: "source_missing", reason: "No saved Favorites membership is available. No list has been inferred from themes or older records.", entries: [] };
      // Reuse scan eligibility and full coverage, without computing a ranking or
      // taking scan's limited result rows. Foreign histories never gain a US link.
      const coverage = watchlistCoverage(list, new Set(symbolStats(watchlistSymbols(list)).keys()));
      const supported = list.entries.filter(row => row.status === "supported").length;
      return { name: coverage.name, sourceDate: coverage.source.asOf, omissions: coverage.source.omissions,
        expectedThrough: coverage.expectedThrough,
        total: coverage.entries.length, returned: coverage.entries.length, supported, routeGaps: coverage.entries.length - supported,
        entries: coverage.entries.map(row => ({ label: row.label, sourceSymbol: row.sourceSymbol, venue: row.venue,
          currency: row.currency, symbol: row.status === "identity_conflict" ? undefined : row.symbol,
          status: row.status, reason: row.reason, asOf: row.asOf,
          ...("completeBars" in row ? { completeBars: row.completeBars, missingSessions: row.missingSessions, incompleteDates: row.incompleteDates } : {}) })) };
    }
    if (name === "jobs") return recentJobs(cfg.dataDir);
    if (name === "discovery") {
      const symbols = candidates();
      const [insiderClusters, stakes, events, shortInterest, rvolLeaders] = await Promise.all([
        safe(() => tools.insiders({ symbols, limit: 20 })), safe(() => tools.insiders({ mode: "stakes", symbols, limit: 20 })),
        safe(() => tools.insiders({ mode: "events", symbols })), safe(() => tools.insiders({ mode: "short_interest", symbols })),
        safe(() => tools.scan({ preset: "high_rvol", limit: 20 })),
      ]);
      // One underlying per cached read; no broad paid fetch is exposed by this route.
      const optionsActivity = await tools.optionChainTool({ activity: true, symbols: symbols.slice(0, 20), fetch: true }).catch(() => ({ unavailable: true, reason: "No candidates with stored options activity." }));
      return { symbols, insiderClusters, stakes, events, shortInterest, rvolLeaders, optionsActivity,
        coverage: { universe: "Configured themes; not a market-wide discovery claim.", optionsCandidates: symbols.slice(0, 20) } };
    }
    if (name === "symbol" && ticker) {
      const [symbol, earnings, optionRelativeValue] = await Promise.all([
        safe(() => tools.symbol({ symbol: ticker, withFundamentals: true, withVolume: true, volumeSessions: 2, detail: true })),
        safe(() => tools.earningsTool({ symbol: ticker })), safe(() => tools.optionChainTool({ symbol: ticker, relativeValue: true })),
      ]);
      return { symbol, bars: bars(ticker), quote: cachedQuote(ticker) ?? { unavailable: true, reason: "No stored quote." }, earnings, optionRelativeValue };
    }
    throw new Error("Unknown panel");
  }
  const auth = site ? new SiteAuth(cfg.dataDir, site) : null;
  const ask = new AskHttp(!demo && auth && site?.ask?.enabled ? new AskStore(cfg.dataDir) : null, cfg.dataDir,
    async request => !!auth && await auth.gate(request) === null, redact);
  const prices = createSitePrices(() => tools.account({}));
  if (demo) await prices.readOnce();
  const priceStreams = new Set<() => void>();
  async function handle(request: Request) {
    const url = new URL(request.url);
    // A browser names the page that sent a request in Origin, so a page on another site
    // cannot use the owner's browser to write here: Ask, paid refreshes, sign-in, logout
    // and any write added later. No Origin passes, so curl and scripts keep working;
    // "null" (sandboxed frames, local files) and an empty value count as foreign. A site
    // compares with its configured public origin, not the Host header a proxy may rewrite.
    const origin = request.headers.get("origin");
    if (request.method !== "GET" && request.method !== "HEAD" && origin !== null && origin !== (site?.origin ?? url.origin))
      return json({ error: "Writes need this site's own origin" }, 403);
    if (auth) {
      const denied = await auth.gate(request);
      if (denied) return denied;
      if (url.pathname === "/login") {
        return new Response(request.method === "HEAD" ? null : Bun.file(join(staticDir, "login.html")));
      }
      // Sign-in and logout answer from gate() itself, so only ordinary authorized visits renew.
      const renewed = auth.renewal(request), response = await application(request);
      if (renewed) response.headers.append("Set-Cookie", renewed);
      return response;
    } else if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return json({ error: "Loopback Host required" }, 403);
    return application(request);
  }
  // Warm once before accepting visits; later collector/file changes invalidate lazily.
  await Promise.all([safe(() => marketPanelData(tools)), safe(() => marketStrengthData(tools, { view: "current", limit: 100 }))]);
  const server = Bun.serve({
    hostname: requestedHost === "localhost" ? "127.0.0.1" : requestedHost,
    port: options.port ?? Number(process.env.DESK_WEB_PORT ?? 3000),
    async fetch(request) {
      let response = await handle(request);
      if (evening && request.method !== "HEAD" && response.headers.get("Content-Type")?.startsWith("text/html")) {
        const html = await response.text();
        const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "America/New_York" }).format(evening);
        const banner = `<small style="flex-basis:100%">Demo: every number here is made up. The clock stands still at the evening of ${day}.</small>`;
        const timed = html.replace(/<head\b[^>]*>/, head => head + stopClockScript(evening.getTime()));
        const marked = timed.includes('<header class="top">')
          ? timed.replace('<header class="top">', `<header class="top" style="flex-wrap:wrap">${banner}`)
          : timed.replace('</head>', '<link rel="stylesheet" href="/css/site.css"></head>').replace(/<body\b[^>]*>/, `$&<header class="top">${banner}</header>`);
        // The banner lengthens the body, so a copied Content-Length would truncate it.
        const headers = new Headers(response.headers); headers.delete("Content-Length");
        response = new Response(marked, { status: response.status, headers });
      }
      if (auth) {
        if (!revalidated.has(response)) response.headers.set("Cache-Control", "no-store");
        response.headers.set("Referrer-Policy", "no-referrer");
        response.headers.set("X-Content-Type-Options", "nosniff");
        response.headers.set("X-Frame-Options", "DENY");
        if (["/login", "/login.js", "/login.css"].includes(new URL(request.url).pathname))
          response.headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      }
      return gzipped(request, response);
    },
    error() { return json({ error: "Request unavailable" }, 500); },
  });
  // Release the auth database with this server, including temporary port-0 tests.
  const stop = server.stop.bind(server);
  let closed = false;
  server.stop = async (closeActiveConnections?: boolean) => {
    for (const finish of priceStreams) finish();
    prices.close(); ask.close();
    try { await stop(closeActiveConnections); }
    finally { if (!closed) { auth?.close(); closed = true; } }
  };
  return server;
  async function application(request: Request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        if (url.pathname === "/api/ask" || url.pathname === "/api/ask/events") {
          if (url.pathname.endsWith("/events")) server.timeout(request, 0);
          return ask.handle(request);
        }
        if (url.pathname === "/api/returns") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          const start = url.searchParams.get("start") ?? undefined;
          if (start && (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isFinite(Date.parse(start)) || new Date(start).toISOString().slice(0, 10) !== start || start > new Date().toISOString().slice(0, 10))) return json({ error: "Choose a valid start date through today" }, 400);
          return withCachedData(() => json(portfolioPerformance(start)));
        }
        if (url.pathname === "/api/prices") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          server.timeout(request, 0);
          let unsubscribe = () => {}, ended = false;
          let controller: ReadableStreamDefaultController<Uint8Array>;
          const finish = () => {
            if (ended) return; ended = true; unsubscribe(); priceStreams.delete(finish);
            request.signal.removeEventListener("abort", finish);
            try { controller.close(); } catch { /* Already cancelled. */ }
          };
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              controller = c; priceStreams.add(finish);
              c.enqueue(new TextEncoder().encode(": price stream\n\n"));
              unsubscribe = prices.subscribe(rows => {
                // A long-lived connection does not outlive revocation/session expiry.
                void (async () => {
                  if (auth && await auth.gate(request)) { finish(); return; }
                  if (!ended) {
                    c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(rows)}\n\n`));
                  }
                })().catch(finish);
              });
              request.signal.addEventListener("abort", finish, { once: true });
              if (request.signal.aborted) finish();
            },
            cancel: finish,
          });
          return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
        }
        if (["/api/plan", "/api/market-book", "/api/desk", "/api/site-ideas"].includes(url.pathname)) {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          return withCachedData(async () => json(await safe<unknown>(() => url.pathname === "/api/plan" ? planData() : url.pathname === "/api/desk" ? deskData(tools,url.searchParams.get("note") ?? undefined) : url.pathname === "/api/site-ideas" ? ideasData(tools) : marketBookData())));
        }
        if (url.pathname === "/api/first") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          return withCachedData(async () => json(await safe(() => firstSnapshot(tools, new Date().toISOString(), prices.savedRows()))));
        }
        if (url.pathname === "/api/now" || /^\/api\/company\/[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(url.pathname) || url.pathname === "/api/book") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          const since = url.searchParams.get("since");
          if (since && (!Number.isFinite(Date.parse(since)) || Date.parse(since) > Date.now())) return json({ error: "Invalid change window" }, 400);
          return withCachedData(async () => json(await safe<unknown>(() => url.pathname === "/api/now" ? nowSnapshot(tools, since ?? undefined)
            : url.pathname === "/api/book" ? bookSnapshot(url.searchParams.get("chapter") ?? undefined)
            : companySnapshot(tools, url.pathname.split("/").at(-1)!.toUpperCase()))));
        }
        if (url.pathname === "/api/theme-strength") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          let args;
          try { args = themeStrengthQuery(url.searchParams); }
          catch { return json({ error: "Invalid theme strength arguments; use view, observed date, basket, offset and limit only." }, 400); }
          return withCachedData(async () => json(await safe(() => marketStrengthData(tools, args))));
        }
        if (url.pathname === "/api/market-themes") {
          if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
          return withCachedData(async () => json(await tools.sectors({limit:Number.MAX_SAFE_INTEGER,rankTrail:true})));
        }
        const route = url.pathname.match(/^\/api\/(overview|ideas|notes|market|favorites|discovery|jobs|live-state)$/);
        const symbolRoute = url.pathname.match(/^\/api\/symbol\/([A-Za-z0-9][A-Za-z0-9._-]{0,19})(\/refresh)?$/);
        if (!route && !symbolRoute) return json({ error: "Endpoint not found" }, 404);
        const ticker = symbolRoute?.[1]?.toUpperCase();
        if (symbolRoute?.[2] && ticker) {
          const kind = url.searchParams.get("kind") ?? "options";
          if (!Object.hasOwn(REFRESH_COSTS, kind)) return json({ error: "Unknown refresh kind" }, 400);
          const selected = kind as RefreshKind;
          if (request.method === "GET") return withCachedData(() => json(preview(ticker, selected)));
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          // Prevent another website from triggering paid localhost refreshes with a form: the
          // Origin check in handle() refuses foreign pages, and a plain form cannot send JSON.
          if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
            return json({ error: "Refresh requires same-origin JSON" }, 403);
          if (Number(request.headers.get("content-length") ?? 0) > 1024) return json({ error: "Request too large" }, 413);
          try {
            const body = await request.text();
            if (body.length > 1024) return json({ error: "Request too large" }, 413);
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length) return json({ error: "Refresh body must be {}" }, 400);
          } catch { return json({ error: "Refresh body must be {}" }, 400); }
          const costPreview = withCachedData(() => preview(ticker, selected));
          try {
            const data = demo ? await withCachedData(() => panel("symbol", ticker)) : await withSymbolRefresh(ticker, async () => {
              if (selected === "quote") return tools.quotes({ symbols: [ticker] });
              if (selected === "options") return tools.optionChainTool({ symbol: ticker, relativeValue: true, fetch: true });
              if (selected === "fundamentals") return fundamentals(ticker, true);
              if (selected === "earnings") { await earnings(ticker, { refresh: true }); return tools.earningsTool({ symbol: ticker }); }
              return tools.symbol({ symbol: ticker, withVolume: true, volumeSessions: 2 });
            }, selected === "earnings" ? config().benchmark : undefined);
            return json({ costPreview, result: data, budget: budgetStatus() }, 200, demo ? "cached" : "explicit-symbol-refresh");
          } catch { return json({ costPreview, unavailable: true, reason: "Requested refresh unavailable; check provider coverage and the desk data budget.", budget: budgetStatus() }, 502, "explicit-symbol-refresh"); }
        }
        if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
        return withCachedData(async () => json(await safe(() => panel(route?.[1] ?? "symbol", ticker))));
      }
      if (!["GET", "HEAD"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
      if (url.pathname === "/" || url.pathname === "/index.html" || ["/book", "/desk", "/watching"].includes(url.pathname) || /^\/co\/[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(url.pathname)) {
        const switched = viewSwitch(url, request.headers);
        if (switched) return switched;
        const rawSince = request.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith("oml-last-visit="))?.slice(15);
        let since: string | undefined;
        try { const value = decodeURIComponent(rawSince ?? ""); if (Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now()) since = value; } catch { /* Invalid optional visit date uses the default window. */ }
        const firstPage = url.pathname === "/" || url.pathname === "/index.html";
        const snapshot = await withCachedData(() => safe<unknown>(() => firstPage
          ? firstSnapshot(tools, new Date().toISOString(), prices.savedRows()) : nowSnapshot(tools, since)));
        const data = redact(snapshot);
        const payload = JSON.stringify({ meta: { demo, timeZone: deskTimeZone(), generatedAt: new Date().toISOString(), ...(firstPage ? {firstPage:true} : {}) }, data }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
        const template = await Bun.file(join(staticDir, "index.html")).text();
        const recording = recordingView(request.headers.get("cookie"));
        const page = snapshot && typeof snapshot === "object" && "unavailable" in snapshot ? "<p class=empty>The saved snapshot is temporarily unavailable.</p>" : String(firstPage ? renderFirstPage(data, { recording }) : renderNow(data));
        const markup = recording ? maskAmountsHtml(page) : page;
        const shell = recording ? template.replace('<body class="site">', '<body class="site recording">') : template;
        return new Response(request.method === "HEAD" ? null : shell.replace("<!--NOW-->", () => markup).replace("<!--SNAPSHOT-->", () => `<script id="site-snapshot" type="application/json">${payload}</script>`),
          { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
      }
      let target: string;
      try {
        target = resolve(staticDir, "." + decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
        if (!target.startsWith(staticDir + sep) || !existsSync(target) || !realpathSync(target).startsWith(staticDir + sep)) return new Response("Not found", { status: 404 });
      } catch { return new Response("Not found", { status: 404 }); }
      return staticFile(request, target);
  }
}
if (import.meta.main) {
  const server = await startWebServer();
  console.log(`oml-desk web listening at ${server.url.origin}${process.env.DESK_DEMO === "1" ? " (synthetic demo)" : ""}`);
}

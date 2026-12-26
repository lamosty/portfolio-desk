import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const mode = process.argv[2] ?? "import", source = process.argv[4] ?? join(import.meta.dir, "../..");
if (mode === "budget-read" || mode === "quote-read") {
  const NativeDate = Date, now = "2026-10-02T12:00:00Z";
  globalThis.Date = new Proxy(NativeDate, { construct: (t, a) => Reflect.construct(t, a.length ? a : [now]), get: (t, k) => k === "now" ? () => NativeDate.parse(now) : Reflect.get(t, k) });
  process.env.DESK_DATA_DIR = join(process.argv[3]!, "desk"); delete process.env.OML_DIR;
  process.env.DESK_ENV_FILE = join(process.env.DESK_DATA_DIR, "absent.env");
  let requests = 0;
  process.env.MARKETDATA_API_TOKEN = "synthetic-token";
  globalThis.fetch = (async () => { requests++; return Response.json({ s: "ok", last: [50] }, { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": "8994", "x-api-ratelimit-reset": String(Date.parse("2026-10-02T13:30:00Z") / 1000) } }); }) as unknown as typeof fetch;
  const { budgetStatus, quote } = await import(join(source, "src/data/marketdata.ts"));
  if (mode === "quote-read") await quote("SYNTH");
  const b = budgetStatus(Date.parse("2026-10-02T12:00:00Z"));
  console.log(JSON.stringify({ providerRemaining: b.providerRemaining, usedLast24h: b.usedLast24h, inFlight: b.inFlight, reserveFloor: b.reserveFloor, requests }));
} else if (mode.startsWith("basis-") || mode.startsWith("usage-")) {
  const durable = process.argv[3], dir = durable ?? mkdtempSync(join(tmpdir(), "desk-import-integrity-"));
  const data = join(dir, "desk"), legacy = join(dir, "legacy"), NativeDate = Date, now = "2026-10-02T12:00:00Z";
  globalThis.Date = new Proxy(NativeDate, { construct: (t, a) => Reflect.construct(t, a.length ? a : [now]), get: (t, k) => k === "now" ? () => NativeDate.parse(now) : Reflect.get(t, k) });
  process.env.DESK_DATA_DIR = data; process.env.OML_DIR = legacy; process.env.DESK_ENV_FILE = join(data, ".env");
  globalThis.fetch = (async () => { throw Error("Offline proof: network forbidden"); }) as unknown as typeof fetch;
  const put = (path: string, value: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
  const adjustment = "split-adjusted price; dividends unadjusted";
  const row = (date: string, close: number, compatible = false) => ({ date, close, open: close, high: close + 1, low: close - 1, volume: 100, provenance: { source: compatible ? "synthetic-owned" : "legacy-dividend-adjusted", fetchedAt: "2026-10-01T12:00:00Z", ...(compatible ? { adjustment } : {}) } });
  const legacyBars = { symbol: "AAA", series: { TRADES: [row("2026-09-28", 50), row("2026-09-29", 100)] } };
  const historyFile = join(data, "market-history/aaa.json"), originalFile = join(legacy, "data/market-history/aaa.json");
  const cfgFile = join(data, "desk.config.json");
  put(cfgFile, { omlDir: legacy, benchmark: "BENCH", universesFile: join(legacy, "themes.json"), riskFreeRate: .043, marketdata: { dailyBudget: 30, reserveFloor: 1500 }, budgets: { custom: "retain" } });
  put(join(legacy, "themes.json"), { universes: { test: ["AAA"] } });
  put(join(data, ".env"), 'FLEX_TOKEN="synthetic-owned"\n');
  if (mode !== "usage-empty-source") put(originalFile, legacyBars);
  const runChild = async (readMode = "budget-read") => {
    const c = Bun.spawn([process.execPath, import.meta.path, readMode, dir, source], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text()]);
    if (await c.exited || err) throw Error("Offline reader failed"); return JSON.parse(out);
  };
  try {
    const { importLegacy } = await import(join(source, "scripts/import-legacy.ts"));
    let result: unknown;
    if (mode.startsWith("basis-")) {
      const owned = mode === "basis-compatible" ? [row("2026-09-28", 100, true), row("2026-09-29", 100, true)] : [row("2026-09-28", 50), row("2026-09-29", 100, true)];
      if (mode === "basis-owned" || mode === "basis-up-to-date" || mode === "basis-compatible") put(historyFile, { symbol: "AAA", series: { TRADES: [...owned, ...(mode === "basis-up-to-date" ? [row("2026-09-30", 101, true)] : [])] } });
      const imported = importLegacy(), before = readFileSync(historyFile), calls: object[] = [];
      const { mock } = await import("bun:test");
      mock.module(join(source, "src/data/ibkr.ts"), () => ({ liveSnapshot: async () => { throw Error("Offline"); } }));
      mock.module(join(source, "src/data/broker-endpoint.ts"), () => ({ requireBrokerOn: () => {}, probeBrokerEndpoint: async () => ({ status: "connected" }) }));
      mock.module(join(source, "src/data/ibkr-bars.ts"), () => ({ IBKR_BAR_SPACING_MS: 1000, openIbkrBars: async () => ({ daily: async (s: string, from: string, to: string) => {
        calls.push({ s, from, to });
        const rows = mode === "basis-partial" ? [row("2026-09-29", 100), row("2026-09-30", 101)] : [row("2026-09-28", 100), row("2026-09-29", 100), row("2026-09-30", 101)];
        return rows.filter(b => b.date >= from && b.date <= to).map(({ provenance, ...b }) => b);
      }, close() {} }) }));
      const { collectBars } = await import(join(source, "src/data/collect-bars.ts"));
      const { historyBars, deskHistoryBars } = await import(join(source, "src/data/bars.ts"));
      const preview = await collectBars({ symbols: ["AAA"], through: "2026-09-30", dryRun: true });
      const collected = await collectBars({ symbols: ["AAA"], through: "2026-09-30" });
      const after = readFileSync(historyFile), again = importLegacy(), rows = deskHistoryBars("AAA");
      put(join(dir, "before-history.json"), before.toString()); put(join(dir, "after-history.json"), after.toString());
      result = { imported: imported.historyFiles, estimate: preview.estimate, collectStatus: collected.results?.[0]?.status, error: collected.results?.[0]?.error ?? null, calls,
        xmlRetained: after.equals(before), sourceRetained: readFileSync(originalFile, "utf8") === JSON.stringify(legacyBars),
        dates: rows.map((b: any) => b.date), closes: rows.map((b: any) => b.close), adjustments: rows.map((b: any) => b.provenance?.adjustment ?? null),
        returnPct: Math.round((rows.at(-1)!.close / rows[0]!.close - 1) * 100e6) / 1e6,
        readCloses: historyBars("AAA").map((b: any) => b.close), repeatedImportFiles: again.historyFiles, repeatedImportRetained: readFileSync(historyFile).equals(after) };
    } else {
      const own = join(data, "provider-usage/marketdata-app/2026-10-02.jsonl"), shared = join(legacy, "data/provider-usage/marketdata-app/2026-10-02.jsonl"), reset = "2026-10-02T13:30:00Z";
      const old = { observedAt: "2026-10-02T10:00:00Z", remaining: 9000, resetsAt: reset, consumed: 1 };
      const latest = { observedAt: "2026-10-02T11:00:00Z", remaining: 1499, resetsAt: reset, consumed: 7501 };
      if (mode !== "usage-absent-stream" && mode !== "usage-empty-source") {
        const mirror = { observedAt: "2026-10-02T10:30:00Z", deskRequestId: "synthetic-request", consumed: 3 };
        const rows = mode === "usage-mirrors" ? [old, mirror] : [old];
        put(own, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
        put(shared, [...rows, ...(mode === "usage-collision" ? [latest] : [])].map(r => JSON.stringify(r)).join("\n") + "\n");
        if (mode === "usage-mirrors") put(join(data, "logs/marketdata.jsonl"), JSON.stringify({ at: mirror.observedAt, id: mirror.deskRequestId, consumed: 3 }) + "\n");
      }
      const beforeConfig = readFileSync(cfgFile), beforeEnv = readFileSync(join(data, ".env"));
      let first, second, error: string | null = null, replayError: string | null = null;
      try { first = importLegacy(); } catch (e) { error = (e as Error).message; }
      const firstBudget = await runChild();
      let beforeAppend, afterAppend, quoteBudget, cachedBudget;
      if (mode === "usage-replay" || mode === "usage-mirrors") {
        second = importLegacy(); beforeAppend = await runChild();
        appendFileSync(shared, JSON.stringify(mode === "usage-mirrors" ? { observedAt: "2026-10-02T11:00:00Z", consumed: 2 } : latest) + "\n");
        afterAppend = await runChild();
        if (mode === "usage-mirrors") { quoteBudget = await runChild("quote-read"); cachedBudget = await runChild("quote-read"); }
        try { importLegacy(); } catch (e) { replayError = (e as Error).message; }
      }
      if (mode === "usage-absent-stream" || mode === "usage-empty-source") quoteBudget = await runChild("quote-read");
      const count = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length : 0;
      result = { error, replayError, first, second, firstBudget, beforeAppend, afterAppend, quoteBudget, cachedBudget,
        configRetained: readFileSync(cfgFile).equals(beforeConfig), envRetained: readFileSync(join(data, ".env")).equals(beforeEnv),
        sharedActive: JSON.parse(readFileSync(cfgFile, "utf8")).omlDir === legacy, ownedRows: count(own), sharedRows: count(shared),
        sourceRetained: !existsSync(shared) || readFileSync(shared, "utf8").includes('"remaining":9000') || mode === "usage-absent-stream" };
    }
    if (durable) put(join(dir, "result.json"), result);
    console.log(JSON.stringify(result));
  } finally { if (!durable) rmSync(dir, { recursive: true, force: true }); }
} else if (mode === "read") {
  const { secret } = await import("../../src/config");
  const { allSymbols, bars } = await import("../../src/data/bars");
  const { flexPositions } = await import("../../src/data/flex");
  const { optionPositioning } = await import("../../src/data/positioning");
  console.log(JSON.stringify({ secret: secret("FLEX_TOKEN") === "fake-flex", symbols: allSymbols(), close: bars("AAA")[0]?.close, copiedClose: bars("CCC")[0]?.close, position: flexPositions()?.positions[0]?.symbol, positioning: await optionPositioning("AAA") }));
} else {
  const dir = mkdtempSync(join(tmpdir(), "desk-import-")), data = join(dir, "desk"), legacy = join(data, "legacy-source");
  process.env.DESK_DATA_DIR = data; process.env.OML_DIR = legacy;
  const put = (name: string, text: string) => { mkdirSync(join(name, ".."), { recursive: true }); writeFileSync(name, text); };
  try {
    put(join(data, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", riskFreeRate: .04, marketdata: { dailyBudget: 17 }, universesFile: join(legacy, "universes.json") }));
    put(join(legacy, ".env"), 'FLEX_TOKEN="fake-flex"\nFLEX_QUERY_ID=111\nFLEX_TRADES_QUERY_ID=222\nMARKETDATA_API_TOKEN="fake-market"\nUNUSED_OML_KEY="must-not-copy"\n');
    put(join(legacy, "universes.json"), '{"universes":{"sample":["AAA"]}}');
    const history = (close: number) => JSON.stringify({ series: { TRADES: [{ date: "2026-09-29", close }] } });
    put(join(legacy, "data/market-history/aaa.json"), history(999));
    put(join(legacy, "data/market-history/ccc.json"), history(22));
    put(join(data, "market-history/aaa.json"), history(11));
    const xml = '<FlexQueryResponse><FlexStatements><FlexStatement toDate="20260929"><OpenPositions><OpenPosition symbol="AAA" assetCategory="STK" position="1"/></OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>';
    put(join(legacy, "data/latest.xml"), xml); put(join(legacy, "data/trades-latest.xml"), xml);
    put(join(legacy, "data/options-chain/AAA/2026-09-29.json"), JSON.stringify({ asOf: "2026-09-29T20:00:00Z", underlyingPrice: 100, greeksProvenance: { source: "provider" }, contracts: [{ occSymbol: "AAA301220C00100000", expiration: "2030-12-20", right: "C", strike: 100, openInterest: 10, gamma: .02, impliedVolatility: .3, quoteAsOf: "2026-09-29T20:00:00Z" }] }));
    put(join(legacy, "data/provider-usage/marketdata-app/2026-09-29.jsonl"), '{"observedAt":"2026-09-29T20:00:00Z","remaining":5000}\n');
    const { importLegacy } = await import("../../scripts/import-legacy");
    const first = importLegacy(), again = importLegacy(), local = JSON.parse(readFileSync(join(data, "desk.config.json"), "utf8"));
    const empty = join(data, "legacy-empty");
    const child = Bun.spawn([process.execPath, "test/fixtures/import-legacy-probe.ts", "read"], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, OML_DIR: empty }, stdout: "pipe", stderr: "pipe" });
    const read = JSON.parse(await new Response(child.stdout).text()); if (await child.exited) throw new Error("Owned reader failed");
    console.log(JSON.stringify({ first, again, read, mode: statSync(join(data, ".env")).mode & 0o777, keys: readFileSync(join(data, ".env"), "utf8").trim().split("\n").map(l => l.split("=")[0]), legacyRetained: readFileSync(join(legacy, "data/market-history/ccc.json"), "utf8") === history(22), empty: readdirSync(empty), sharedActive: local.omlDir === legacy, benchmark: local.benchmark, budget: local.marketdata.dailyBudget, membership: JSON.parse(readFileSync(local.universesFile, "utf8")), membershipOwned: local.universesFile === join(data, "sources", "universes.json") }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

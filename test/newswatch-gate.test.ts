import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { settledUSSessionDate } from "../src/data/volume";
import { advanceGate, evaluateGate, gateLine, gateSince, gateStatePath, gateSteps, gateUncoveredNews, gateTrigger, type GateDeps, type GateNews, type GateReading } from "../scripts/newswatch-gate";

const root = join(import.meta.dir, "..");
const NOW = Date.parse("2026-11-16T16:30:00Z"); // Monday 11:30 New York
const quietNews: GateNews = { items: [], totalItems: 0, coverage: [{ source: "SEC EDGAR", symbols: ["SYNA"], status: "ok", observedAt: "2026-11-16T16:29:00Z" }, { source: "SEC EDGAR", symbols: ["SYNB"], status: "ok", observedAt: "2026-11-16T16:28:00Z" }] };
function reading(prices: Record<string, number>, at = NOW - 3 * 60_000): GateReading {
  return { fetchedAt: new Date(at).toISOString(), netLiquidation: 1000, baseCurrency: "USD", fx: {},
    positions: Object.entries(prices).map(([symbol, marketPrice]) => ({ symbol, secType: "STK", currency: "USD", marketPrice, marketValue: 100 })) };
}
function deps(over: Partial<GateDeps> = {}): GateDeps {
  return { now: NOW, since: "2026-11-16T15:30:00.000Z", sinceBasis: "gate_state", reading: reading({ SYNA: 102, SYNB: 97 }),
    closes: () => [{ date: "2026-11-12", close: 90 }, { date: "2026-11-13", close: 100 }],
    news: async () => quietNews, alarms: () => [], ...over };
}

test("nothing new and every move under 5% skips, naming the largest move", async () => {
  const g = await evaluateGate(deps());
  expect(g.decision).toBe("skip");
  expect(g.largestMove).toMatchObject({ symbol: "SYNB", previousCloseDate: "2026-11-13" });
  expect(gateLine(g)).toBe("skip: no new filing or headline for 2 holdings since Nov 16, 10:30 ET, no holding moved 5% (largest move SYNB -3.0%), no agreed-price alarm due");
});

test("a new headline for a holding runs, and the trigger names it", async () => {
  const item = { headline: "Synthetic A signs supply deal", source: "GlobeNewswire", publishedAt: "2026-11-16T16:05:00Z", link: "https://issuer.example/deal", symbols: ["SYNA"] };
  const g = await evaluateGate(deps({ news: async () => ({ ...quietNews, items: [item], totalItems: 1 }) }));
  expect(g.decision).toBe("run");
  expect(gateLine(g)).toBe("run: 1 new filing or headline for SYNA");
  expect(gateTrigger(g)).toContain("- New since Nov 16, 10:30 ET: SYNA Synthetic A signs supply deal (GlobeNewswire, Nov 16, 11:05 ET) https://issuer.example/deal");
});

test("a move of 5% or more from the previous close runs", async () => {
  const g = await evaluateGate(deps({ reading: reading({ SYNA: 105, SYNB: 99 }) }));
  expect(g.decision).toBe("run");
  expect(g.moves.map(m => [m.symbol, Math.round(m.movePct * 10) / 10])).toEqual([["SYNA", 5]]);
  expect(gateTrigger(g)).toContain("- SYNA is +5.0% from its previous close (100 on 2026-11-13) at 105 in the saved account reading.");
});

test("each 5-point step runs once per holding per New York day, in either direction", async () => {
  const at = (prices: Record<string, number>, reached?: GateDeps["reached"]) => evaluateGate(deps({ reading: reading(prices), reached }));
  const first = await at({ SYNA: 106, SYNB: 99 });
  expect(first.decision).toBe("run");
  expect(first.steps).toEqual({ day: "2026-11-16", holdings: { SYNA: { up: 1, down: 0 } } });
  const held = await at({ SYNA: 108, SYNB: 99 }, first.steps);
  expect(held.decision).toBe("skip");
  expect(gateLine(held)).toBe("skip: no new filing or headline for 2 holdings since Nov 16, 10:30 ET, no holding moved a further 5% today (SYNA +8.0% already handled), no agreed-price alarm due");
  const ten = await at({ SYNA: 110, SYNB: 99 }, first.steps);
  expect(gateLine(ten)).toBe("run: SYNA +10.0% from the previous close");
  expect(ten.steps!.holdings.SYNA).toEqual({ up: 2, down: 0 });
  expect((await at({ SYNA: 105, SYNB: 99 }, ten.steps)).decision).toBe("skip");
  const turned = await at({ SYNA: 94, SYNB: 99 }, ten.steps);
  expect(gateLine(turned)).toBe("run: SYNA -6.0% from the previous close");
  expect(turned.steps!.holdings.SYNA).toEqual({ up: 2, down: 1 });
  // A run started by news still lists a handled move, marked as handled.
  const news = await evaluateGate(deps({ reading: reading({ SYNA: 106, SYNB: 99 }), reached: first.steps,
    news: async () => ({ ...quietNews, items: [{ headline: "Synthetic B update", source: "SEC EDGAR", publishedAt: "2026-11-16T16:05:00Z", link: "https://sec.example/b", symbols: ["SYNB"] }], totalItems: 1 }) }));
  expect(gateLine(news)).toBe("run: 1 new filing or headline for SYNB");
  expect(gateTrigger(news)).toContain("at 106 in the saved account reading; an earlier run today already handled this 5% step.");
  expect((await at({ SYNA: 106, SYNB: 99 }, { day: "2026-11-13", holdings: { SYNA: { up: 3, down: 3 } } })).decision).toBe("run");
});

test("published steps merge into the gate state, keep the furthest step and reset with a new day", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-gate-steps-"));
  try {
    mkdirSync(join(dir, "logs"));
    advanceGate(dir, "2026-11-16T15:30:00Z", "run", NOW, { day: "2026-11-16", holdings: { SYNA: { up: 2, down: 0 } } });
    advanceGate(dir, "2026-11-16T14:30:00Z", "run", NOW, { day: "2026-11-16", holdings: { SYNA: { up: 1, down: 1 }, SYNB: { up: 0, down: 1 } } });
    advanceGate(dir, "2026-11-16T16:30:00Z", "skip", NOW);
    expect(gateSteps(dir)).toEqual({ day: "2026-11-16", holdings: { SYNA: { up: 2, down: 1 }, SYNB: { up: 0, down: 1 } } });
    expect(gateSince(dir, NOW).since).toBe("2026-11-16T16:30:00.000Z");
    advanceGate(dir, "2026-11-17T14:30:00Z", "run", NOW + 864e5, { day: "2026-11-17", holdings: { SYNB: { up: 1, down: 0 } } });
    advanceGate(dir, "2026-11-16T17:30:00Z", "run", NOW + 864e5, { day: "2026-11-16", holdings: { SYNC: { up: 1, down: 0 } } });
    expect(gateSteps(dir)).toEqual({ day: "2026-11-17", holdings: { SYNB: { up: 1, down: 0 } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("no successful news source runs the model and says which companies are unchecked", async () => {
  const failing = await evaluateGate(deps({ news: async () => ({ ...quietNews, coverage: [{ source: "SEC EDGAR", symbols: ["SYNA"], status: "error", error: "HTTP 503" }, { source: "SEC EDGAR", symbols: ["SYNB"], status: "error", error: "HTTP 503" }] }) }));
  expect(failing.decision).toBe("run");
  expect(failing.cannotTell).toEqual(["no news source checked for SYNA", "no news source checked for SYNB"]);
  const thrown = await evaluateGate(deps({ news: async () => { throw new Error("Synthetic outage"); } }));
  expect(thrown.cannotTell).toEqual(["no news source checked for SYNA", "no news source checked for SYNB"]);
});

test("an uncovered company runs once per New York day, persists that mark and exempts funds and crypto", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-gate-uncovered-"));
  try {
    mkdirSync(join(dir, "logs"));
    for (const status of ["not_registered", "error"]) {
      const input = deps({ news: async () => ({ ...quietNews, coverage: [
        { source: "SEC EDGAR", symbols: ["SYNA"], status },
        { source: "Issuer IR", symbols: ["SYNA"], status: "not_reviewed" },
        { source: "SEC EDGAR", symbols: ["SYNB"], status: "ok", observedAt: "2026-11-16T16:29:00Z" },
      ] }) });
      const first = await evaluateGate(input);
      expect(first.decision).toBe("run");
      expect(first.cannotTell).toEqual(["no news source checked for SYNA"]);
      advanceGate(dir, first.newsThrough, "run", NOW, first.steps, first.uncoveredNews);
      const later = await evaluateGate({ ...input, uncoveredNews: gateUncoveredNews(dir) });
      expect(later.decision).toBe("skip");
      expect(later.unchecked).toEqual([{ symbol: "SYNA", weightPct: 10, why: "no news source checked for SYNA" }]);
      const tomorrow = await evaluateGate({ ...input, now: NOW + 864e5, uncoveredNews: gateUncoveredNews(dir) });
      expect(tomorrow.cannotTell).toContain("no news source checked for SYNA");
    }
    const exempt = await evaluateGate(deps({ news: async () => ({ items: [], totalItems: 0, coverage: [] }), instruments: {
      SYNA: { name: "Synthetic fund", kind: "fund", currency: "USD" }, SYNB: { name: "Synthetic coin", kind: "crypto", currency: "USD" },
    } }));
    expect(exempt.decision).toBe("skip");
    expect(exempt.cannotTell).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Monday requires Friday's close even when Thursday's unchanged price is present", async () => {
  const input = deps({ reading: reading({ SYNA: 100 }), closes: () => [{ date: "2026-11-12", close: 100 }] });
  const missing = await evaluateGate(input);
  expect(missing.decision).toBe("run");
  expect(missing.cannotTell).toEqual(["SYNA (10.0% of the portfolio): no previous close for 2026-11-13 in local history"]);
  expect(missing.largestMove).toBeUndefined();
  const covered = await evaluateGate({ ...input, closes: () => [{ date: "2026-11-12", close: 100 }, { date: "2026-11-13", close: 110 }] });
  expect(covered.largestMove?.movePct).toBeCloseTo(-9.09, 2);
});

test("a source the desk paused after a refusal is a listed gap, not a reason to run", async () => {
  const g = await evaluateGate(deps({ news: async () => ({ ...quietNews, sourcePauses: [{ source: "GlobeNewswire", until: "2026-11-17T15:30:00Z" }],
    coverage: [...quietNews.coverage, { source: "GlobeNewswire", symbols: ["SYNA"], status: "error", error: "GlobeNewswire blocked the desk" }] }) }));
  expect(g.decision).toBe("skip");
  expect(gateLine(g)).toEndWith("; GlobeNewswire is paused after refusing the desk until Nov 17, 10:30 ET, so its releases were not checked");
});

test("missing or stale account readings, unknown alarms and pending alarms run", async () => {
  expect(gateLine(await evaluateGate(deps({ reading: undefined })))).toBe("run: could not tell: no saved account reading");
  expect(gateLine(await evaluateGate(deps({ reading: reading({ SYNA: 100 }, NOW - 45 * 60_000) })))).toBe("run: could not tell: the newest saved account reading is 45 minutes old");
  expect(gateLine(await evaluateGate(deps({ alarms: () => ["SYNB", "SYNB"] })))).toBe("run: agreed-price alarm due for SYNB");
  expect(gateLine(await evaluateGate(deps({ alarms: () => { throw new Error("busy"); } })))).toBe("run: could not tell: the price-watch journal could not be read for pending alarms");
});

test("holdings without a previous close run only when they are at least 1% of the portfolio", async () => {
  const r = reading({ SYNA: 101 });
  r.positions.push({ symbol: "DEAD", secType: "STK", currency: "USD", marketPrice: 0.001, marketValue: 0.01 },
    { symbol: "SYNC 270115C00010000", secType: "OPT", currency: "USD", marketPrice: 1, marketValue: 5, option: { underlying: "SYNC" } });
  const closes = (s: string) => s === "SYNA" ? [{ date: "2026-11-13", close: 100 }] : [];
  const news = async () => ({ ...quietNews, coverage: [{ source: "SEC EDGAR", symbols: ["SYNA", "DEAD", "SYNC", "SYND"], status: "ok" }] });
  const small = await evaluateGate(deps({ reading: r, closes, news }));
  expect(small.decision).toBe("skip");
  expect(small.unchecked.map(u => u.symbol)).toEqual(["DEAD", "SYNC"]);
  r.positions.push({ symbol: "SYND", secType: "STK", currency: "USD", marketPrice: 10, marketValue: 30 });
  expect(gateLine(await evaluateGate(deps({ reading: r, closes, news })))).toBe("run: could not tell: SYND (3.0% of the portfolio): no previous close for 2026-11-13 in local history");
  const old = await evaluateGate(deps({ reading: reading({ SYNA: 101 }), closes: () => [{ date: "2026-11-02", close: 100 }] }));
  expect(old.cannotTell).toEqual(["SYNA (10.0% of the portfolio): no previous close for 2026-11-13 in local history"]);
});

test("since comes from the gate state, else the last successful newswatch start, and only moves forward", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-gate-state-"));
  try {
    mkdirSync(join(dir, "logs"));
    expect(gateSince(dir, NOW)).toEqual({ since: "2026-11-15T16:30:00.000Z", sinceBasis: "last_24h" });
    writeFileSync(join(dir, "logs/runs.jsonl"), [
      { job: "newswatch", startedAt: "2026-11-16T14:30:00Z", endedAt: "2026-11-16T14:33:00Z", exitCode: 0 },
      { job: "newswatch", startedAt: "2026-11-16T15:30:00Z", endedAt: "2026-11-16T15:31:00Z", exitCode: 7 },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    expect(gateSince(dir, NOW)).toEqual({ since: "2026-11-16T14:30:00.000Z", sinceBasis: "last_newswatch" });
    advanceGate(dir, "2026-11-16T15:30:00Z", "skip", NOW);
    advanceGate(dir, "2026-11-16T14:30:00Z", "run", NOW);
    expect(gateSince(dir, NOW)).toEqual({ since: "2026-11-16T15:30:00.000Z", sinceBasis: "gate_state" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// run-job.sh end to end with invented data: a fresh saved reading, local closes and a cached SEC ticker
// list and empty feeds for the holding, so the news check makes no request. A proxy that refuses all connections
// turns any request into a gate error (a run), so a skip proves no outside call was needed.
const ny = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ms));
async function newswatch(price: number, engineExit = 0) {
  const home = mkdtempSync(join(tmpdir(), "desk-gate-run-")), bin = join(home, ".local/bin"), data = join(home, "data"), calls = join(home, "engine-calls");
  mkdirSync(bin, { recursive: true }); mkdirSync(join(data, "account-readings"), { recursive: true }); mkdirSync(join(data, "market-history"), { recursive: true }); mkdirSync(join(data, "cache/sec"), { recursive: true }); mkdirSync(join(data, "cache/news"), { recursive: true });
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nimport {appendFileSync} from "node:fs";\nappendFileSync(${JSON.stringify(calls)}, JSON.stringify({stdin: await Bun.stdin.text()})+"\\n");\nconsole.log("QUIET");process.exit(${engineExit});\n`, { mode: 0o700 });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ ibkr: { account: "SYNTHETIC" } }));
  const at = Date.now() - 60_000;
  writeFileSync(join(data, "account-readings", `${new Date(at).toISOString().replaceAll(":", "-")}.json`), JSON.stringify({ account: "SYNTHETIC", fetchedAt: new Date(at).toISOString(), accounts: 1,
    baseCurrency: "USD", netLiquidation: 1000, totalCash: 500, fx: {}, fills: [], positions: [{ symbol: "SYNQ", secType: "STK", currency: "USD", quantity: 10, marketPrice: price, marketValue: 10 * price, avgCost: 90, unrealizedPnl: 0 }] }));
  writeFileSync(join(data, "market-history/synq.json"), JSON.stringify({ series: { TRADES: [{ date: settledUSSessionDate(`${ny(at)}T12:00:00Z`), close: 100 }] } }));
  writeFileSync(join(data, "cache/sec/company_tickers.json"), JSON.stringify({ at: Date.now(), text: JSON.stringify({ 0: { ticker: "SYNQ", cik_str: 1, title: "Synthetic Q Corp" } }) }));
  for (const [url, xml] of [["https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000000001&owner=include&count=100&output=atom", "<feed></feed>"], ["https://www.globenewswire.com/RssFeed/keyword/synthetic%20q/feedTitle/news", "<rss></rss>"]]) {
    writeFileSync(join(data, "cache/news", createHash("sha256").update(url!).digest("hex") + ".json"), JSON.stringify({ at, xml }));
  }
  try {
    const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, PATH: `${bin}:${process.env.PATH}`, DESK_DATA_DIR: data, OML_DIR: join(home, "legacy"),
      DESK_ENV_FILE: join(home, "empty.env"), DESK_JOB_ENGINE: "claude", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" };
    for (const name of ["COPLORA_ENGINE", "DESK_JOB_MODEL", "DESK_JOB_EFFORT", "DESK_PRICE_WATCH_SCHEDULED"]) delete env[name];
    const child = Bun.spawn(["bash", "scripts/run-job.sh", "newswatch"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const record = readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).at(-1);
    const state = existsSync(gateStatePath(data)) ? JSON.parse(readFileSync(gateStatePath(data), "utf8")) : undefined;
    const engine = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
    const notes = existsSync(join(data, "notes")) ? readdirSync(join(data, "notes")).filter(n => n.endsWith(".md")) : [];
    return { code, out, record, state, engine, notes, feedAt: new Date(at).toISOString() };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test("run-job.sh skips newswatch with no model call and no note when nothing happened", async () => {
  const r = await newswatch(102);
  expect(r.code).toBe(0); expect(r.engine).toEqual([]); expect(r.notes).toEqual([]);
  expect(r.out).toContain("newswatch gate skip: no new filing or headline for 1 holding since");
  expect(r.out).toContain("largest move SYNQ +2.0%");
  expect(r.record).toMatchObject({ job: "newswatch", exitCode: 0, outcome: "skipped", notePaths: [] });
  expect(r.state).toMatchObject({ since: r.feedAt, outcome: "skip" });
}, 30000);

test("run-job.sh runs newswatch on a 5% move, hands the model the trigger and advances only after it finishes", async () => {
  const r = await newswatch(106);
  expect(r.code).toBe(0); expect(r.out).toContain("newswatch gate run: SYNQ +6.0% from the previous close");
  expect(r.engine).toHaveLength(1);
  expect(r.engine[0].stdin).toContain("- SYNQ is +6.0% from its previous close (100 on");
  expect(r.record).toMatchObject({ exitCode: 0, outcome: "ok" });
  expect(r.state).toMatchObject({ since: r.feedAt, outcome: "run", moveSteps: { holdings: { SYNQ: { up: 1, down: 0 } } } });
  const failed = await newswatch(106, 7);
  expect(failed.code).toBe(7); expect(failed.engine).toHaveLength(1); expect(failed.state).toBeUndefined();
}, 60000);

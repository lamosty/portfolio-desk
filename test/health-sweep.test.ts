import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bandRunStatus, HEALTH_STORES, healthFindings, saveHealthSweep, summaryHealthLine, sweepHealth, type StoreRule } from "../src/health-sweep";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";

const root = () => mkdtempSync(join(tmpdir(), "desk-health-fixture-"));
const put = (r: string, f: string, value: unknown) => { mkdirSync(join(r, f, ".."), { recursive: true }); writeFileSync(join(r, f), JSON.stringify(value)); };
const now = "2026-12-03T15:00:00Z";
test("missing and unreadable agreements remain health faults", () => {
  const r = root();
  expect(sweepHealth(r, now, []).find(row => row.id === "agreements-gate")).toMatchObject({ state: "empty", reason: "Agreements store is missing or unavailable." });
  writeFileSync(join(r, "agreements.json"), "{invalid");
  expect(sweepHealth(r, now, []).find(row => row.id === "agreements-gate")).toMatchObject({ state: "stopped" });
});
const favorites = (r: string) => put(r, "owner-watchlist.json", {
  version: 1, name: "Fictional Favorites",
  source: { note: "fictional.md", asOf: "2026-12-01", sha256: "a".repeat(64), method: "saved_screenshot_transcription", omissions: ["Fictional unavailable row"] },
  entries: ["FICT", "FICY"].map(symbol => ({ id: symbol, label: symbol, sourceSymbol: symbol, symbol, kind: "stock", venue: "US", currency: "USD", status: "supported", reason: "Fictional US listing" })),
});
test("each recurring store has a declared cadence and no private installation path", () => {
  expect(HEALTH_STORES).toHaveLength(20);
  expect(HEALTH_STORES.find(r => r.id === "results-dates")).toMatchObject({ path: "logs/results-dates-status.json", cadence: "day", date: "finishedAt" });
  expect(HEALTH_STORES.find(r => r.id === "key-news-watch")).toMatchObject({ path: "key-news-watch.json", date: "lastSuccessAt", today: true });
  expect(HEALTH_STORES.find(r => r.id === "costly-key-watch")).toMatchObject({ path: "costly-key-watch.json", date: "lastSuccessAt", today: true });
  expect(HEALTH_STORES.every(r => !r.path.startsWith("/") && !!r.date && !!r.cadence)).toBe(true);
});
test("key news uses the newest successful feed even without a headline feed", () => {
  const r = root(), rules = HEALTH_STORES.filter(rule => rule.id === "key-news-watch");
  const fresh = Date.parse(now), old = fresh - 86400000;
  for (const [main, search, core] of [[null, null, fresh], [old, fresh, old], [fresh, old, old]]) {
    put(r, "key-news-watch.json", { lastSuccessAt: main, search: { lastSuccessAt: search }, core: { lastSuccessAt: core } });
    expect(sweepHealth(r, now, rules)[0]).toMatchObject({ state: "current", lastDate: now.slice(0, 10) });
  }
});
test("session-summary health ignores cuts of lower priorities", () => {
  expect(summaryHealthLine({ projection: { overTarget: false, cut: { p0: 12, p1: 8, p2: 0, p3: 0 } } })).toBeUndefined();
});
test("session-summary health counts both higher priorities and reports an unavoidable floor", () => {
  expect(summaryHealthLine({ projection: { overTarget: false, cut: { p0: 12, p1: 8, p2: 2, p3: 3 } } }))
    .toBe("Session summary: 5 higher-priority rows cut; protected parts have outgrown the allowance");
  expect(summaryHealthLine({ projection: { overTarget: true, cut: { p0: 0, p1: 0, p2: 0, p3: 0 } } })).toContain("0 higher-priority rows cut");
});
test("session-summary build failures retain the error message", () => {
  expect(summaryHealthLine({ error: new Error("Fictional page failure") })).toBe("Session summary could not be built: Fictional page failure");
});
test("session-summary findings use the sweep's existing saving and deduplication", () => {
  const r = root(), summary = { projection: { overTarget: false, cut: { p0: 0, p1: 0, p2: 2, p3: 1 } } };
  const lines = healthFindings(sweepHealth(r, now, [], {}, summary)).lines;
  expect(lines).toHaveLength(2); expect(lines.find(line => line.startsWith("session-summary:"))).toContain("3 higher-priority rows cut");
  expect(saveHealthSweep(r, now, summary)).toContain(lines.find(line => line.startsWith("session-summary:"))!);
  expect(saveHealthSweep(r, now, summary).some(line => line.startsWith("session-summary:"))).toBe(false);
  expect(HEALTH_STORES).toHaveLength(20);
});
test("stopped, empty, malformed and deliberate pause are distinct; findings deduplicate and recover", () => {
  const r = root(); put(r, "old.json", { at: "2026-10-30" }); writeFileSync(join(r, "bad.json"), "{");
  const rules: StoreRule[] = ["old", "empty", "bad", "pause"].map(id => ({ id, path: `${id}.json`, date: "at", cadence: "session" }));
  const rows = sweepHealth(r, now, rules, { pauses: { pause: { reason: "Fictional deliberate pause" } } });
  expect(rows.map(r => r.state)).toEqual(["stopped", "empty", "invalid", "paused", "empty"]);
  const a = healthFindings(rows); expect(a.lines).toHaveLength(4); expect(a.lines[0]).toContain("2026-10-30");
  expect(healthFindings(rows, a.signatures).lines).toEqual([]);
  put(r, "old.json", { at: "2026-12-02" });
  const recovery = healthFindings(sweepHealth(r, now, rules, {}), a.signatures);
  expect(recovery.signatures).not.toHaveProperty("old");
  put(r, "old.json", { at: "2026-10-30" }); expect(healthFindings(sweepHealth(r, now, rules, {}), recovery.signatures).lines.some(l => l.startsWith("old:"))).toBe(true);
});
test("waiting counts weekly runs, not days, and warns on the first; success resets it", () => {
  const a = bandRunStatus(undefined, "2026-11-30T07:00:00Z", "waiting");
  const same = bandRunStatus(a, "2026-11-30T09:00:00Z", "waiting"); expect(same.waitingRuns).toBe(1);
  const b = bandRunStatus(same, "2026-12-07T07:00:00Z", "waiting"); expect(b.waitingRuns).toBe(2);
  expect(bandRunStatus(b, "2026-12-14T07:00:00Z", "ok").waitingRuns).toBe(0);
  const r = root(); put(r, "logs/btc-band-rule-status.json", a);
  const rule = HEALTH_STORES.filter(r => r.id === "bitcoin-band-rule");
  expect(sweepHealth(r, "2026-12-03T15:00:00Z", rule, {})[0]).toMatchObject({ state: "stopped", reason: "waiting on 1 consecutive run" });
  put(r, "logs/btc-band-rule-status.json", b);
  expect(sweepHealth(r, "2026-12-07T15:00:00Z", rule, {})[0]?.reason).toContain("2 consecutive runs");
});
test("one waiting weekly band run is a stopped row at once, also from an older status file without a count, and is reported once", () => {
  const r = root(), rule = HEALTH_STORES.filter(r => r.id === "bitcoin-band-rule"), at = "2032-03-08T15:00:00Z";
  put(r, "logs/btc-band-rule-status.json", { checkedAt: "2032-03-08T07:00:00Z", status: "waiting", message: "Bitcoin band rule: fictional stop." });
  const first = sweepHealth(r, at, rule, {});
  expect(first[0]?.state).toBe("stopped"); expect(first[0]?.reason?.startsWith("waiting on ")).toBe(true);
  const found = healthFindings(first); expect(found.lines).toHaveLength(2);
  put(r, "logs/btc-band-rule-status.json", { checkedAt: "2032-03-15T07:00:00Z", status: "waiting", waitingRuns: 2 });
  const second = sweepHealth(r, "2032-03-15T15:00:00Z", rule, {});
  expect(second[0]).toMatchObject({ state: "stopped", reason: "waiting on 2 consecutive runs" });
  expect(healthFindings(second, found.signatures).lines).toEqual([]);
  put(r, "logs/btc-band-rule-status.json", { checkedAt: "2032-03-08T07:00:00Z", status: "ok", waitingRuns: 0 });
  expect(sweepHealth(r, at, rule, {})[0]?.state).toBe("current");
  put(r, "logs/btc-band-rule-status.json", { checkedAt: "2032-03-08T07:00:00Z", status: "waiting", waitingRuns: 1 });
  expect(sweepHealth(r, at, rule, {}, undefined)[0]?.state).toBe("stopped");
  expect(sweepHealth(r, at, rule, { pauses: { "bitcoin-band-rule": { reason: "Fictional deliberate pause" } } })[0]?.state).toBe("paused");
});
test("each holder series must advance", () => {
  const r = root();
  put(r, "btc-holders.json", { series: { a: [["2026-12-02", 1]], b: [["2026-12-02", 2]], c: [["2026-11-30", 3]] } });
  const rows = sweepHealth(r, now, HEALTH_STORES.filter(r => r.id === "bitcoin-holders"), {});
  expect(rows.filter(r => r.id !== "agreements-gate").map(r => r.lastDate)).toEqual(["2026-11-30"]); expect(rows[0]?.state).toBe("stopped");
  // The holder source publishes a day behind: series that all end two days back are current.
  put(r, "btc-holders.json", { series: { a: [["2026-12-01", 1]], b: [["2026-12-01", 2]], c: [["2026-12-01", 3]] } });
  expect(sweepHealth(r, now, HEALTH_STORES.filter(r => r.id === "bitcoin-holders"), {})[0]).toMatchObject({ lastDate: "2026-12-01", state: "current" });
});
test("core desk-view failures and fresh sold-line findings enter the same lead-only deduplication", () => {
  const r = root();
  initAgreements(r, emptyAgreementsStore(now), { actor: "test", source: "synthetic", now });
  put(r, "level-watch-status.json", { asOf: now, noLongerHeld: ["FICT"] });
  expect(healthFindings(sweepHealth(r, now, [], {})).lines).toEqual(expect.arrayContaining([expect.stringContaining("desk-view: invalid"), expect.stringContaining("sell-line:FICT")]));
});
test("the recurring whole-universe collector proves Favorites coverage without requiring unrelated symbols", () => {
  const r = root(), rules = HEALTH_STORES.filter(r => r.id === "watchlist-bars");
  favorites(r);
  put(r, "logs/collect-bars-watchlist-status.json", { through: "2026-10-15", completeSymbols: ["FICT"] });
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", completeSymbols: ["FICT", "FICY"], coverage: { completeSymbols: 2, unresolvedSymbols: 9 } });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ lastDate: "2026-12-02", state: "current" });
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", completeSymbols: ["FICT"], coverage: { completeSymbols: 1, unresolvedSymbols: 0 } });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "stopped", reason: "1 Favorites symbols still have unresolved daily-bar coverage" });
});
test("Favorites require saved membership and completed collection, not a dry run or old one-off status", () => {
  const r = root(), rules = HEALTH_STORES.filter(r => r.id === "watchlist-bars");
  put(r, "logs/collect-bars-watchlist-status.json", { through: "2026-12-02", completeSymbols: ["FICT", "FICY"] });
  expect(sweepHealth(r, now, rules, {})[0]?.state).toBe("empty");
  favorites(r);
  expect(sweepHealth(r, now, rules, {})[0]?.state).toBe("stopped");
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", dryRun: true, completeSymbols: ["FICT", "FICY"] });
  expect(sweepHealth(r, now, rules, {})[0]?.state).toBe("stopped");
  put(r, "logs/collect-bars-status.json", { through: "2026-11-30", completeSymbols: ["FICT", "FICY"] });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "stopped", lastDate: "2026-11-30" });
});
test("a stalled price history in the collector's status is a stopped row; an empty list, an older status file or an unreadable one adds none", () => {
  const r = root(), stalled = (rows: ReturnType<typeof sweepHealth>) => rows.filter(row => row.id.startsWith("stalled-history:"));
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", completeSymbols: ["FICT"], stalledHistories: [{ symbol: "FICX", lastBar: "2026-11-20" }, { symbol: "FICZ", lastBar: null }] });
  expect(stalled(sweepHealth(r, now, [], {}))).toEqual([
    { id: "stalled-history:FICX", lastDate: "2026-11-20", expected: "2026-12-02", state: "stopped", reason: "price history has had no new bar for more than 7 days" }]);
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", completeSymbols: ["FICT"], stalledHistories: [] });
  expect(stalled(sweepHealth(r, now, [], {}))).toEqual([]);
  put(r, "logs/collect-bars-status.json", { through: "2026-12-02", completeSymbols: ["FICT"] });
  expect(stalled(sweepHealth(r, now, [], {}))).toEqual([]);
  writeFileSync(join(r, "logs/collect-bars-status.json"), "{");
  expect(stalled(sweepHealth(r, now, [], {}))).toEqual([]);
});
test("a name that never had a bar is an empty no-history row reported once; a stopped history stays stalled; a current one adds nothing", () => {
  const r = root(), mine = (lines: string[]) => lines.filter(l => /^(stalled-history|no-price-history):/.test(l));
  const status = (through: string, stalledHistories: unknown[]) => put(r, "logs/collect-bars-status.json", { through, completeSymbols: ["FICT"], stalledHistories });
  // FICT is current, so the collector does not list it; FICX stopped; FICZ never had a bar.
  status("2026-12-02", [{ symbol: "FICX", lastBar: "2026-11-20" }, { symbol: "FICZ", lastBar: null }]);
  const rows = sweepHealth(r, now, [], {}).filter(row => /^(stalled-history|no-price-history):/.test(row.id));
  expect(rows).toEqual([
    { id: "stalled-history:FICX", lastDate: "2026-11-20", expected: "2026-12-02", state: "stopped", reason: "price history has had no new bar for more than 7 days" },
    { id: "no-price-history:FICZ", lastDate: null, expected: "2026-12-02", state: "empty", reason: "no price bar has ever been saved; it may have no price source" }]);
  expect(mine(saveHealthSweep(r, now))).toEqual([
    "stalled-history:FICX: stopped; last date 2026-11-20; expected 2026-12-02; price history has had no new bar for more than 7 days.",
    "no-price-history:FICZ: empty; last date none; expected 2026-12-02; no price bar has ever been saved; it may have no price source."]);
  // The next day repeats neither; a manual batch that leaves FICZ out, then its return, does not report it again.
  status("2026-12-03", [{ symbol: "FICX", lastBar: "2026-11-20" }, { symbol: "FICZ", lastBar: null }]);
  expect(mine(saveHealthSweep(r, "2026-12-04T15:00:00Z"))).toEqual([]);
  status("2026-12-04", [{ symbol: "FICX", lastBar: "2026-11-20" }]);
  expect(mine(saveHealthSweep(r, "2026-12-05T15:00:00Z"))).toEqual([]);
  status("2026-12-05", [{ symbol: "FICX", lastBar: "2026-11-20" }, { symbol: "FICZ", lastBar: null }]);
  expect(mine(saveHealthSweep(r, "2026-12-06T15:00:00Z"))).toEqual([]);
});
test("deep daily and weekly histories are retained archives, so an old fetch date is not a stopped collector", () => {
  const r = root(), rules = HEALTH_STORES.filter(r => ["long-bars", "weekly-history"].includes(r.id));
  for (const rule of rules) for (const symbol of ["FICT", "FICY"]) put(r, `${rule.path}/${symbol}.json`, { fetchedAt: "2026-11-01", collectedAt: "2026-11-01" });
  expect(sweepHealth(r, now, rules, {}).map(r => r.state)).toEqual(["current", "current", "empty"]);
  put(r, "long-bars/FICY.json", { fetchedAt: "2026-12-04" });
  // A fresh file cannot hide corrupt/future data in another retained instrument.
  expect(sweepHealth(r, now, rules.slice(0, 1), {})[0]?.state).toBe("invalid");
});
test("report-date health follows full mapped coverage, not old retained unmapped routes", () => {
  const r = root(), rules = HEALTH_STORES.filter(r => r.id === "report-dates");
  put(r, "report-dates/FICT.json", { collectedAt: "2026-10-01" });
  put(r, "report-dates/collections/2026-11-25.json", { at: "2026-11-25", symbols: 4, saved: 3, errors: [{ reason: "No SEC ticker mapping (fictional fund)." }], networkStopped: false });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "stopped", lastDate: "2026-11-25" });
  put(r, "report-dates/collections/2026-12-01.json", { at: "2026-12-01", symbols: 4, saved: 3, unmapped: 1, failed: 0, complete: true, errors: [{ reason: "No SEC ticker mapping (fictional fund)." }], networkStopped: false });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "current", lastDate: "2026-12-01" });
  put(r, "report-dates/collections/2026-12-02.json", { at: "2026-12-02", symbols: 4, saved: 1, unmapped: 1, failed: 2, complete: false, errors: [{ reason: "No SEC ticker mapping (fictional fund)." }, { reason: "SEC unavailable" }, { reason: "SEC unavailable" }], networkStopped: true });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "stopped", lastDate: "2026-12-01" });
});
test("account freshness comes from the newest retained success even after a failed attempt", () => {
  const r = root(), rules = HEALTH_STORES.filter(r => r.id === "account-refresh");
  put(r, "account-refresh-status.json", { checkedAt: now, status: "broker not connected" });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "empty", lastDate: null });
  put(r, "account-readings/2026-11-01T10-00-00.000Z.json", { fetchedAt: "2026-11-01T10:00:00.000Z" });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "stopped", lastDate: "2026-11-01" });
  put(r, "account-readings/2026-12-03T10-00-00.000Z.json", { fetchedAt: "2026-12-03T10:00:00.000Z" });
  expect(sweepHealth(r, now, rules, {})[0]).toMatchObject({ state: "current", lastDate: "2026-12-03" });
  put(r, "account-readings/2026-12-04T10-00-00.000Z.json", { fetchedAt: "2026-12-04T10:00:00.000Z" });
  expect(sweepHealth(r, now, rules, {})[0]?.state).toBe("invalid");
  put(r, "account-readings/2026-12-04T10-00-00.000Z.json", { fetchedAt: "2026-12-03T10:00:00.000Z" });
  expect(sweepHealth(r, now, rules, {})[0]?.state).toBe("invalid");
});
test("the watcher's dry flag runs the CLI without diary or notice-state writes", async () => {
  const r = root(); put(r, "desk.config.json", { benchmark: "SPY", ibkr: { timeoutMs: 25 } });
  const p = Bun.spawn(["bun", join(import.meta.dir, "../scripts/health-sweep.ts")], {
    env: { ...process.env, DESK_DATA_DIR: r, OML_DIR: join(r, "sources"), JOB_WATCH_DRY: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(exit).toBe(0); expect(out).toContain("theme-strength: empty"); expect(err).toBe("");
  expect(existsSync(join(r, "diary.jsonl"))).toBe(false); expect(existsSync(join(r, "health-sweep-status.json"))).toBe(false);
});

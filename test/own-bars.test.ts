import { expect, test } from "bun:test";
import { join } from "node:path";
async function probe(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/own-bars-probe.ts", mode], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0); if (err) throw new Error("Synthetic bar fixture wrote stderr");
  return JSON.parse(out);
}

test("EchoStar's retired ticker uses ECHO at both providers while retaining SATS history and coverage", async () => {
  for (const mode of ["rename-broker", "rename-fallback"]) {
    const r = await probe(mode);
    expect(r.result.first.newGaps).toEqual([]);
    expect(r.result.first.results[0]).toMatchObject({ symbol: "SATS", status: "updated", added: 1 });
    expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
    expect(r.result.own[0].provenance.source).toBe("synthetic-owned");
    expect(r.result.aliasFile).toBe(false);
    if (mode === "rename-broker") { expect(r.calls[0].symbol).toBe("ECHO"); expect(r.requests).toEqual([]); }
    else expect(r.requests[0].symbol).toBe("ECHO");
  }
});

test("default collection retains imported wide names outside current themes", async () => {
  const r = await probe("imported-wide");
  expect(r.result.first.estimate.symbols).toBe(32);
  expect(r.result.first.estimate.pendingSymbols).toBe(5);
  expect(r.result.first.estimate.incrementalSymbols).toBe(1);
  expect(r.result.first.estimate.marketdataFallbackCredits).toBe(5);
  expect(r.calls).toEqual([]);
  expect(r.requests).toEqual([]);
});

test("unsupported open-idea symbols are reported without stopping valid daily collection", async () => {
  const r = await probe("invalid-idea");
  expect(r.result.error).toBeUndefined();
  expect(r.result.first.skippedSymbols).toEqual(["HG=F", "SI=F", "^GSPC"].map(symbol => ({ symbol, reason: "Invalid bar symbol." })));
  expect(r.result.status.skippedSymbols).toEqual(r.result.first.skippedSymbols);
  expect(r.result.first.results.find((row: any) => row.symbol === "AAA")).toMatchObject({ status: "updated", asOf: "2026-09-30" });
  expect(r.calls.every((row: any) => !["HG=F", "SI=F", "^GSPC"].includes(row.symbol))).toBe(true);
  expect(r.result.own).toHaveLength(3);
});

test("dry runs report unsupported ideas without provider traffic or a status write", async () => {
  const r = await probe("invalid-idea-dry");
  expect(r.result.error).toBeUndefined(); expect(r.result.first.skippedSymbols).toHaveLength(3);
  expect(r.connections).toBe(0); expect(r.calls).toEqual([]); expect(r.requests).toEqual([]);
  expect(r.result.status).toBeNull(); expect(r.result.own).toEqual([]);
});

test("explicit unsupported symbols still reject the entire batch before provider traffic or bar/status writes", async () => {
  const r = await probe("invalid-idea-explicit");
  expect(r.result.error).toBe("Invalid bar symbol."); expect(r.result.first).toBeUndefined();
  expect(r.connections).toBe(0); expect(r.calls).toEqual([]); expect(r.requests).toEqual([]);
  expect(r.result.status).toBeNull(); expect(r.result.own).toEqual([]);
});

test("weekly, configured and stored invalid symbols also survive legacy status migration as explicit skips", async () => {
  const r = await probe("invalid-idea-migrate");
  expect(r.result.error).toBeUndefined();
  expect(r.result.first.skippedSymbols.map((row: any) => row.symbol).sort()).toEqual(["BAD=CONFIG", "BAD=STORED", "BAD=WEEKLY", "HG=F", "SI=F", "^GSPC"].sort());
  expect(r.result.status.skippedSymbols).toEqual(r.result.first.skippedSymbols);
  expect(r.result.first.results.some((row: any) => row.symbol === "AAA" && row.status === "updated")).toBe(true);
});

test("owned history/provenance stays on one price basis while legacy-only symbols and discovery survive", async () => {
  const r = (await probe("reader")).result;
  expect(r.rows.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 11]]);
  expect(r.rows[0]).toEqual({ date: "2026-09-29", open: 10, high: 13, low: 9, close: 11, volume: 1234, complete: true, volumeComplete: true, provenance: { source: "synthetic-owned", fetchedAt: "2026-09-29T22:00:00.000Z", adjustment: "split-adjusted price; dividends unadjusted", session: "unknown" } });
  expect(r.symbols).toEqual(["AAA", "BENCH", "CCC"]); expect(r.legacyOnly[0].close).toBe(22); expect(r.owned).toHaveLength(1);
});

test("an owned-only checkout supplies bars, full history and discovery without an OML source", async () => {
  const r = (await probe("standalone")).result;
  expect(r.symbols).toEqual(["AAA"]); expect(r.rows).toEqual(r.history);
  expect(r.rows[0]).toMatchObject({ date: "2026-09-29", close: 11, volume: 1234, provenance: { source: "synthetic-owned" } });
});

test("a legacy scanner cache cannot override a newly owned file, including after removing OML", async () => {
  expect((await probe("switch")).result).toEqual({ before: 999, after: 11, withoutLegacy: 11 });
});

test("the exported collector backfills literal IBKR OHLCV, records provenance, and resumes without requesting completed symbols", async () => {
  const r = await probe("primary");
  expect(r.result.first.results).toEqual([{ symbol: "AAA", status: "updated", source: "ibkr-tws-historical-bars", added: 3, bars: 3, asOf: "2026-09-30" }]);
  expect(r.result.own.map((b: any) => [b.date, b.open, b.high, b.low, b.close, b.volume])).toEqual([["2026-09-28", 9, 12, 8, 10, 1234], ["2026-09-29", 10, 13, 9, 11, 1234], ["2026-09-30", 11, 14, 10, 12, 1234]]);
  expect(r.result.own[2].provenance).toEqual({ source: "ibkr-tws-historical-bars", fetchedAt: "2026-09-30T22:00:00.000Z", adjustment: "split-adjusted price; dividends unadjusted", currency: "USD", session: "regular", volumeBasis: "IBKR filtered trades" });
  expect(r.calls).toEqual([{ symbol: "AAA", end: "20260930-23:59:59", duration: "3 D", size: "1 day", what: "TRADES", rth: true }]);
  expect(r.requests).toEqual([]); expect(r.result.again.results).toEqual([]); expect(r.connections).toBe(1); expect(r.disconnects).toBe(1);
});

test("2105 makes fallback immediate, uses one budgeted daily credit and preserves price-only adjustments and fetch time", async () => {
  for (const mode of ["fallback", "farm-error"]) {
  const r = await probe(mode);
  expect(r.calls).toEqual([]); expect(r.result.first.creditsUsed).toBe(1);
  expect(r.result.first.broker.unavailable).toBe("IBKR historical service unavailable (2105).");
  expect(r.requests).toEqual([{ from: "2026-09-28", to: "2026-09-30", split: "true", dividend: "false" }]);
  expect(r.result.own[2].provenance.source).toBe("marketdata-app"); expect(r.result.again.results).toEqual([]);
  }
});

test("incremental collection requests only the missing close and one overlap; the existing provenance is retained", async () => {
  const r = await probe("incremental");
  expect(r.calls[0]).toEqual({ symbol: "AAA", end: "20260930-23:59:59", duration: "2 D", size: "1 day", what: "TRADES", rth: true });
  expect(r.result.first.results[0]).toMatchObject({ added: 1, bars: 3, asOf: "2026-09-30" });
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]); expect(r.result.own[0].provenance.source).toBe("synthetic-owned"); expect(r.requests).toEqual([]);
});

test("budget exhaustion retains fallback data and cannot spend a second credit", async () => {
  const r = await probe("budget");
  expect(r.result.first.creditsUsed).toBe(1); expect(r.requests).toHaveLength(1);
  expect(r.result.first.results.map((x: any) => [x.symbol, x.status])).toEqual([["BBB", "updated"], ["AAA", "unavailable"]]);
  expect(r.result.first.results[1].error).toBe("MarketData fallback budget exhausted; retained existing bars.");
});

test("full dry-run counts deduplicated themes, held names and benchmark without touching providers", async () => {
  const r = await probe("dry");
  expect(r.result.first.estimate).toMatchObject({ symbols: 32, pendingSymbols: 5, backfillSymbols: 5, selectedSymbols: 5, missingSessions: 768, sessionEstimate: "weekday upper bound; holidays not fabricated", marketdataFallbackCredits: 5, ibkrMinimumSeconds: 4 });
  expect(r.connections).toBe(0); expect(r.requests).toEqual([]); expect(r.calls).toEqual([]);
});

test("invalid provider ranges leave owned bars intact rather than writing half-working OHLC", async () => {
  const r = await probe("invalid");
  expect(r.result.first.results[0].status).toBe("unavailable"); expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 11]]);
});

test("a changed overlap rebases the entire owned history instead of inventing a split-day loss", async () => {
  const r = await probe("split");
  expect(r.calls.map((c: any) => c.duration)).toEqual(["2 D", "2 D"]);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 5.5], ["2026-09-30", 6]]);
  expect(r.result.first.creditsUsed).toBe(0);
});

test("partial revisions and tails without their overlap cannot replace retained history", async () => {
  for (const mode of ["partial-revision", "missing-overlap"]) {
    const r = await probe(mode);
    expect(r.result.first.results[0].status).toBe("unavailable");
    expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11]]);
  }
});

test("collector cutoffs use New York daylight saving and exclude incomplete days/weekends", async () => {
  expect((await probe("dates")).result).toEqual(["2026-09-29", "2026-09-30", "2026-10-02", "2026-11-30", "2026-12-01"]);
});

test("cached dashboard scopes read owned bars but cannot turn page loads into a collector run", async () => {
  const r = await probe("cached");
  expect(r.result.rejected).toBe(true); expect(r.result.rows.at(-1).close).toBe(11); expect(r.connections).toBe(0); expect(r.requests).toEqual([]);
});


test("historical timeout and pacing failure fall back once and do not hang every remaining symbol", async () => {
  for (const mode of ["timeout", "pacing"]) {
    const r = await probe(mode);
    expect(r.calls).toHaveLength(1); expect(r.requests).toHaveLength(2);
    expect(r.connections).toBe(1); expect(r.disconnects).toBe(1);
    expect(r.result.first.results.map((x: any) => x.status)).toEqual(["updated", "updated"]);
    expect(r.result.first.broker.unavailable).toBe(mode === "timeout" ? "IBKR historical request timed out; remaining symbols use fallback." : "IBKR historical pacing (162); remaining symbols use fallback.");
  }
});

test("daily collection selects every missing member by default, while explicit limits bound a batch", async () => {
  for (const mode of ["batch", "batchwide"]) {
  const r = await probe(mode);
  expect(r.result.first.estimate).toMatchObject({ symbols: 88, pendingSymbols: 61, selectedSymbols: mode === "batch" ? 61 : 20, backfillSymbols: 61, marketdataFallbackCredits: 61, selectedFallbackCredits: mode === "batch" ? 61 : 20, missingSessions: 15243 });
  expect(r.connections).toBe(0); expect(r.requests).toEqual([]);
  }
});

test("held-name collection uses the actual broker contract identity and dates its holding coverage", async () => {
  const r = await probe("held");
  expect(r.result.first.heldSource).toBe("ibkr_live"); expect(r.result.first.heldAsOf).toBe("2026-09-30T22:00:00.000Z");
  expect(r.calls[0]).toMatchObject({ symbol: "LIVE", conId: 123 });
});

test("a daily-candle cache hit retains the original source fetch timestamp and spends no new credit", async () => {
  const r = await probe("cachetime");
  expect(r.result).toEqual({ first: "2026-09-30T22:00:00.000Z", second: "2026-09-30T22:00:00.000Z", rows: 3 });
  expect(r.requests).toHaveLength(1);
});


test("a long outage catches up from the owned cursor in bounded yearly windows without discarding missing years", async () => {
  const r = await probe("catchup");
  expect(r.calls.map((c: any) => [c.end, c.duration])).toEqual([["20250930-23:59:59", "2 Y"], ["20260930-23:59:59", "2 Y"]]);
  expect(r.result.first.results[0]).toMatchObject({ status: "catching_up", asOf: "2025-09-30", added: 1 });
  expect(r.result.again.results[0]).toMatchObject({ status: "updated", asOf: "2026-09-30", added: 3 });
  expect(r.result.after.map((b: any) => [b.date, b.close])).toEqual([["2024-09-30", 10], ["2025-09-30", 11], ["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
});

test("an incomplete import exposes recent sourced closes while retaining its omitted prefix and legacy evidence", async () => {
  const r = await probe("partial-backfill");
  expect(r.result.first.results[0].status).toBe("partial_history");
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-30", 12]]);
  expect(r.result.legacy.series.TRADES.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 999], ["2026-09-29", 999]]);
  expect(r.result.historyStatus).toMatchObject({ coverageFrom: "2026-09-28", asOf: "2026-09-30", missingSessions: ["2026-09-28", "2026-09-29"] });
  expect(r.result.first.coverage).toMatchObject({ completeSymbols: 0, unresolvedSymbols: 1, missingSessions: 2 });
});

test("an omitted imported prefix is automatically retried even with a current last date", async () => {
  const r = await probe("prefix-repair");
  expect(r.requests).toEqual([{ from: "2026-09-28", to: "2026-09-30", split: "true", dividend: "false" }, { from: "2026-09-28", to: "2026-09-30", split: "true", dividend: "false" }]);
  expect(r.result.after.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.again.coverage).toMatchObject({ completeSymbols: 1, unresolvedSymbols: 0, missingSessions: 0 });
});



test("explicit long-history collector window fetches three years for one fallback credit", async () => {
  const r = await probe("long");
  expect(r.requests).toEqual([{ from: "2023-10-01", to: "2026-09-30", split: "true", dividend: "false" }]);
  expect(r.result.first.creditsUsed).toBe(1); expect(r.result.first.results[0]).toMatchObject({ status: "updated", added: 4, bars: 4 });
  expect(r.result.own[0].provenance.source).toBe("marketdata-app");
});
test("long-history backfill persists bounded windows and resumes with a verified overlap", async () => {
  const r = await probe("long-resume");
  expect(r.requests).toEqual([{ from: "2023-09-30", to: "2026-09-29", split: "true", dividend: "false" }, { from: "2026-09-29", to: "2026-09-30", split: "true", dividend: "false" }]);
  expect(r.result.first.results[0]).toMatchObject({ status: "catching_up", added: 3, asOf: "2026-09-29" });
  expect(r.result.again.results[0]).toMatchObject({ status: "updated", added: 1, bars: 4 });
  expect(r.result.after.map((b: any) => [b.date, b.close])).toEqual([["2023-10-02", 8], ["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
});

test("long-history start cannot claim older coverage when an existing owned file starts later", async () => {
  const r = await probe("earlier"); expect(r.result.rejected).toBe(true);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 11]]);
  expect(r.connections).toBe(0); expect(r.requests).toEqual([]);
});


test("a current last date does not hide an interior gap; collection repairs its exact dated session", async () => {
  const r = await probe("internal-gap");
  expect(r.calls).toEqual([{ symbol: "AAA", end: "20260930-23:59:59", duration: "3 D", size: "1 day", what: "TRADES", rth: true }]);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.first.coverage).toEqual({ symbols: 1, completeSymbols: 1, unresolvedSymbols: 0, missingSessions: 0, calendarThrough: "2026-09-30" });
});

test("an omitted interior session stays visible in the durable collector status and old history survives", async () => {
  const r = await probe("gap-failure");
  expect(r.result.first.results[0].status).toBe("partial_history");
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-30", 12]]);
  expect(r.result.status.coverage.unresolvedSymbols).toBe(1);
  expect(r.result.status.coverage.missingSessions).toBe(1);
  expect(r.result.first.newGaps).toEqual([]); expect(r.result.first.knownGaps).toBe(1);
  expect(r.result.again.newGaps).toEqual([]); expect(r.result.again.knownGaps).toBe(1);
});

test("legacy partial bars and future misdated rows never become closes or complete daily volume", async () => {
  const r = (await probe("partial-reader")).result;
  expect(r.rows.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11]]);
  expect(r.status).toMatchObject({ asOf: "2026-09-29", incompleteDates: ["2026-09-30", "2026-10-01"], missingSessions: ["2026-09-30"], sources: ["synthetic-provider"], adjustmentBases: ["unknown"] });
});

test("a saved partial tail is automatically refetched even when its date already exists", async () => {
  const r = await probe("partial-cache");
  expect(r.result.own.map((b: any) => [b.date, b.close, b.complete, b.volumeComplete])).toEqual([["2026-09-29", 11, true, true], ["2026-09-30", 12, true, true]]);
  expect(r.result.first.coverage.unresolvedSymbols).toBe(0);
});


test("an imported prefix older than three years is refilled in bounded fallback windows without dropping its dates", async () => {
  const r = await probe("wide-fallback");
  expect(r.requests).toEqual([{ from: "2022-09-30", to: "2025-09-29", split: "true", dividend: "false" }, { from: "2025-09-30", to: "2026-09-30", split: "true", dividend: "false" }]);
  expect(r.result.first.creditsUsed).toBe(2);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2022-09-30", 8], ["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.first.coverage.unresolvedSymbols).toBe(0);
});

test("a stale benchmark response cannot certify full daily coverage", async () => {
  const r = (await probe("benchmark-lag")).result.first;
  expect(r.results.map((x: any) => [x.symbol, x.status, x.asOf])).toEqual([["BENCH", "provider_lag", "2026-09-29"], ["AAA", "provider_lag", "2026-09-29"]]);
  expect(r.coverage).toEqual({ symbols: 2, completeSymbols: 0, unresolvedSymbols: 2, missingSessions: 2, calendarThrough: "2026-09-30" });
});

test("repairing an old interior gap preserves the newer completed tail", async () => {
  const r = (await probe("deep-gap")).result;
  expect(r.first.results[0]).toMatchObject({ status: "partial_history", asOf: "2026-09-30", added: 1 });
  expect(r.own.map((b: any) => [b.date, b.close])).toEqual([["2023-09-28", 10], ["2023-09-29", 10], ["2023-10-02", 10], ["2024-10-01", 10], ["2025-10-01", 10], ["2026-09-28", 10], ["2026-09-29", 10], ["2026-09-30", 10]]);
  expect(r.first.coverage.unresolvedSymbols).toBe(1);
});
test("a basis revision during an old gap repair refetches through the newer tail", async () => {
  const r = await probe("deep-split");
  expect(r.requests.map((x: any) => [x.from, x.to])).toEqual([["2023-09-28", "2024-09-27"], ["2023-09-28", "2024-09-27"], ["2024-09-28", "2025-09-28"], ["2025-09-29", "2026-09-29"], ["2026-09-30", "2026-09-30"]]);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2023-09-28", 5], ["2023-09-29", 5], ["2023-10-02", 5], ["2024-10-01", 5], ["2025-10-01", 5], ["2026-09-28", 5], ["2026-09-29", 5], ["2026-09-30", 5]]);
  expect(r.result.first.coverage.unresolvedSymbols).toBe(1);
});

test("class A/B filename symbols use the broker's space suffix and need no paid fallback", async () => {
  const r = await probe("class-symbols");
  expect(r.calls).toEqual([{ symbol: "SYN A", end: "20260930-23:59:59", duration: "2 Y", size: "1 day", what: "TRADES", rth: true }, { symbol: "SYN B", end: "20260930-23:59:59", duration: "2 Y", size: "1 day", what: "TRADES", rth: true }]);
  expect(r.requests).toEqual([]); expect(r.result.first.creditsUsed).toBe(0);
  expect(r.result.first.coverage).toEqual({ symbols: 2, completeSymbols: 2, unresolvedSymbols: 0, missingSessions: 0, calendarThrough: "2026-09-30" });
});

test("an old gap repair also collects the newest close instead of stranding the tail", async () => {
  const r = await probe("deep-gap-tail");
  expect(r.requests.map((x: any) => [x.from, x.to])).toEqual([["2023-09-28", "2024-09-27"], ["2026-09-29", "2026-09-30"]]);
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2023-09-28", 10], ["2023-09-29", 10], ["2023-10-02", 10], ["2024-10-01", 10], ["2025-10-01", 10], ["2026-09-28", 10], ["2026-09-29", 10], ["2026-09-30", 10]]);
  expect(r.result.first.coverage.unresolvedSymbols).toBe(1);
});

test("an exhausted paid fallback budget retains new real broker closes and reports its older gap", async () => {
  const r = await probe("gap-budget");
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-30", 12]]);
  expect(r.result.first.results[0]).toMatchObject({ status: "partial_history", asOf: "2026-09-30", source: "ibkr-tws-historical-bars", added: 1 });
  expect(r.result.first.coverage).toMatchObject({ completeSymbols: 0, unresolvedSymbols: 1, missingSessions: 1 });
  expect(r.result.first.creditsUsed).toBe(0); expect(r.requests).toEqual([]);
});

test("only a newly missing settled session fails a previously complete symbol, including old status migration", async () => {
  for (const mode of ["status-new", "status-migrate"]) {
    const r = (await probe(mode)).result;
    expect(r.first.completeSymbols).toEqual(["AAA"]);
    expect(r.first.newGaps).toEqual([]); expect(r.first.knownGaps).toBe(0);
    expect(r.second.completeSymbols).toEqual([]);
    expect(r.second.newGaps).toEqual(["AAA"]); expect(r.second.knownGaps).toBe(0);
    expect(r.second.summary).toBe("Daily bars updated 0 symbols through 2026-10-01; 0 symbols have known gaps and 1 symbol has new gaps (AAA).");
    expect(r.third.newGaps).toEqual([]); expect(r.third.knownGaps).toBe(1);
    expect(r.third.summary).toBe("Daily bars updated 0 symbols through 2026-10-01; 1 symbol has known gaps and 0 symbols have new gaps.");
    expect(r.recovered.completeSymbols).toEqual(["AAA"]);
    expect(r.recovered.newGaps).toEqual([]); expect(r.recovered.knownGaps).toBe(0);
    expect(r.recovered.summary).toBe("Daily bars updated 1 symbol through 2026-10-01; 0 symbols have known gaps and 0 symbols have new gaps.");
  }
});

test("a manual symbol batch preserves other complete names for the next regression comparison", async () => {
  const r = (await probe("status-scoped")).result;
  expect(r.first.completeSymbols).toEqual(["AAA", "BBB"]);
  expect([...r.scoped.completeSymbols].sort()).toEqual(["AAA", "BBB"]);
  expect(r.scoped.newGaps).toEqual([]);
  expect(r.second.newGaps).toEqual(["BBB"]);
  expect(r.second.knownGaps).toBe(0);
  expect(r.third.newGaps).toEqual(["AAA"]);
});

test("a detected price revision refreshes every rebase window instead of reusing a cached old prefix", async () => {
  const r = await probe("cached-rebase");
  expect(r.result.cached.bars.map((b: any) => [b.date, b.close])).toEqual([["2024-09-30", 100], ["2025-03-31", 100], ["2025-09-30", 100]]);
  expect(r.result.first.results[0]).toMatchObject({ status: "updated", asOf: "2025-10-01" });
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2024-09-30", 50], ["2025-03-31", 50], ["2025-09-30", 50], ["2025-10-01", 50]]);
  expect(r.result.own[0].provenance.fetchedAt).toBe("2025-10-01T22:04:00.000Z");
  expect(r.requests.map((r: any) => [r.from, r.to])).toEqual([["2024-09-30", "2025-09-30"], ["2025-09-30", "2025-10-01"], ["2024-09-30", "2025-09-30"], ["2025-10-01", "2025-10-01"]]);
});

test("an unavailable broker spends at most 150 paid credits, held names then stale names first, and defers the rest without failing", async () => {
  const r = await probe("fallback-cap");
  expect(r.requests).toHaveLength(150);
  expect(r.requests.slice(0, 4).map((x: any) => x.symbol)).toEqual(["BENCH", "ZZHELD", "ZZSTALE", "AAA000"]);
  expect(r.requests.at(-1).symbol).toBe("AAA146");
  expect(r.result.first.creditsUsed).toBe(150);
  expect(r.result.first.paidFallback).toEqual({ limit: 150, spent: 150, outageMode: false, mode: "ordinary", limitReached: true, deferredSymbols: ["AAA147", "AAA148", "AAA149", "AAA150", "AAA151", "AAA152", "AAA153", "AAA154", "AAA155", "AAA156", "AAA157", "AAA158", "AAA159"] });
  expect(r.result.first.coverage).toEqual({ symbols: 190, completeSymbols: 177, unresolvedSymbols: 13, missingSessions: 13, calendarThrough: "2026-09-30" });
  expect(r.result.first.newGaps).toEqual([]);
  expect(r.result.first.newlyMissing).toEqual(["AAA147", "AAA148", "AAA149", "AAA150", "AAA151", "AAA152", "AAA153", "AAA154", "AAA155", "AAA156", "AAA157", "AAA158", "AAA159"]);
  expect(r.result.first.summary).toBe("Daily bars updated 150 symbols through 2026-09-30; 0 symbols have known gaps and 0 symbols have new gaps; the 150-credit paid fallback cap was reached and 13 symbols were deferred for refill.");
});

test("a cached response remains usable for free after the paid sweep cap is reached", async () => {
  const r = await probe("fallback-cap-cache");
  expect(r.requests).toHaveLength(151);
  expect(r.requests[0].symbol).toBe("AAA159");
  expect(r.requests.at(-1).symbol).toBe("AAA146");
  expect(r.result.first.creditsUsed).toBe(150);
  expect(r.result.first.paidFallback.spent).toBe(150);
  expect(r.result.first.paidFallback.deferredSymbols).toEqual(["AAA147", "AAA148", "AAA149", "AAA150", "AAA151", "AAA152", "AAA153", "AAA154", "AAA155", "AAA156", "AAA157", "AAA158"]);
  expect(r.result.first.coverage).toEqual({ symbols: 190, completeSymbols: 178, unresolvedSymbols: 12, missingSessions: 12, calendarThrough: "2026-09-30" });
  expect(r.result.first.newGaps).toEqual([]);
  expect(r.result.first.results.at(-1)).toMatchObject({ symbol: "AAA159", status: "updated", asOf: "2026-09-30" });
});

test("capped collection serves benchmark, holdings and latest open share/option calls before stale unrelated names", async () => {
  const r = await probe("open-idea-cap");
  expect(r.requests).toHaveLength(150);
  expect(r.requests.slice(0, 8).map((x: any) => x.symbol)).toEqual(["BENCH", "ZZHELD", "ZZAMENDED", "ZZLIVE", "ZZOPTION", "ZZPENDING", "ZZSTALE", "AAA000"]);
  expect(r.requests.at(-1).symbol).toBe("AAA142");
  expect(r.result.first.estimate).toMatchObject({ symbols: 194, openIdeaSymbols: 6, additionalOpenIdeaSymbols: 4, prioritySymbols: 33, priorityFallbackCredits: 6 });
  expect(r.result.first.results.slice(0, 6).map((r: any) => [r.symbol, r.status, r.asOf])).toEqual([
    ["BENCH", "updated", "2026-09-30"], ["ZZHELD", "updated", "2026-09-30"], ["ZZAMENDED", "updated", "2026-09-30"],
    ["ZZLIVE", "updated", "2026-09-30"], ["ZZOPTION", "updated", "2026-09-30"], ["ZZPENDING", "updated", "2026-09-30"]]);
  expect(r.result.first.paidFallback.deferredSymbols).toEqual(["AAA143", "AAA144", "AAA145", "AAA146", "AAA147", "AAA148", "AAA149", "AAA150", "AAA151", "AAA152", "AAA153", "AAA154", "AAA155", "AAA156", "AAA157", "AAA158", "AAA159"]);
  expect(r.result.first.newGaps).toEqual([]);
});


test("a matching partial basis refetch advances the tail without relabelling its retained prefix", async () => {
  const r = await probe("matching-partial-revision");
  expect(r.result.first.results[0]).toMatchObject({ status: "partial_history", asOf: "2026-09-30", added: 1 });
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2025-09-29", 8], ["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.own[0].provenance.adjustment).toBe("unknown");
});

test("a contradicting partial basis refetch leaves every retained observation untouched", async () => {
  const r = await probe("contradicting-partial-revision");
  expect(r.result.first.results[0].status).toBe("unavailable");
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2025-09-29", 8], ["2026-09-29", 11]]);
});


test("paid priority serves both index benchmarks and market proxies before holdings and current weekly candidates", async () => {
  const r = await probe("plan-benchmark-cap");
  expect(r.requests.slice(0, 15).map((x: any) => x.symbol)).toEqual(["BENCH", "SPY", "QQQ", "IWM", "IEF", "UUP", "LQD", "ZZZA", "ZZZB", "ZZHELD", "ZZAMENDED", "ZZLIVE", "ZZOPTION", "ZZPENDING", "ZZPLAN"]);
  expect(r.result.first.results.find((x: any) => x.symbol === "ZZPLAN")).toMatchObject({ status: "updated", asOf: "2026-09-30" });
  expect(r.result.first.results.some((x: any) => x.symbol === "ZZOLDPLAN")).toBe(false);
});


test("collection status cannot certify Wednesday histories against a stale benchmark on Sunday", async () => {
  const r = (await probe("weekend-coverage")).result.first;
  expect(r.through).toBe("2026-10-09");
  expect(r.coverage).toEqual({ symbols: 2, completeSymbols: 0, unresolvedSymbols: 2, missingSessions: 4, calendarThrough: "2026-10-09" });
  expect(r.unresolved.map((x: any) => [x.symbol, x.missingSessions])).toEqual([["BENCH", 2], ["AAA", 2]]);
  expect(r.results.map((x: any) => [x.symbol, x.asOf])).toEqual([["BENCH", "2026-10-07"], ["AAA", "2026-10-07"]]);
});


test("collection preserves a retained European stock's broker identity without a live account subscription", async () => {
  const r = await probe("cached-contract");
  expect(r.result.first.heldSource).toBe("ibkr_last_live");
  expect(r.calls).toHaveLength(1);
  expect(r.calls[0]).toMatchObject({ symbol: "AAA", conId: 456, currency: "EUR", exchange: "SMART", primaryExch: "TESTEX" });
  expect(r.result.own.at(-1).provenance.currency).toBe("EUR");
  expect(r.requests).toEqual([]);
});


test("penny-sized source differences append the paid tail while preserving overlapping observations", async () => {
  const r = await probe("penny-overlap");
  expect(r.requests).toHaveLength(1);
  expect(r.result.first.results[0]).toMatchObject({ status: "updated", added: 1, overlapMaxDifferencePct: 0.04000000000000625 });
  expect(r.result.own.map((b: any) => [b.date, b.close, b.provenance.source])).toEqual([
    ["2026-09-28", 100, "synthetic-owned"], ["2026-09-29", 100, "synthetic-owned"], ["2026-09-30", 101, "marketdata-app"]]);
  expect(r.result.own[1].provenance.fetchedAt).toBe("2026-09-29T22:00:00.000Z");
});

test("a partial response beyond the relative tolerance or on a different stated basis cannot append", async () => {
  for (const mode of ["outside-tolerance", "basis-overlap"]) {
    const r = await probe(mode);
    expect(r.result.first.results[0].status).toBe("unavailable");
    expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 100], ["2026-09-29", 100]]);
  }
});


test("a newer statement supplies quantities while an older matching scoped reading supplies contract identity", async () => {
  const r = await probe("cached-old-contract");
  expect(r.result.first.heldSource).toBe("flex_eod"); expect(r.result.first.heldAsOf).toBe("20260930");
  expect(r.book).toEqual([["AAA", 2]]);
  expect(r.calls[0]).toMatchObject({ conId: 456, currency: "EUR", exchange: "SMART", primaryExch: "TESTEX" });
  expect(r.requests).toEqual([]);
});

test("saved identity from another account, current book scope or currency cannot identify a held contract", async () => {
  for (const mode of ["cached-other-account", "cached-other-book", "cached-other-currency"]) {
    const r = await probe(mode);
    expect(r.result.first.heldSource).toBe("flex_eod"); expect(r.book).toEqual([["AAA", 2]]);
    expect(r.calls[0]).toMatchObject({ currency: "EUR", exchange: "SMART" });
    expect(r.calls[0].conId).toBeUndefined(); expect(r.calls[0].primaryExch).toBeUndefined();
  }
});


test("conflicting duplicate provider dates retain the original file byte for byte", async () => {
  for (const mode of ["duplicate-paid-conflict", "duplicate-broker-conflict"]) {
    const r = await probe(mode);
    expect(r.result.first.results[0].status).toBe("unavailable");
    expect(r.result.first.results[0].error).toBe("Provider returned conflicting duplicate session date 2026-09-29; retained existing bars.");
    expect(r.result.finalBytes).toBe(r.result.originalBytes);
    expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11]]);
  }
});

test("identical duplicate provider dates collapse to one observation and one added session", async () => {
  for (const mode of ["duplicate-paid-same", "duplicate-broker-same"]) {
    const r = await probe(mode);
    expect(r.result.first.results[0]).toMatchObject({ status: "updated", added: 1, bars: 3 });
    expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-28", 10], ["2026-09-29", 11], ["2026-09-30", 12]]);
    expect(r.result.own[1].provenance.source).toBe("synthetic-owned");
  }
});

test("a whole-history rescale keeps the original file privately and reports its factor and range", async () => {
 const r=await probe("rescale");
 expect(r.result.first.results[0].historyReplacement).toMatchObject({ retainedClosesChanged:2, largestChangePct:50, commonFactors:[{factor:0.5,from:"2026-09-28",through:"2026-09-29",closes:2}] });
 expect(r.result.backup.mode).toBe(384);expect(r.result.backup.directoryMode).toBe(448);
 expect(r.result.backup.bytes).toBe(r.result.originalBytes);
 expect(r.result.own.map((b:any)=>[b.date,b.close])).toEqual([["2026-09-28",5],["2026-09-29",5.5],["2026-09-30",6]]);
 expect(r.result.first.rescaledHistories).toBe(1);expect(r.result.first.summary).toContain("1 history rescaled");
});


test("QQQE joins RSP's default daily collection with one fallback symbol and no repeat spend", async () => {
  const r = await probe("qqqe");
  expect(r.result.first.results).toHaveLength(1);
  expect(r.result.first.results[0]).toMatchObject({ symbol: "QQQE", status: "updated", added: 3 });
  expect(r.requests).toHaveLength(1);
  expect(r.result.own.map((b: any) => b.date)).toEqual(["2026-09-28", "2026-09-29", "2026-09-30"]);
  expect(r.result.again.results).toEqual([]);
});

test("a free recent-tail repair preserves agreeing history without spending paid credits", async () => {
  const r = await probe("public-tail");
  expect(r.result.first.creditsUsed).toBe(0);
  expect(r.requests).toEqual([]);
  expect(r.result.first.results[0]).toMatchObject({ status: "updated", source: "yahoo-chart-daily", added: 1 });
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.own[0].provenance.source).toBe("synthetic-owned");
  expect(r.result.own[1].provenance.source).toBe("yahoo-chart-daily");
});

test("a last-minute versus auction mismatch uses the free daily reference before rebasing", async () => {
  const r = await probe("public-minute-reference");
  expect(r.result.first.creditsUsed).toBe(0);
  expect(r.requests).toEqual([]);
  expect(r.result.first.results[0]).toMatchObject({ status: "updated", added: 1 });
  expect(r.result.first.results[0].historyReplacement).toBeUndefined();
  expect(r.result.own.map((b: any) => [b.date, b.close])).toEqual([["2026-09-29", 11], ["2026-09-30", 12]]);
  expect(r.result.own[0].provenance.source).toBe("synthetic-owned");
  expect(r.result.own[1].provenance.source).toBe("yahoo-chart-regular-minutes");
});

test("a budget-blocked old gap still permits a free verified recent tail and retains the old gap", async () => {
  const r = await probe("public-deep-tail");
  expect(r.result.first.creditsUsed).toBe(0);
  expect(r.requests).toEqual([]);
  expect(r.result.first.results[0]).toMatchObject({ status: "partial_history", added: 1, asOf: "2026-09-30" });
  expect(r.result.own.at(-1)).toMatchObject({ date: "2026-09-30", close: 10 });
  expect(r.result.own.some((b: any) => b.date === "2023-09-29")).toBe(false);
  expect(r.result.own[0]).toMatchObject({ date: "2023-09-28", close: 10, provenance: { source: "synthetic-owned" } });
});

test("foreign closes are re-read after settlement, revised against a stable older anchor and backed up", async () => {
  const r = await probe("foreign-revision");
  expect(r.result.first.results[0].historyReplacement.retainedClosesChanged).toBe(3);
  expect(r.result.before.series.TRADES.map((b: any) => b.close)).toEqual([8, 9, 10, 11, 12]);
  expect(r.result.own.map((b: any) => b.close)).toEqual([8, 9, 10.1, 11.1, 12.1]);
  expect(r.result.second.results[0].status).toBe("venue_calendar_unverified");
  expect(r.calls).toHaveLength(2);
  expect(r.requests).toEqual([]);
});

test("a foreign revision reaching the older anchor retains full-history correction safeguards", async () => {
  const r = await probe("foreign-revision-anchor");
  expect(r.calls.length).toBeGreaterThan(2);
  expect(r.result.own.map((b: any) => b.close)).toEqual([8, 10, 10.1, 11.1, 12.1]);
  expect(r.result.before.series.TRADES[1].close).toBe(9);
});

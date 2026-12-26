import { expect, test } from "bun:test";
import { join } from "node:path";

test("legacy env writer retains X and all previous supported credentials from selected env without echoing values", async () => {
  const child=Bun.spawn([process.execPath,"test/fixtures/x-feed-probe.ts","import-secrets"],{cwd:join(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!,PATH:process.env.PATH!},stdout:"pipe",stderr:"pipe"});
  const [out,err,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);expect(exit).toBe(0);expect(err).toBe("");expect(out).not.toContain("synthetic-selected-");expect(out).not.toContain("synthetic-legacy-");const r=JSON.parse(out);expect(r).toMatchObject({retainedAll:true,noLegacyReplacement:true,secretLookup:true,repeatSame:true,mode:0o600});expect(r.names).toHaveLength(9);expect(r.names).toContain("X_BEARER_TOKEN");expect(r.repeatedNames).toEqual(r.names);
});

async function integrity(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/import-legacy-probe.ts", mode], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited).toBe(0); expect(err).toBe(""); return JSON.parse(out);
}

test("a matching clipped refetch advances the tail while preserving omitted imported prices and unknown basis", async () => {
  const r = await integrity("basis-partial");
  expect(r.collectStatus).toBe("updated");
  expect(r.error).toBeNull();
  expect(r.xmlRetained).toBe(false); expect(r.sourceRetained).toBe(true);
  expect(r.closes).toEqual([50, 100, 101]); expect(r.readCloses).toEqual([50, 100, 101]);
  expect(r.adjustments).toEqual(["unknown", "unknown", "split-adjusted price; dividends unadjusted"]);
  expect(r.calls).toEqual([{ s: "AAA", from: "2026-09-29", to: "2026-09-30" }, { s: "AAA", from: "2026-09-28", to: "2026-09-30" }]);
  expect(r.repeatedImportRetained).toBe(true);
});

for (const mode of ["basis-complete", "basis-owned", "basis-up-to-date"]) test(`${mode}: whole-history correction preserves all dates and produces a literal 1% price return`, async () => {
  const r = await integrity(mode);
  expect(r.collectStatus).toBe("updated"); expect(r.error).toBeNull();
  expect(r.dates).toEqual(["2026-09-28", "2026-09-29", "2026-09-30"]);
  expect(r.closes).toEqual([100, 100, 101]); expect(r.readCloses).toEqual([100, 100, 101]); expect(r.returnPct).toBe(1);
  expect(r.adjustments).toEqual(Array(3).fill("split-adjusted price; dividends unadjusted"));
  expect(r.calls).toEqual([{ s: "AAA", from: mode === "basis-up-to-date" ? "2026-09-30" : "2026-09-29", to: "2026-09-30" }, { s: "AAA", from: "2026-09-28", to: "2026-09-30" }]);
  expect(r.sourceRetained).toBe(true); expect(r.repeatedImportFiles).toBe(0); expect(r.repeatedImportRetained).toBe(true);
  expect(r.estimate.basisRevisionSymbols).toBe(1); expect(r.estimate.marketdataFallbackCredits).toBe(2);
});

test("already-compatible owned history remains incremental and is never replaced by re-import", async () => {
  const r = await integrity("basis-compatible");
  expect(r.imported).toBe(0); expect(r.calls).toEqual([{ s: "AAA", from: "2026-09-29", to: "2026-09-30" }]);
  expect(r.closes).toEqual([100, 100, 101]); expect(r.returnPct).toBe(1); expect(r.repeatedImportRetained).toBe(true);
});

const collisionError = "Owned usage ledger differs from shared source; import refused before switching source.";
test("a 9000-versus-1499 usage collision refuses import before switching source or changing private files", async () => {
  const r = await integrity("usage-collision");
  expect(r.error).toBe(collisionError); expect(r.configRetained).toBe(true); expect(r.envRetained).toBe(true);
  expect(r.sharedActive).toBe(true); expect(r.firstBudget).toEqual({ providerRemaining: 1499, usedLast24h: 0, inFlight: 0, reserveFloor: 1500, requests: 0 });
  expect(r.ownedRows).toBe(1); expect(r.sharedRows).toBe(2); expect(r.sourceRetained).toBe(true);
});

test("identical usage replay is idempotent while later old-producer debits stay on the single shared stream", async () => {
  const r = await integrity("usage-replay");
  expect(r.error).toBeNull(); expect(r.first.legacyDisabled).toBe(false); expect(r.second.usageFiles).toBe(0);
  expect(r.beforeAppend.providerRemaining).toBe(9000); expect(r.afterAppend.providerRemaining).toBe(1499);
  expect(r.replayError).toBe(collisionError); expect(r.sharedActive).toBe(true);
  expect(r.ownedRows).toBe(1); expect(r.sharedRows).toBe(2);
});

test("mirrored charges count once, coexistence appends only to the shared stream, and cache hits spend nothing", async () => {
  const r = await integrity("usage-mirrors");
  expect(r.firstBudget).toEqual({ providerRemaining: 8997, usedLast24h: 3, inFlight: 0, reserveFloor: 1500, requests: 0 });
  expect(r.afterAppend.providerRemaining).toBe(8995); expect(r.afterAppend.usedLast24h).toBe(3);
  expect(r.quoteBudget).toEqual({ providerRemaining: 8994, usedLast24h: 4, inFlight: 0, reserveFloor: 1500, requests: 1 });
  expect(r.cachedBudget).toEqual({ providerRemaining: 8994, usedLast24h: 4, inFlight: 0, reserveFloor: 1500, requests: 0 });
  expect(r.sharedActive).toBe(true); expect(r.ownedRows).toBe(2); expect(r.sharedRows).toBe(4); expect(r.replayError).toBe(collisionError);
});

test("a legacy installation with no usage file yet still creates its first shared observation in one place", async () => {
  const r = await integrity("usage-absent-stream");
  expect(r.first.legacyDisabled).toBe(false); expect(r.sharedActive).toBe(true);
  expect(r.ownedRows).toBe(0); expect(r.sharedRows).toBe(1); expect(r.quoteBudget.usedLast24h).toBe(1);
});

test("an empty legacy folder uses desk-owned observations without claiming active producers were retired", async () => {
  const r = await integrity("usage-empty-source");
  expect(r.first.legacyDisabled).toBe(true); expect(r.ownedRows).toBe(1); expect(r.sharedRows).toBe(0);
  expect(r.quoteBudget).toEqual({ providerRemaining: 8994, usedLast24h: 1, inFlight: 0, reserveFloor: 1500, requests: 1 });
});

test("one-time import copies only needed secrets and all data without overwriting owned history, then reads with empty OML", async () => {
  const child = Bun.spawn([process.execPath, "test/fixtures/import-legacy-probe.ts"], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(child.stdout).text(), err = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0); expect(err).toBe("");
  const r = JSON.parse(out);
  expect(r.first).toEqual({ secrets: [{ name: "MARKETDATA_API_TOKEN", length: 11 }, { name: "FLEX_TOKEN", length: 9 }, { name: "FLEX_QUERY_ID", length: 3 }, { name: "FLEX_TRADES_QUERY_ID", length: 3 }], missingNames: ["IBKR_TWS_HOST", "IBKR_TWS_PORT", "FRED_API_KEY", "SEC_USER_AGENT", "X_BEARER_TOKEN"], historyFiles: 1, optionFiles: 1, usageFiles: 1, statements: 2, legacyDisabled: false });
  expect(r.again).toMatchObject({ historyFiles: 0, optionFiles: 0, usageFiles: 0, statements: 0 });
  expect(r.mode).toBe(0o600);
  expect(r.keys).toEqual(["MARKETDATA_API_TOKEN", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID"]);
  expect(r.read).toMatchObject({ secret: true, symbols: ["AAA", "CCC"], close: 11, copiedClose: 22, position: "AAA", positioning: { symbol: "AAA", asOf: "2026-09-29T20:00:00.000Z", source: "stored provider chain" } });
  expect(r.legacyRetained).toBe(true); expect(r.empty).toEqual([]);
  expect(r.benchmark).toBe("BENCH"); expect(r.budget).toBe(17);
  expect(r.membership).toEqual({ universes: { sample: ["AAA"] } });
  expect(r.membershipOwned).toBe(true);
  expect(r.sharedActive).toBe(true);
});

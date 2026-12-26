import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("note handlers persist ladder views, cache-only reader and log_idea expose comparisons, and whats_new retains the bounded summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "ladder-tools-test-"));
  try {
    for (const dir of ["account-readings", "cache/earnings", "earnings-confirmations", "book"]) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ benchmark: "SYNTH", ibkr: { account: "SYNTHETIC" }, ladder: { hurdleSymbol: "SYNTH" } }));
    const fetchedAt = "2031-04-20T09:00:00Z";
    writeFileSync(join(root, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({ account: "SYNTHETIC", fetchedAt, accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 8900, fx: {}, fills: [], positions: [{ symbol: "SYNTA", secType: "STK", currency: "USD", quantity: 100, marketPrice: 10, marketValue: 1000, avgCost: 8, unrealizedPnl: 200 }, { symbol: "SYNTB", secType: "STK", currency: "USD", quantity: 10, marketPrice: 10, marketValue: 100, avgCost: 8, unrealizedPnl: 20 }] }));
    writeFileSync(join(root, "cache/earnings/SYNTA.json"), JSON.stringify({ fetched: "2031-04-20", rows: [{ fiscal: "2031Q1", reportDate: "2031-04-18", reportedEPS: 1 }] }));
    writeFileSync(join(root, "earnings-confirmations/SYNTA-2031Q1.json"), JSON.stringify({ symbol: "SYNTA", fiscal: "2031Q1", reportDate: "2031-04-19", reportTime: "after market close", sourceUrl: "https://issuer.example/results", recordedAt: "2031-04-01T00:00:00.000Z" }));
    const child = Bun.spawn([process.execPath, "test/fixtures/ladder-tools-probe.ts", root], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.invalidRejected).toBe(true); expect(result.sumRejected).toBe(true); expect(result.missingRejected).toBe(2); expect(result.rulesRejected).toBe(4); expect(result.invalidSaved).toBe(0); expect(result.stored).toBe(true);
    expect(result.roundTrip).toMatchObject({ symbol: "SYNTA", expectedReturnPct: 12, returnParts: [{ label: "Synthetic growth input", pct: 17 }, { label: "Downside case", pct: -5 }], lossKind: "scenario", lossPrice: 80 });
    expect(result.metadata).toMatchObject({ sameFile: true, updated: true, view: { symbol: "SYNTM", expectedReturnPct: 4, returnParts: [{ label: "Synthetic growth input", pct: 9 }, { label: "Downside case", pct: -5 }], lossKind: "exit", lossPrice: 75 } });
    expect(result.retry).toMatchObject({ sameFile: true, at: "2031-04-20T15:03:00.000Z",
      dates: { "equity:SYNTA": "2031-04-20T15:01:00.000Z", "equity:SYNTB": "2031-04-20T15:01:00.000Z" },
      line: { rank: null, horizonReturnPct: null, unranked: "Estimate withdrawn on 2031-04-20: Synthetic forecast withdrawn" },
      explicitDates: { "equity:SYNTA": "2031-04-20T15:01:00.000Z", "equity:SYNTB": "2031-04-20T15:04:00.000Z" } });
    expect(result.retry.afterExplicit.find((l: any) => l.symbol === "SYNTA")).toMatchObject({ rank: null, horizonReturnPct: null });
    expect(result.retry.afterExplicit.find((l: any) => l.symbol === "SYNTB")).toMatchObject({ horizonReturnPct: 7 });
    expect(result.partial).toMatchObject({ sameFile: true,
      views: [{ symbol: "SYNTA", status: "withdrawn", reason: "Same-note forecast withdrawn" }, { symbol: "SYNTB", expectedReturnPct: 9 }],
      dates: { "equity:SYNTA": "2031-04-20T15:06:00.000Z", "equity:SYNTB": "2031-04-20T15:07:00.000Z" },
      revivedViews: [{ symbol: "SYNTA", expectedReturnPct: 12 }, { symbol: "SYNTB", expectedReturnPct: 9 }],
      revivedDates: { "equity:SYNTA": "2031-04-20T15:09:00.000Z", "equity:SYNTB": "2031-04-20T15:07:00.000Z" },
      accumulatedCount: 14 });
    expect(result.partial.lines.find((l: any) => l.symbol === "SYNTA")).toMatchObject({ rank: null, horizonReturnPct: null, unranked: "Estimate withdrawn on 2031-04-20: Same-note forecast withdrawn" });
    expect(result.partial.lines.find((l: any) => l.symbol === "SYNTB")).toMatchObject({ horizonReturnPct: 9 });
    for (const lines of [result.partial.revivedLines, result.partial.accumulatedLines]) {
      expect(lines.find((l: any) => l.symbol === "SYNTA")).toMatchObject({ horizonReturnPct: 12 });
      expect(lines.find((l: any) => l.symbol === "SYNTB")).toMatchObject({ horizonReturnPct: 9 });
    }
    expect(result.legacy).toMatchObject({ symbol: "CASH", expectedReturnPct: 1 });
    expect(result.ladder.lines.find((l: any) => l.symbol === "SYNTB")).toMatchObject({ rank: null, unranked: expect.stringContaining("Not yet checked") });
    expect(result.readerBrokerCalls).toBe(0); expect(result.network).toBe(0);
    const scenario = { returnBasis: "Synthetic growth input: 17%; Downside case: -5%", lossKind: "scenario", loss: "loses 20% of this position in a fall to 80; a scenario, not a cap; losses can be greater." };
    expect(result.ladder.lines.find((l: any) => l.symbol === "SYNTA")).toMatchObject({ state: "checked", latestResultsDate: "2031-04-19", stale: false, ...scenario });
    expect(result.ladder.lines.find((l: any) => l.symbol === "SYNTA")).toMatchObject({ rank: 1, horizonReturnPct: 12, horizon: "2032-04-19" });
    expect(result.ladder.lines.find((l: any) => l.symbol === "CASH")).toMatchObject({ rank: 2, beatsHurdle: false, returnBasis: "return basis missing", lossKind: "unlabelled", loss: "loses 1% of this position, unlabelled as exit or scenario." });
    // A saved cash view without parts still ranks: cash is exempt from the downside rule.
    expect(result.ladder.lines.find((l: any) => l.symbol === "CASH").unranked).toBeUndefined();
    expect(result.log.ladder).toEqual({ ...scenario, beatsHurdle: true, bottomRung: { symbol: "SYNTA", beats: false, taxDate: "tax date unknown" } });
    expect(result.summary).toMatchObject({ topRung: { symbol: "SYNTA", ...scenario }, hurdle: { symbol: "SYNTH", lossKind: "exit", loss: "loses 20% of this position at the exit of 80; gaps can lose more." }, bottomRung: { symbol: "SYNTA", taxDate: "tax date unknown" }, noView: 0 });
    expect(result.summarySize).toBeLessThanOrEqual(4000); expect(result.compactSize).toBeLessThanOrEqual(result.target);
    // Verify the registered read-only surface without starting an MCP server.
    const server = readFileSync(join(import.meta.dir, "../src/server.ts"), "utf8");
    expect(server).toContain('registerTool("ladder"'); expect(server).toContain("ladderView: ladderViewWriteSchema.optional()");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

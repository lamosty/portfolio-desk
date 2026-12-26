import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function probe(mode: string): Promise<any> {
  const p = Bun.spawn(["bun", "test/fixtures/opportunity-probe.ts", mode], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out.trim());
}

test("activity preview deduplicates the candidate list and states cost before any provider spend", async () => {
  const r = await probe("plan");
  expect(r.requests).toBe(0);
  expect(r.plan.costEstimate).toMatchObject({ candidates: ["AAA", "BBB"], mode: "cached", maxNewRequests: 2, maxNewCredits: 2, planAllowanceRequestsPerDay: 10000 });
});

test("holdings activity removes duplicate contracts and repeated reads save one session observation", async () => {
  const r = await probe("activity");
  expect(r.requests).toBe(1);
  expect(r.files).toEqual(["2026-09-30.json"]);
  expect(r.first.rows[0]).toMatchObject({ symbol: "AAA", session: "2026-09-30", total: { volume: 40, openInterest: 20 }, coverage: { duplicatesRemoved: 1 } });
});

test("an older quote in the same minute cannot overwrite a newer saved activity observation", async () => {
  expect(await probe("stale-activity")).toEqual({ latest: "2026-09-30T15:00:40.000Z", expiryEnd: "2026-11-13" });
});

test("fiscal rollover is not a revision; subsequent same-period estimate change keeps both observation clocks", async () => {
  const r = await probe("revision");
  expect(r.first[0]).toMatchObject({ fiscal: "2026Q3", surpriseEPS: 0.2, surprisePct: 20 });
  expect(r.rolled[0]).toMatchObject({ fiscal: "2026Q4", estimatedEPS: 2 });
  expect(r.rolled[0].observedEstimateChange).toBeUndefined();
  expect(r.rolled[0].surprisePct).toBeUndefined();
  expect(r.revised[0].observedEstimateChange).toEqual({ previousEPS: 2, currentEPS: 2.25, currency: "USD", changeEPS: 0.25, previousObservedAt: "2026-09-30T15:20:00.000Z", observedAt: "2026-09-30T15:40:00.000Z", previousProviderUpdated: "2026-09-30T15:20:00.000Z", providerUpdated: "2026-09-30T15:40:00.000Z" });
  expect(r.observations).toBe(3);
});

test("an estimate baseline survives the period disappearing from the latest provider result", async () => {
  const r = await probe("history");
  expect(r.revised[0]).toMatchObject({ fiscal: "2026Q3", estimatedEPS: 1.25, observedEstimateChange: { previousEPS: 1, currentEPS: 1.25, changeEPS: 0.25, previousObservedAt: "2026-09-30T15:00:00.000Z" } });
});

test("release-day earnings refresh after fifteen minutes rather than hiding new actuals for a day", async () => {
  const r = await probe("ttl");
  expect(r.reportRequests).toBe(2);
  expect(r.rows[0].reportedEPS).toBe(1.2);
});

test("batch earnings preserve surprise, reaction and update times with candidate duplicates removed", async () => {
  const r = await probe("earnings");
  expect(r.rows.length).toBe(1);
  expect(r.rows[0].recent[0]).toMatchObject({ fiscal: "2026Q3", surprisePct: 20, updated: "2026-09-30T15:00:00.000Z", fetchedAt: "2026-09-30T15:00:00.000Z", priceReaction: { changePct: 10, from: "2026-09-24", through: "2026-09-25" } });
});

test("missing local earnings reaction closes are retrieved without inventing bars or changing the report session", async () => {
  const r = await probe("earnings-fallback");
  expect(r.rows[0].recent[0].priceReaction).toMatchObject({ from: "2026-09-24", through: "2026-09-25", changePct: 10, source: "MarketData daily closes, split-adjusted, dividends unadjusted; prior dates only." });
});

test("symbol opt-in volume uses matched minutes from one provider and reports the baseline coverage", async () => {
  const r = await probe("volume");
  expect(r.intradayVolume).toMatchObject({ completedSessionMinutes: 90, cumulativeVolume: 1800, typicalCumulativeVolume: 900, relativeVolume: 2, asOf: "2026-09-30T15:00:00.000Z", requestedBaselineSessions: 2 });
  expect(r.intradayVolume.baselineSessions).toEqual([{ date: "2026-09-28", volume: 900 }, { date: "2026-09-29", volume: 900 }]);
});

test("today's newest delayed provider candle is omitted even when its wall-clock age exceeds one minute", async () => {
  const p = Bun.spawn(["bun", "test/fixtures/opportunity-probe.ts", "delayed"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(JSON.parse(out)).toEqual({ todayBars: 90, todayLast: "2026-09-30T14:59:00.000Z", historyBars: 90 });
});

test("MCP schemas carry batch activity, earnings discovery and intraday volume flags into the real handlers", async () => {
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/opportunity-probe.ts", "mcp"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  const client = new Client({ name: "opportunity-test", version: "1" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBeFalsy();
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  try {
    const activity = await call("option_chain", { activity: true, symbols: ["AAA"], fetch: true });
    expect(activity.rows[0].total.volume).toBe(40);
    const earnings = await call("earnings", { symbols: ["AAA"], refresh: true });
    expect(earnings.rows[0].recent[0].surprisePct).toBe(20);
    const s = await call("symbol", { symbol: "AAA", withVolume: true, volumeSessions: 2 });
    expect(s.intradayVolume.relativeVolume).toBe(2);
  } finally { await client.close(); }
});

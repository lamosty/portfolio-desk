import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function withDesk(mode: string, run: (call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: "option-rv-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/option-rv-probe.ts", mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error("Synthetic MCP call failed");
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    });
  } finally { await client.close(); }
}

for (const mode of ["zero", "owned"]) test(`${mode}: stored-IV basket MCP preview returns dated facts, deduplicates symbols and spends zero credits`, async () => {
  await withDesk(mode, async (call) => {
    const r = await call("option_chain", { relativeValue: true, symbols: ["aaa", "AAA"] });
    expect(r.costEstimate).toMatchObject({ candidates: ["AAA"], mode: "cached", maxNewRequests: 1, maxNewCredits: 1 });
    expect(r.budget.usedLast24h).toBe(0);
    expect(r.rows).toHaveLength(1);
    const v = r.rows[0];
    expect(v.referenceIV).toMatchObject({ asOf: "2026-09-30T20:00:00Z", ivPct: 20, priorObservations: 3, percentilePct: 33.333, rankPct: 50, minusRV20Pp: 20, minusRV60Pp: -.494 });
    expect(v.realizedVolatility.rv20).toMatchObject({ pct: 0, asOf: "2026-09-30" });
    expect(v.realizedVolatility.rv60).toMatchObject({ pct: 20.494, asOf: "2026-09-30" });
    expect(v.termStructure).toHaveLength(2);
    expect(v.termStructure[0]).toMatchObject({ expiration: "2026-10-20", dte: 20, atmIVPct: 20, call25DeltaIVPct: 20, put25DeltaIVPct: 20, putMinusCall25DeltaPp: 0 });
    expect(v.coverage).toMatchObject({ storedSnapshots: 5, unreadableOrNonProviderSnapshots: 1 });
  });
});

test("optional cached IV refresh costs one credit, keeps prior histories and dates RV before intraday IV", async () => {
  await withDesk("refresh", async (call) => {
    const args = { relativeValue: true, symbols: ["AAA"] };
    expect((await call("option_chain", args)).budget.usedLast24h).toBe(0);
    const r = await call("option_chain", { ...args, fetch: true });
    expect(r.budget.usedLast24h).toBe(1);
    expect(r.rows[0].source).toBe("marketdata_cached_chain");
    expect(r.rows[0].referenceIV).toMatchObject({ asOf: "2026-10-01T15:00:00.000Z", ivPct: 25, priorObservations: 4, percentilePct: 75, rankPct: 75, minusRV20Pp: 25, minusRV60Pp: 4.506 });
    expect(r.rows[0].realizedVolatility.rv20.asOf).toBe("2026-09-30");
    expect(r.rows[0].termStructure[0]).toMatchObject({ atmIVPct: 25, putMinusCall25DeltaPp: 10 });
    expect((await call("option_chain", { ...args, fetch: true })).budget.usedLast24h).toBe(1);
  });
});

test("ordinary option tools include stored volatility without extra IV requests and share one earnings check", async () => {
  await withDesk("calc", async (call) => {
    const chain = await call("option_chain", { symbol: "AAA", side: "call", dte: 30 });
    expect(chain.volatility.referenceIV).toMatchObject({ ivPct: 20, rankPct: 50 });
    expect(chain.rows[0]).toMatchObject({ ivMinusRV20Pp: 20, ivMinusRV60Pp: -.494 });
    expect(chain.budget.usedLast24h).toBe(2);
    const calc = await call("options_calc", { symbol: "AAA", strategy: "long_call", strike: 100, dte: 30 });
    expect(calc.volatility.referenceIV).toMatchObject({ ivPct: 20, rankPct: 50 });
    expect(calc.legs[0]).toMatchObject({ ivMinusRV20Pp: 20, ivMinusRV60Pp: -.494 });
    expect(calc.budget.usedLast24h).toBe(3);
  });
});


test("a paid provider surface becomes next session's history and repeated reads do not duplicate daily observations", async () => {
  const p = Bun.spawn(["bun", "test/fixtures/option-rv-probe.ts", "retention"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code) throw new Error(err);
  const r = JSON.parse(out);
  expect(r.first).toMatchObject({ priorObservations: 4, ivPct: 25, rankPct: 75, percentilePct: 75 });
  expect(r.second).toMatchObject({ priorObservations: 5, ivPct: 25, rankPct: 75, percentilePct: 60 });
  expect(r.stored).toEqual(r.second);
  expect(r.retained).toBe(2);
});


test("the history window is dated to the stored IV observation, not the later day the agent reads it", async () => {
  await withDesk("boundary", async (call) => {
    const r = await call("option_chain", { relativeValue: true, symbol: "AAA" });
    expect(r.rows[0].referenceIV).toMatchObject({ asOf: "2026-09-30T20:00:00Z", priorObservations: 4, from: "2025-09-30", percentilePct: 50, rankPct: 50 });
    expect(r.budget.usedLast24h).toBe(0);
  });
});


test("RV can include the completed NYSE half-day close at 13:00 New York, before the regular 16:00 close", async () => {
  await withDesk("early", async (call) => {
    const r = await call("option_chain", { relativeValue: true, symbol: "AAA", fetch: true });
    expect(r.rows[0].asOf).toBe("2026-11-27T18:00:00.000Z");
    expect(r.rows[0].realizedVolatility.rv20).toMatchObject({ asOf: "2026-11-27", pct: 0 });
    expect(r.rows[0].realizedVolatility.rv60).toMatchObject({ asOf: "2026-11-27", pct: 20.494 });
  });
});

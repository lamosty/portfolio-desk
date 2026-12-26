import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseFlexExecutionEvidence, parseFlexTrades } from "../src/data/flex";

async function probe(mode: string) {
  const proc = Bun.spawn([process.execPath, "test/fixtures/standing-plan-data-probe.ts", mode], { cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(proc.stdout).text(), error = await new Response(proc.stderr).text();
  expect(await proc.exited, error).toBe(0); const data = JSON.parse(output); expect(data.calls).toEqual({ broker: 0, network: 0 }); return data;
}
const xml = (body: string) => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="synthetic-book" fromDate="20320105" toDate="20320107" currency="EUR" whenGenerated="2032-01-08T06:00:00Z"><Trades>${body}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
const row = (side: string, dated = true) => `<Trade accountId="synthetic-book" symbol="SYNTH" currency="EUR" assetCategory="STK" quantity="5" tradePrice="15" buySell="${side}" ${dated ? 'tradeDate="20320106"' : ""}/>`;
test("original parser keeps known/unknown and undated sides without changing normalized legacy BUY", () => {
  expect(parseFlexTrades(xml(row("UNKNOWN"))).trades[0]!.side).toBe("BUY");
  expect(parseFlexExecutionEvidence(xml(row("UNKNOWN"))).executions[0]!.side).toBeNull();
  expect(parseFlexExecutionEvidence(xml(row("BUY", false))).executions[0]).toMatchObject({ side: "BUY", date: null });
  expect(parseFlexExecutionEvidence(xml(row("SELL", false))).executions[0]).toMatchObject({ side: "SELL", date: null });
  expect(parseFlexExecutionEvidence(xml('<Lot symbol="SYNTH"/>')).executions).toEqual([]);
  for (const bad of ["{", xml("").replace("<Trades></Trades>", ""), xml(`<Wrapper>${row("BUY")}</Wrapper>`), xml('<Trade levelOfDetail="SUMMARY"/>'),
    xml("").replace('fromDate="20320105"', 'fromDate="bad"'),
    xml(row("BUY")).replace('toDate="20320107"', 'toDate="bad"'),
    xml(row("BUY")).replace('tradeDate="20320106"', 'tradeDate="20320109"'), xml(row("BUY")).replace('<Trade accountId="synthetic-book"', '<Trade accountId="other-book"')]) {
    expect(parseFlexExecutionEvidence(bad).valid).toBe(false);
  }
});
test("saved projection preserves schedule/status and exposes strict evidence with source-only native availability", async () => {
  const normal = await probe("normal"), p = normal.plans[0];
  expect(p.planId).toBe("synthetic-rule"); expect(p.weeklyBasePctPortfolio).toBe(.75);
  expect(p.thisWeek).toMatchObject({ scheduled: 75, status: "bought", scheduledPctPortfolio: .75, pageScheduledPctPortfolio: .75,
    purchaseFacts: { hasObservedGrossBuys: true, confirmedDoneBandReached: null, coverage: { missingDays: ["2032-01-08"] } } });
  expect(p.indicativeSteps.currentScore.score).toBe(p.currentScore.score); expect(p.indicativeSteps.currentScore.date).toBe(p.currentScore.date);
  expect(p.indicativeSteps.products).toHaveLength(2);
  expect(p.indicativeSteps.products[0].mapping.available).toBe(true);
  expect(p.indicativeSteps.products[1].mapping.reason).toBe("common_exposure_unavailable");
  for (const mode of ["pause", "review"]) {
    const plan = (await probe(mode)).plans[0]; expect(plan.weeklyBasePctPortfolio).toBe(.75);
    expect(plan.thisWeek.scheduled).toBe(0); expect(plan.thisWeek.pageScheduledPctPortfolio).toBe(0);
  }
});
test("native unit proof honors required contract identity with matching, missing and conflicting controls", async () => {
  expect((await probe("identity-match")).plans[0].indicativeSteps.products[0].mapping.available).toBe(true);
  for (const mode of ["identity-mismatch", "identity-missing"]) {
    const plan = (await probe(mode)).plans[0]; expect(plan.indicativeSteps.products).toHaveLength(2);
    expect(plan.indicativeSteps.products[0].mapping).toMatchObject({ available: false, ratio: null, reason: "configured_native_identity_unavailable" });
  }
  expect((await probe("normal")).plans[0].indicativeSteps.products[0].mapping.available).toBe(true);
});
test("closed-lot/order-only reports cannot prove absence, while full empty and mixed execution reports remain supported", () => {
  const closed = '<Trade levelOfDetail="CLOSED_LOT" symbol="SYNTH"/>';
  for (const body of [closed, '<Lot levelOfDetail="CLOSED_LOT" symbol="SYNTH"/>', '<Order symbol="SYNTH"/>']) expect(parseFlexExecutionEvidence(xml(body)).valid).toBe(false);
  expect(parseFlexExecutionEvidence(xml("")).valid).toBe(true);
  expect(parseFlexExecutionEvidence(xml(row("BUY") + closed))).toMatchObject({ valid: true, executions: [{ side: "BUY" }] });
});
test("original report clock is retained; future/unzoned sources cannot authorize purchase or absence", async () => {
  const source = parseFlexExecutionEvidence(xml(""));
  expect(source).toMatchObject({ generatedAt: "2032-01-08T06:00:00Z", observationAt: "2032-01-08T06:00:00.000Z" });
  for (const mode of ["future-zero", "future-undated", "ambiguous-zero", "ambiguous-undated"]) {
    const f = (await probe(mode)).plans[0].thisWeek.purchaseFacts;
    expect(f.canConfirmGrossBuyAbsence).toBe(false); expect(f.hasObservedUndatedBuys).toBe(false); expect(f.hasObservedGrossBuys).toBe(false);
  }
});
test("raw modern positive evidence is distinct from synthesized legacy completion and selected source fallback", async () => {
  const modern = await probe("zero"); expect(modern.raw.source).toBe("owned"); expect(modern.raw.rows.at(-1).rawComplete).toBe(true);
  const unknown = await probe("raw-unknown"); expect(unknown.normalized.complete).toBe(true);
  expect(unknown.raw.source).toBe("owned"); expect(unknown.raw.rows.at(-1).rawComplete).toBeNull();
  expect(unknown.raw.rows.at(-1).provenance.session).toBeNull(); expect(unknown.raw.rows.at(-1).provenance.source).toBeNull();
  expect(unknown.plans[0].indicativeSteps.products[0].mapping.available).toBe(false);
  const fallback = await probe("malformed-own"); expect(fallback.raw.source).toBe("legacy"); expect(fallback.raw.rows.at(-1).rawComplete).toBe(true);
});
test("original undated and unknown-side facts survive source integration as opposite controls", async () => {
  const undated = (await probe("undated")).plans[0].thisWeek.purchaseFacts;
  expect(undated).toMatchObject({ hasObservedUndatedBuys: true, hasObservedGrossBuys: false, hasUndatedUnknownSideBlockers: false });
  const unknown = (await probe("unknown-side")).plans[0].thisWeek.purchaseFacts;
  expect(unknown).toMatchObject({ hasObservedUndatedBuys: false, hasObservedGrossBuys: false, hasUnverifiedMatchingExecutions: true, canConfirmGrossBuyAbsence: false });
  expect((await probe("duplicate-id")).plans).toEqual([]);
  expect((await probe("duplicate-legacy")).plans.map((p: any) => p.planId)).toEqual([null, null]);
});
test("actual whats_new MCP carries additive compact/full steps and safe facts with zero provider or broker calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "standing-plan-mcp-")), counter = join(root, "calls.json");
  const client = new Client({ name: "standing-plan-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/standing-plan-data-probe.ts", "mcp", counter],
    cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    const call = async (detail: boolean) => {
      const r = await client.callTool({ name: "whats_new", arguments: { peek: true, detail } }); expect(r.isError).not.toBe(true);
      return JSON.parse((r.content as { text: string }[])[0]!.text).standingPlans[0];
    };
    const compact = await call(false), full = await call(true);
    expect(compact.planId).toBe("synthetic-rule"); expect(compact.indicativeSteps).not.toHaveProperty("probeEvidence");
    expect(full.indicativeSteps.probeEvidence.length).toBeLessThanOrEqual(128);
    expect(compact.thisWeek.purchaseFacts).toEqual(full.thisWeek.purchaseFacts);
    expect(JSON.parse(readFileSync(counter, "utf8"))).toEqual({ broker: 0, network: 0 });
    expect(JSON.stringify(full.thisWeek.purchaseFacts)).not.toContain("synthetic-book");
  } finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
}, 30000);

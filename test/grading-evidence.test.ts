import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function connect(dir: string, mode: string) {
  const client = new Client({ name: "grading-evidence", version: "1" });
  await client.connect(new StdioClientTransport({ command: "bun", args: ["test/fixtures/grading-evidence-probe.ts", dir, mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  return client;
}
async function call(client: Client, name: string, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  expect(response.isError).toBeFalsy();
  return JSON.parse((response.content as { text: string }[])[0]!.text);
}
for (const mode of ["partial-legacy", "partial-v2"]) test(`public follow-through excludes a retained partial close (${mode}) without deleting its evidence`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-grade-evidence-"));
  const client = await connect(dir, mode);
  try {
    const r = (await call(client, "whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
    expect(r).toMatchObject({ priceBasis: "eod_close", priceAsOf: "2026-09-29", priceEvidence: { price: 100 }, result: { asOf: "2026-09-29", pct: 0, vsBenchmarkPct: 0 }, exit: { hit: false } });
    expect(r.gradingEvidence).toEqual({ excludedStockDates: ["2026-09-30"], excludedBenchmarkDates: [], warning: "Partial daily observations are retained as evidence but excluded from grading and entry/exit signals." });
    const saved = JSON.parse(readFileSync(join(dir, "grades/partial.json"), "utf8"));
    expect(saved.stock.find((b: any) => b.date === "2026-09-30")).toMatchObject({ date: "2026-09-30", close: 80, complete: false });
    expect((await call(client, "scoreboard", {})).recent[0]).toMatchObject({ observationDate: "2026-09-29", nowPct: 0, plan: { exitStatus: "not_observed" } });
    const source = JSON.parse(readFileSync(join(dir, "market-history/aaa.json"), "utf8"));
    source.series.TRADES[2] = { ...source.series.TRADES[1], date: "2026-09-30", open: 95, high: 95, low: 95, close: 95, complete: true };
    writeFileSync(join(dir, "market-history/aaa.json"), JSON.stringify(source));
    const repaired = (await call(client, "whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
    expect(repaired).toMatchObject({ priceAsOf: "2026-09-30", result: { pct: -5 }, exit: { hit: false } });
    expect(repaired.gradingEvidence).toBeUndefined();
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public follow-through observes a repaired stock exit when that session's benchmark price is partial", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-benchmark-calendar-"));
  const client = await connect(dir, "benchmark-partial-exit");
  try {
    const r = (await call(client, "whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
    expect(r).toMatchObject({ priceBasis: "eod_close", priceAsOf: "2026-09-30", priceEvidence: { price: 85, verifiedRegularClose: true }, entry: { status: "traded", observedOn: "2026-09-29" }, exit: { hit: true, observedOn: "2026-09-30" } });
    expect(r.result).toEqual({ unavailable: "no benchmark close at the current stock endpoint 2026-09-30" });
    const g = (await call(client, "scoreboard")).recent[0];
    expect(g).toMatchObject({ observationDate: "2026-09-29", sessions: 1, nowPct: -15, ungraded: "no benchmark close at the current stock endpoint 2026-09-30", plan: { exitStatus: "observed", exitObservation: { date: "2026-09-30", levelPct: -10, openPct: -15, gapBeyond: true } } });
    expect(g.nowVsBenchPct).toBeUndefined();
    const saved = JSON.parse(readFileSync(join(dir, "grades/calendar.json"), "utf8"));
    expect(saved.excluded.benchmark).toEqual(["2026-09-30"]);
    expect(saved.benchmark.find((b: any) => b.date === "2026-09-30")).toMatchObject({ close: 100, complete: false });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public scoreboard refuses an explicitly rejected expiry session instead of settling on the preceding close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-rejected-expiry-"));
  let client = await connect(dir, "rejected-option-expiry");
  try {
    const r = await call(client, "scoreboard");
    expect(r.recent[0].option).toEqual({ expiry: "2026-09-30", status: "unavailable", note: "no verified AAA close on the explicitly rejected expiry session 2026-09-30; not settled on an older price" });
    expect(r.recent[0].ungraded).toBe("no verified AAA close on the explicitly rejected expiry session 2026-09-30; not settled on an older price");
    expect(r.summary.all).toEqual({ ideas: 1, ungraded: 1 });
    const saved = JSON.parse(readFileSync(join(dir, "grades/calendar.json"), "utf8"));
    expect(saved.excluded.stock).toEqual(["2026-09-30"]);
    expect(saved.excluded.benchmark).toEqual(["2026-09-30"]);
    expect(saved.optionPriceRevision).toBeUndefined();
    // Calendar evidence must also survive a first read with no old partial prices to retain.
    rmSync(join(dir, "grades/calendar.json"));
    expect((await call(client, "scoreboard")).recent[0].option).toEqual(r.recent[0].option);
    const calendarOnly = JSON.parse(readFileSync(join(dir, "grades/calendar.json"), "utf8"));
    expect(calendarOnly.excluded.stock).toEqual(["2026-09-30"]);
    expect(calendarOnly.excluded.benchmark).toEqual(["2026-09-30"]);
    expect(calendarOnly.stock.some((b: any) => b.date === "2026-09-30")).toBe(false);
    expect(calendarOnly.benchmark.some((b: any) => b.date === "2026-09-30")).toBe(false);
    await client.close(); client = await connect(dir, "restart-calendar");
    expect((await call(client, "scoreboard")).recent[0].option).toEqual(r.recent[0].option);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [mode, rejected] of [["closure-holiday", "2026-09-07"], ["closure-weekend", "2026-09-06"]]) test(`public tools ignore a rejected SPY closure placeholder (${mode}) without losing its warning`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-closure-calendar-"));
  const client = await connect(dir, mode!);
  try {
    const g = (await call(client, "scoreboard")).recent[0];
    expect(g).toMatchObject({ observationDate: "2026-09-04", sessions: 1, nowPct: -15, nowVsBenchPct: -25, plan: { exitStatus: "observed", exitObservation: { date: "2026-09-08", levelPct: -10, openPct: -15, gapBeyond: true } } });
    expect(g.missingCloseDates).toBeUndefined();
    const r = (await call(client, "whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
    expect(r).toMatchObject({ priceAsOf: "2026-09-08", priceEvidence: { price: 85, verifiedRegularClose: true }, exit: { hit: true, observedOn: "2026-09-08" }, result: { asOf: "2026-09-08", pct: -15, vsBenchmarkPct: -25 } });
    expect(r.gradingEvidence).toEqual({ excludedStockDates: [], excludedBenchmarkDates: [rejected], warning: "Partial daily observations are retained as evidence but excluded from grading and entry/exit signals." });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const [mode, expiry] of [["closure-holiday-option", "2026-09-07"], ["closure-weekend-option", "2026-09-06"]]) test(`public option settlement permits the verified preceding close on a rejected US closure placeholder (${mode})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-closure-expiry-"));
  const client = await connect(dir, mode!);
  try {
    const r = await call(client, "scoreboard");
    expect(r.recent[0].option).toEqual({ expiry, status: "settled", returnOnRiskPct: -100, settledOn: "2026-09-04", ...(mode === "closure-holiday-option" ? { note: "no bar on the expiry date; settled on the 2026-09-04 close" } : {}) });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public grading with an unknown non-US benchmark uses observed prices, without promoting rejected placeholders", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-foreign-calendar-"));
  let client = await connect(dir, "closure-foreign");
  try {
    expect((await call(client, "scoreboard")).recent[0]).toMatchObject({ sessions: 1, plan: { exitStatus: "observed", exitObservation: { date: "2026-09-08" } } });
    await client.close(); client = await connect(dir, "closure-foreign-valid");
    expect((await call(client, "scoreboard")).recent[0]).toMatchObject({ sessions: 2, plan: { exitStatus: "observed", exitObservation: { date: "2026-09-07" } } });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public option grading cannot infer holiday settlement from an unknown non-US benchmark's rejected record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-foreign-expiry-"));
  const client = await connect(dir, "closure-foreign-option");
  try {
    const r = await call(client, "scoreboard");
    expect(r.recent[0].option).toEqual({ expiry: "2026-09-07", status: "unavailable", note: "expiry calendar unavailable for benchmark NONUS.L; rejected observations do not verify a AAA settlement price on 2026-09-07" });
    expect(r.summary.all).toEqual({ ideas: 1, ungraded: 1 });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

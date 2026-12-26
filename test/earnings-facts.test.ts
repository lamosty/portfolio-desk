import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function connect(dir: string, mode?: string, dataDir?: string) {
  const client = new Client({ name: "earnings-facts-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: "bun", args: ["test/fixtures/earnings-facts-probe.ts", dir, mode ?? "normal", ...(dataDir ? [dataDir] : [])], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(JSON.stringify(r.content));
  expect(r.isError).toBeFalsy();
  return JSON.parse((r.content as { text: string }[])[0]!.text);
}
const confirmation = { symbol: "AAA", fiscal: "2026Q3", reportDate: "2026-10-08", reportTime: "before market open", sourceUrl: "https://issuer.example/results-calendar" };
const estimated = { date: "2026-10-19", time: "during market hours", fiscal: "2026Q3", dateStatus: "estimated", dateSource: "provider_projection" };
const confirmed = { date: "2026-10-08", time: "before market open", fiscal: "2026Q3", dateStatus: "confirmed", dateSource: "issuer", sourceUrl: "https://issuer.example/results-calendar", recordedAt: "2026-10-01T15:00:00.000Z", providerDate: { reportDate: "2026-10-19", reportTime: "during market hours", dateStatus: "estimated" } };

test("sourced forward ranges and points survive restart beside issuer results and replacement removes guidance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-guidance-"));
  let client = await connect(dir);
  const guidance = { period: "2026Q4", metric: "diluted earnings per share in USD", basis: "adjusted", low: 0, high: 0.4, sourceUrl: "https://issuer.example/outlook" };
  const input = { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-24", reportedEPS: 0.1 };
  try {
    await call(client, "confirm_earnings", { ...input, guidance });
    await client.close(); client = await connect(dir);
    const row = (await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === input.fiscal);
    expect(row.guidance).toEqual(guidance);
    expect(row.issuerResult.reportedEPS).toBe(0.1);
    expect(row.dateConfirmation.guidance).toEqual(guidance);
    const { low, high, ...evidence } = guidance;
    const point = { ...evidence, point: 0 };
    await call(client, "confirm_earnings", { ...input, guidance: point });
    expect((await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === input.fiscal).guidance).toEqual(point);
    await call(client, "confirm_earnings", input);
    expect((await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === input.fiscal).guidance).toBeUndefined();
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("guidance rejects incomplete, mixed, reversed and unsourced values without overwriting evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-guidance-invalid-")), client = await connect(dir);
  const evidence = { period: "2026Q4", metric: "revenue in USD millions", basis: "reported", sourceUrl: "https://issuer.example/outlook" };
  try {
    await call(client, "confirm_earnings", confirmation);
    const file = join(dir, "desk/earnings-confirmations/AAA-2026Q3.json"), before = readFileSync(file, "utf8");
    for (const fields of [{}, { low: 1 }, { high: 2 }, { low: 2, high: 1 }, { low: 1, high: 2, point: 1.5 }, { point: 1, basis: "unknown" }, { point: 1, period: " " }, { point: 1, metric: " " }, { point: 1, sourceUrl: "http://issuer.example/outlook" }, { point: 1, sourceUrl: "https://user:password@issuer.example/outlook" }]) {
      const result = await client.callTool({ name: "confirm_earnings", arguments: { ...confirmation, guidance: { ...evidence, ...fields } } });
      expect(result.isError).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("distinct provider and issuer fiscal periods retain their dates and evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-fiscal-mismatch-")), client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q4", reportDate: "2026-10-22" });
    const view = await call(client, "earnings", { symbol: "AAA" });
    expect(view.upcoming[0]).toMatchObject({ fiscal: "2026Q3", reportDate: "2026-10-19", dateSource: "provider_projection" });
    expect(view.upcoming[1]).toMatchObject({ fiscal: "2026Q4", reportDate: "2026-10-22", dateSource: "issuer", providerDate: null });
    expect(view.upcoming[0].providerDiscrepancy).toBeUndefined();
    expect(view.upcoming[0].dateConfirmation).toBeUndefined();
    await call(client, "confirm_earnings", confirmation);
    const samePeriod = await call(client, "earnings", { symbol: "AAA" });
    expect(samePeriod.upcoming.filter((r: any) => r.fiscal === "2026Q3")).toHaveLength(1);
    expect(samePeriod.upcoming.find((r: any) => r.fiscal === "2026Q3")).toMatchObject({ reportDate: "2026-10-08", providerDate: { reportDate: "2026-10-19" }, providerDiscrepancy: { status: "unresolved", kind: "date" } });
    // A stale provider actual cannot hide the issuer's newly confirmed future event.
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2", reportDate: "2026-10-23" });
    expect((await call(client, "earnings", { symbol: "AAA" })).upcoming.find((r: any) => r.fiscal === "2026Q2")).toMatchObject({ reportDate: "2026-10-23", dateSource: "issuer", resultStatus: "scheduled" });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a stale provider actual cannot hide a confirmed future release from the sale warning or option expiry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-pending-")), client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2" });
    expect((await call(client, "earnings", { symbol: "AAA" })).upcoming[0]).toMatchObject({ fiscal: "2026Q2", reportDate: "2026-10-08", resultStatus: "scheduled" });
    const symbol = await call(client, "symbol", { symbol: "AAA", withOptions: true });
    expect(symbol.beforeResults).toMatchObject({ date: "2026-10-08", confirmed: true, daysLeft: 7 });
    expect(symbol.options).toMatchObject({ spansEarnings: true, nextEarnings: { date: "2026-10-08", fiscal: "2026Q2", dateSource: "issuer" } });
    const chain = await call(client, "option_chain", { symbol: "AAA", expiration: "2026-10-16", side: "call" });
    expect(chain.spansEarnings).toBe(true);
    expect(chain.earningsBeforeExpiry).toContainEqual(expect.objectContaining({ date: "2026-10-08", fiscal: "2026Q2", dateSource: "issuer" }));
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a completed quarter does not dispute the next estimate, while different fiscal labels on the same release date stay unresolved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-fiscal-evidence-")), client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-24", reportedEPS: 0.1 });
    const ordinary = await call(client, "earnings", { symbol: "AAA" });
    expect(ordinary.upcoming[0].providerDiscrepancy).toBeUndefined();
    expect(ordinary.providerDiscrepancies).toEqual([]);
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q4", reportDate: "2026-10-19" });
    const conflict = await call(client, "earnings", { symbol: "AAA" });
    expect(conflict.upcoming.find((r: any) => r.fiscal === "2026Q3")).toMatchObject({ providerDiscrepancy: { kind: "fiscal", status: "unresolved", issuerFiscalPeriods: ["2026Q4"] } });
    expect(conflict.upcoming.filter((r: any) => r.reportDate === "2026-10-19")).toHaveLength(2);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("stale provider actuals and reactions stay on their original date until current-release evidence exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-actual-date-")), client = await connect(dir, "release-day");
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2" });
    const releaseDay = await call(client, "earnings", { symbol: "AAA" });
    const pending = releaseDay.upcoming.find((r: any) => r.fiscal === "2026Q2");
    expect(pending).toMatchObject({ reportDate: "2026-10-08", dateSource: "issuer", resultStatus: "scheduled" });
    for (const key of ["reportedEPS", "surpriseEPS", "surprisePct", "issuerResult", "priceReaction"]) expect(pending[key]).toBeUndefined();
    expect(releaseDay.recent.some((r: any) => r.reportDate === "2026-10-08")).toBe(false);
    expect(releaseDay.recent.find((r: any) => r.fiscal === "2026Q2")).toMatchObject({ reportDate: "2026-09-24", reportedEPS: 1.2, dateSource: "provider_historical", priceReaction: { through: "2026-09-25", changePct: 13.4 } });

    const past = { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-29" };
    await call(client, "confirm_earnings", past);
    const overdue = (await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === "2026Q2" && r.dateSource === "issuer");
    expect(overdue).toMatchObject({ reportDate: past.reportDate, resultStatus: "past_date_no_provider_result" });
    expect(overdue.reportedEPS).toBeUndefined();
    expect(overdue.priceReaction.unavailable).toBeDefined();
    expect(overdue.priceReaction.changePct).toBeUndefined();

    await call(client, "confirm_earnings", { ...past, reportedEPS: 0.4 });
    const recorded = (await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === "2026Q2" && r.dateSource === "issuer");
    expect(recorded.issuerResult.reportedEPS).toBe(0.4);
    expect(recorded.reportedEPS).toBeUndefined();
    expect(recorded.priceReaction).toMatchObject({ from: "2026-09-28", through: "2026-09-29", changePct: -1.96 });

    await call(client, "confirm_earnings", { ...past, reportDate: "2026-09-24", reportTime: "after market close" });
    const matched = (await call(client, "earnings", { symbol: "AAA" })).recent.filter((r: any) => r.fiscal === "2026Q2");
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ reportDate: "2026-09-24", dateSource: "issuer", reportedEPS: 1.2, priceReaction: { through: "2026-09-25", changePct: 13.4 } });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an issuer date without a recorded result supersedes the same-quarter provider estimate in active calendars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-confirmed-date-")), client = await connect(dir, "post-release");
  try {
    await call(client, "confirm_earnings", confirmation);
    const view = await call(client, "earnings", { symbol: "AAA" });
    expect(view.upcoming).toEqual([]);
    const row = view.recent.find((r: any) => r.fiscal === "2026Q3");
    expect(row).toMatchObject({ reportDate: "2026-10-08", dateSource: "issuer", resultStatus: "past_date_no_provider_result" });
    expect(row.issuerResult).toBeUndefined();
    expect(row.providerDiscrepancy.supersededEstimate).toMatchObject({ fiscal: "2026Q3", reportDate: "2026-10-19", estimatedEPS: 3 });
    const symbol = await call(client, "symbol", { symbol: "AAA", withOptions: true });
    expect(symbol.beforeResults).toBeUndefined();
    expect(symbol.options).toMatchObject({ spansEarnings: false, nextEarnings: null, earningsBeforeExpiry: [] });
    const chain = await call(client, "option_chain", { symbol: "AAA", expiration: "2026-10-20", side: "call" });
    expect(chain).toMatchObject({ spansEarnings: false, nextEarnings: null, earningsBeforeExpiry: [] });
    expect((await call(client, "whats_new", { peek: true })).holdingEarningsNext10d).toEqual([]);
    const { resultsConfirmationGaps } = await import("../src/results-watch");
    writeFileSync(join(dir, "extra.json"), JSON.stringify({ AAA: "2026-10-19" }));
    const gaps = await resultsConfirmationGaps(dir, "2026-10-09", 30, new AbortController().signal, {
      scope: async () => ({ names: new Map(), reasons: new Map([["AAA", ["holding"]]]) }),
      calendar: () => [...view.recent, ...view.upcoming],
    });
    expect(gaps.missing).toEqual([]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("reported 8 October Q3 supersedes the provider's 19 October estimate in every active calendar on 9 October", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-superseded-")), client = await connect(dir, "post-release");
  try {
    await call(client, "confirm_earnings", { ...confirmation, reportedEPS: 0.4 });
    const view = await call(client, "earnings", { symbol: "AAA" });
    expect(view.upcoming).toEqual([]);
    expect(view.recent.find((r: any) => r.fiscal === "2026Q3")).toMatchObject({ reportDate: "2026-10-08", resultStatus: "issuer_result_available", issuerResult: { reportedEPS: 0.4 } });
    expect(view.providerDiscrepancies).toContainEqual(expect.objectContaining({ reportDate: "2026-10-08", status: "unresolved", kind: "date", supersededEstimate: { fiscal: "2026Q3", reportDate: "2026-10-19", reportTime: "during market hours", estimatedEPS: 3, currency: "USD", updated: "2026-10-09T15:00:00.000Z", fetchedAt: "2026-10-09T15:00:00.000Z" } }));
    expect([...view.upcoming, ...view.recent].some((r: any) => r.reportDate === "2026-10-19")).toBe(false);
    const cache = JSON.parse(readFileSync(join(dir, "desk/cache/earnings/AAA.json"), "utf8"));
    expect(cache.rows.find((r: any) => r.fiscal === "2026Q3")).toMatchObject({ reportDate: "2026-10-19", estimatedEPS: 3 });
    const symbol = await call(client, "symbol", { symbol: "AAA", withOptions: true });
    expect(symbol.beforeResults).toBeUndefined();
    expect(symbol.options).toMatchObject({ spansEarnings: false, nextEarnings: null, earningsBeforeExpiry: [] });
    const chain = await call(client, "option_chain", { symbol: "AAA", expiration: "2026-10-20", side: "call" });
    expect(chain).toMatchObject({ spansEarnings: false, nextEarnings: null, earningsBeforeExpiry: [] });
    expect((await call(client, "whats_new", { peek: true })).holdingEarningsNext10d).toEqual([]);
    const { resultsConfirmationGaps } = await import("../src/results-watch");
    writeFileSync(join(dir, "extra.json"), JSON.stringify({ AAA: "2026-10-19" }));
    const gaps = await resultsConfirmationGaps(dir, "2026-10-09", 30, new AbortController().signal, {
      scope: async () => ({ names: new Map(), reasons: new Map([["AAA", ["holding"]]]) }),
      calendar: () => [...view.recent, ...view.upcoming],
    });
    expect(gaps.missing).toEqual([]);
    const { resolveResultsReport } = await import("../src/results-prep");
    expect(await resolveResultsReport("AAA", ["2026-10-19"], [], [], {
      confirmations: () => [view.recent.find((r: any) => r.fiscal === "2026Q3").dateConfirmation],
      calendar: async () => [...view.recent, ...view.upcoming],
    })).toBeUndefined();
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("upcoming sorts distinct releases by date and issuer evidence first within the same release date", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-release-order-")), client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q4", reportDate: "2026-10-22" });
    const first = await call(client, "earnings", { symbol: "AAA" });
    expect(first.upcoming.map((r: any) => [r.reportDate, r.dateSource])).toEqual([["2026-10-19", "provider_projection"], ["2026-10-22", "issuer"]]);
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q4", reportDate: "2026-10-19" });
    const sameDate = await call(client, "earnings", { symbol: "AAA" });
    expect(sameDate.upcoming.map((r: any) => [r.reportDate, r.dateSource, r.fiscal])).toEqual([["2026-10-19", "issuer", "2026Q4"], ["2026-10-19", "provider_projection", "2026Q3"]]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public earnings and option views label bases, overdue results and an expiry three days before the projection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-earnings-facts-"));
  const client = await connect(dir);
  try {
    const e = await call(client, "earnings", { symbol: "AAA" });
    expect(e.upcoming[0]).toMatchObject({ reportDate: "2026-10-19", dateStatus: "estimated", dateSource: "provider_projection", resultStatus: "scheduled", epsAccountingBasis: "unspecified", epsSource: "MarketData" });
    expect(e.recent[0]).toMatchObject({ reportDate: "2026-09-24", reportedEPS: 1.2, estimatedEPS: 1, surprisePct: 20, surpriseVerified: false, dateStatus: "confirmed", dateSource: "provider_historical", epsAccountingBasis: "unspecified", priceReaction: { from: "2026-09-24", through: "2026-09-25", changePct: 13.4, window: "prior close to first post-release close" } });
    expect(e.recent[0].epsBasis).toBe("MarketData provider EPS, typically non-GAAP according to its documentation; this row's accounting basis is unspecified and has not been reconciled to issuer reported or adjusted earnings per share. Consensus basis is also unspecified. The arithmetic surprise is an unverified provider comparison, not a verified company beat or miss.");
    expect(e.recent[0].surpriseWarning).toBe("This is the data provider's own figure, not the company's. In one check of 99 companies it matched neither the company's reported nor its adjusted earnings per share for 38, and its beat or miss disagreed with the market's for 6 of 53. Read the company's release and record its figures with confirm_earnings before calling a beat or a miss.");
    expect(e.upcoming[0].surpriseWarning).toBeUndefined();
    expect(e.recent[1].surpriseWarning).toBeUndefined();
    expect(e.recent[1]).toMatchObject({ reportDate: "2026-09-29", resultStatus: "past_date_no_provider_result", dateStatus: "estimated", resultNote: "The report date has passed, but the provider has no result yet. This does not establish whether the issuer has released earnings; check its announcement or filing." });
    const s = await call(client, "symbol", { symbol: "AAA", withOptions: true });
    expect(s.options).toMatchObject({ expiration: "2026-10-16", spansEarnings: false, nextEarnings: estimated, earningsBeforeExpiry: [] });
    expect(s.options.earningsPendingResults).toEqual([{ date: "2026-09-29", time: "before market open", fiscal: "2026Q1", dateStatus: "estimated", dateSource: "provider_projection", resultStatus: "past_date_no_provider_result", note: "The report date has passed, but the provider has no result yet. This does not establish whether the issuer has released earnings; check its announcement or filing." }]);
    expect(s.earnings.recent[1].resultStatus).toBe("past_date_no_provider_result");
    const chain = await call(client, "option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" });
    expect(chain).toMatchObject({ spansEarnings: false, earningsBeforeExpiry: [] });
    const income = await call(client, "option_chain", { symbols: ["AAA"], income: "short_put", expiryFrom: "2026-10-15", expiryTo: "2026-10-30", fetch: true });
    expect(income.rows[0].contracts[0]).toMatchObject({ spansEarnings: false, earningsBeforeExpiry: [] });
    const study = await call(client, "event_study", { preset: "earnings_surprises", symbols: ["AAA"], surpriseSign: "any", detail: true });
    expect(study.method.reactionWindow).toBe("Prior close to first post-release close; evidence.reactionPct measures this initial move.");
    expect(study.method.forwardReturnWindow).toBe("From first post-release close to the close 1/5/20/60 benchmark sessions later; excludes the initial earnings reaction.");
    expect(study.method.earningsSurpriseBasis).toContain("In one check of 99 companies it matched neither the company's reported nor its adjusted earnings per share for 38, and its beat or miss disagreed with the market's for 6 of 53.");
    expect(study.cases[0]).toMatchObject({ baseDate: "2026-09-25", evidence: { reactionPct: 13.4 } });
    expect(study.cases[0].returns[1]).toEqual({ through: "2026-09-28", rawPct: -10.0529, benchmarkPct: -10.0529, relativePct: 0 });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("one issuer confirmation persists across restart and drives every report/expiry view", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-earnings-"));
  let client = await connect(dir);
  try {
    await call(client, "earnings", { symbol: "AAA" }); // Populate a provider cache before confirming.
    const before = await call(client, "whats_new", { peek: true });
    expect(before.holdingEarningsNext10d).toEqual([]);
    expect(await call(client, "confirm_earnings", confirmation)).toMatchObject({ ...confirmation, dateStatus: "confirmed", dateSource: "issuer", recordedAt: "2026-10-01T15:00:00.000Z" });
    expect(JSON.parse(readFileSync(join(dir, "desk/earnings-confirmations/AAA-2026Q3.json"), "utf8"))).toEqual({ ...confirmation, recordedAt: "2026-10-01T15:00:00.000Z" });
    await client.close(); client = await connect(dir);
    const e = await call(client, "earnings", { symbol: "AAA" });
    expect(e.upcoming[0]).toMatchObject({ reportDate: "2026-10-08", reportTime: "before market open", dateStatus: "confirmed", dateSource: "issuer", providerDate: confirmed.providerDate });
    expect(e.upcoming[0].issuerResult).toBeUndefined();
    expect(e.upcoming[0].dateConfirmation).toEqual({ ...confirmation, recordedAt: "2026-10-01T15:00:00.000Z" });
    const s = await call(client, "symbol", { symbol: "AAA", withOptions: true });
    expect(s.options).toMatchObject({ spansEarnings: true, nextEarnings: confirmed, earningsBeforeExpiry: [confirmed] });
    const w = await call(client, "whats_new", { peek: true });
    expect(w.holdingEarningsNext10d[0]).toEqual({ symbol: "AAA", date: confirmed.date,
      dateStatus: confirmed.dateStatus, time: confirmed.time, fiscal: confirmed.fiscal });
    const full = await call(client, "whats_new", { peek: true, detail: true });
    expect(full.holdingEarningsNext10d[0]).toMatchObject({ symbol: "AAA", reportDate: "2026-10-08", ...confirmed });
    const chain = await call(client, "option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" });
    expect(chain).toMatchObject({ spansEarnings: true, earningsBeforeExpiry: [confirmed] });
    const calc = await call(client, "options_calc", { symbol: "AAA", strategy: "call_debit_spread", expiration: "2026-10-16", strike: 100, secondStrike: 110 });
    expect(calc).toMatchObject({ spansEarnings: true, earningsBeforeExpiry: [confirmed] });
    const income = await call(client, "option_chain", { symbols: ["AAA"], income: "short_put", expiryFrom: "2026-10-15", expiryTo: "2026-10-30", fetch: true });
    expect(income.rows[0].contracts[0]).toMatchObject({ spansEarnings: true, earningsBeforeExpiry: [confirmed] });
    await client.close(); client = await connect(dir, "outage");
    const outage = await call(client, "earnings", { symbol: "AAA", refresh: true });
    expect(outage.upcoming[0]).toMatchObject({ reportDate: "2026-10-08", dateStatus: "confirmed", providerDate: confirmed.providerDate, providerUnavailable: "MarketData.app error: synthetic earnings outage" });
    const file = join(dir, "desk/cache/earnings/AAA.json");
    const stale = JSON.parse(readFileSync(file, "utf8"));
    stale.fetchedAt = "2026-08-01T15:00:00.000Z";
    writeFileSync(file, JSON.stringify(stale));
    const calendar = await call(client, "option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" });
    expect(calendar.earningsBeforeExpiry[0]).toEqual({ ...confirmed, providerUnavailable: "MarketData.app error: synthetic earnings outage" });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("confirmation input refuses impossible dates and unsafe source links without saving", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-validation-"));
  const client = await connect(dir);
  try {
    for (const args of [{ reportDate: "2026-02-30" }, { sourceUrl: "http://issuer.example/results" }, { sourceUrl: "https://user:password@issuer.example/results" }]) {
      const r = await client.callTool({ name: "confirm_earnings", arguments: { ...confirmation, ...args } });
      expect(r.isError).toBe(true);
      expect(r.content).toEqual([{ type: "text", text: "reportDate" in args ? "Error: Report date must be a valid YYYY-MM-DD date." : "Error: Source must be an issuer or official filing HTTPS link without credentials." }]);
    }
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("release-day refresh follows the issuer date even when the provider date is eleven days away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-refresh-"));
  const client = await connect(dir, "release-day");
  try {
    await call(client, "earnings", { symbol: "AAA" });
    const file = join(dir, "desk/cache/earnings/AAA.json");
    const cache = JSON.parse(readFileSync(file, "utf8"));
    cache.fetchedAt = "2026-10-08T14:40:00.000Z";
    writeFileSync(file, JSON.stringify(cache));
    await call(client, "confirm_earnings", confirmation);
    const refreshed = await call(client, "earnings", { symbol: "AAA" });
    expect(refreshed.upcoming[0]).toMatchObject({ reportDate: "2026-10-08", dateStatus: "confirmed" });
    expect(refreshed.upcoming.some((r: any) => r.reportDate === "2026-10-19")).toBe(false);
    const refreshedCache = JSON.parse(readFileSync(file, "utf8"));
    expect(refreshedCache.fetchedAt).toBe("2026-10-08T15:00:00.000Z");
    expect(refreshedCache.rows.find((r: any) => r.fiscal === "2026Q3")).toMatchObject({ reportDate: "2026-10-19", fetchedAt: "2026-10-08T15:00:00.000Z" });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("historical-only outage stays unknown with a warning in public option, calculator and income calendars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-historical-outage-"));
  let client = await connect(dir);
  try {
    await call(client, "earnings", { symbol: "AAA" });
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-24", reportTime: "after market close" });
    const file = join(dir, "desk/cache/earnings/AAA.json");
    const cache = JSON.parse(readFileSync(file, "utf8"));
    cache.rows = cache.rows.filter((r: { fiscal: string }) => r.fiscal === "2026Q2");
    cache.fetchedAt = "2026-08-01T15:00:00.000Z";
    writeFileSync(file, JSON.stringify(cache));
    await client.close(); client = await connect(dir, "outage");
    const e = await call(client, "earnings", { symbol: "AAA" });
    expect(e.upcoming).toEqual([]);
    expect(e.recent[0]).toMatchObject({ fiscal: "2026Q2", reportedEPS: 1.2, dateStatus: "confirmed", providerUnavailable: "MarketData.app error: synthetic earnings outage" });
    const expected = { spansEarnings: null, earningsBeforeExpiry: [], nextEarnings: null, earningsPendingResults: [], earningsUnavailable: "MarketData.app error: synthetic earnings outage" };
    const w = await call(client, "whats_new", { peek: true });
    expect(w.holdingEarningsNext10d).toEqual([]);
    expect(w.holdingEarningsUnavailable).toEqual([{ symbol: "AAA", weightPct: 15, error: "MarketData.app error: synthetic earnings outage" }]);
    expect((await call(client, "symbol", { symbol: "AAA", withOptions: true })).options).toMatchObject(expected);
    expect(e.providerUnavailable).toBe("MarketData.app error: synthetic earnings outage");
    expect(await call(client, "option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" })).toMatchObject(expected);
    expect(await call(client, "options_calc", { symbol: "AAA", strategy: "call_debit_spread", expiration: "2026-10-16", strike: 100, secondStrike: 110 })).toMatchObject(expected);
    const income = await call(client, "option_chain", { symbols: ["AAA"], income: "short_put", expiryFrom: "2026-10-15", expiryTo: "2026-10-30", fetch: true });
    expect(income.rows[0].contracts).toHaveLength(3);
    for (const contract of income.rows[0].contracts) expect(contract).toMatchObject(expected);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public earnings retains store warnings when the healthy provider calendar is empty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-empty-earnings-warning-"));
  const client = await connect(dir, "empty-earnings");
  try {
    mkdirSync(join(dir, "desk/earnings-confirmations"), { recursive: true });
    writeFileSync(join(dir, "desk/earnings-confirmations/AAA-2026Q3.json"), "{");
    const e = await call(client, "earnings", { symbol: "AAA" });
    expect(e.upcoming).toEqual([]);
    expect(e.recent).toEqual([]);
    expect(e.confirmationStoreWarnings).toEqual(["Ignored invalid or unreadable earnings confirmation AAA-2026Q3.json; issuer date not applied."]);
    expect(e.unavailable).toBeUndefined();
    expect(e.providerUnavailable).toBeUndefined();
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public earnings requires an exact confirmation symbol, including hyphens and dots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-identity-"));
  const client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, symbol: "AAA-B" });
    await call(client, "confirm_earnings", { ...confirmation, symbol: "AAAxB" });
    for (const symbol of ["AAA", "AAA.B"]) {
      const e = await call(client, "earnings", { symbol });
      expect(e.upcoming[0]).toMatchObject({ fiscal: "2026Q3", reportDate: "2026-10-19", reportTime: "during market hours", dateStatus: "estimated", dateSource: "provider_projection" });
      expect(e.upcoming[0].dateConfirmation).toBeUndefined();
    }
    expect((await call(client, "earnings", { symbol: "AAA-B" })).upcoming[0]).toMatchObject({ reportDate: "2026-10-08", dateStatus: "confirmed", dateSource: "issuer" });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, raw] of [
  ["missing fields", '{"fiscal":"2026Q3"}'],
  ["invalid JSON", "{"],
  ["wrong symbol", JSON.stringify({ ...confirmation, symbol: "AAA-B", recordedAt: "2026-10-01T15:00:00.000Z" })],
  ["wrong fiscal", JSON.stringify({ ...confirmation, fiscal: "2026Q2", recordedAt: "2026-10-01T15:00:00.000Z" })],
  ["impossible date", JSON.stringify({ ...confirmation, reportDate: "2026-02-30", recordedAt: "2026-10-01T15:00:00.000Z" })],
  ["missing timing", JSON.stringify({ ...confirmation, reportTime: "during market hours", recordedAt: "2026-10-01T15:00:00.000Z" })],
  ["unsafe source", JSON.stringify({ ...confirmation, sourceUrl: "http://issuer.example/results", recordedAt: "2026-10-01T15:00:00.000Z" })],
  ["invalid recording time", JSON.stringify({ ...confirmation, recordedAt: "yesterday" })],
] as const) test(`public earnings isolates a confirmation with ${label} and keeps healthy evidence`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-invalid-"));
  const client = await connect(dir);
  try {
    await call(client, "confirm_earnings", { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-24", reportTime: "after market close" });
    writeFileSync(join(dir, "desk/earnings-confirmations/AAA-2026Q3.json"), raw);
    const warning = ["Ignored invalid or unreadable earnings confirmation AAA-2026Q3.json; issuer date not applied."];
    const e = await call(client, "earnings", { symbol: "AAA", refresh: true });
    expect(e.upcoming[0]).toMatchObject({ reportDate: "2026-10-19", dateStatus: "estimated", dateSource: "provider_projection", confirmationStoreWarnings: warning });
    expect(e.upcoming[0].dateConfirmation).toBeUndefined();
    expect(e.recent[0]).toMatchObject({ fiscal: "2026Q2", reportedEPS: 1.2, dateStatus: "confirmed", dateSource: "issuer", confirmationStoreWarnings: warning });
    expect(await call(client, "option_chain", { symbol: "AAA", side: "call", expiration: "2026-10-16" })).toMatchObject({ spansEarnings: false, confirmationStoreWarnings: warning });
    expect(readFileSync(join(dir, "desk/earnings-confirmations/AAA-2026Q3.json"), "utf8")).toBe(raw);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("fresh job prepare, public confirmation write, publish and public parent read preserve the shared store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-confirm-job-")), parent = join(dir, "desk"), draft = join(dir, "draft");
  mkdirSync(parent);
  writeFileSync(join(parent, "desk.config.json"), JSON.stringify({ benchmark: "SPY", marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
  expect(existsSync(join(parent, "earnings-confirmations"))).toBe(false);
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: parent, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "41" };
  const operation = (args: string[]) => {
    const p = Bun.spawnSync(["bun", "ops/job-run.ts", ...args], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, ...env } });
    expect(p.stderr.toString()).toBe(""); expect(p.exitCode).toBe(0);
  };
  let client: Client | undefined;
  try {
    operation(["prepare", draft]);
    client = await connect(dir, "normal", draft);
    await call(client, "confirm_earnings", confirmation);
    expect(realpathSync(join(draft, "earnings-confirmations"))).toBe(join(parent, "earnings-confirmations"));
    await client.close(); client = undefined;
    operation(["publish", draft, parent]);
    expect(existsSync(draft)).toBe(false);
    client = await connect(dir);
    expect((await call(client, "earnings", { symbol: "AAA" })).upcoming[0]).toMatchObject({ fiscal: "2026Q3", reportDate: "2026-10-08", dateStatus: "confirmed", dateSource: "issuer", providerDate: { reportDate: "2026-10-19", reportTime: "during market hours", dateStatus: "estimated" } });
  } finally { await client?.close(); rmSync(dir, { recursive: true, force: true }); }
});

const resultConfirmation = { ...confirmation, fiscal: "2026Q2", reportDate: "2026-09-24", reportTime: "after market close" };
const consensus = { consensusSource: "MarketBeat", consensusUrl: "https://consensus.example/AAA/earnings" };

for (const [label, figures, comparedOn, outcome] of [
  ["adjusted beat despite a reported loss", { reportedEPS: -0.11, adjustedEPS: 0.06, consensusEPS: -0.01 }, "adjusted", "beat"],
  ["reported fallback miss", { reportedEPS: -0.1, consensusEPS: -0.05 }, "reported", "miss"],
  ["adjusted zero is present", { reportedEPS: -0.1, adjustedEPS: 0, consensusEPS: 0.01 }, "adjusted", "miss"],
  ["difference under half a cent", { reportedEPS: 0.1049, consensusEPS: 0.1 }, "reported", "in line"],
  ["negative difference under half a cent", { reportedEPS: 0.0951, consensusEPS: 0.1 }, "reported", "in line"],
  ["exact positive half cent", { reportedEPS: 0.105, consensusEPS: 0.1 }, "reported", "beat"],
  ["exact negative half cent", { reportedEPS: 0.095, consensusEPS: 0.1 }, "reported", "miss"],
] as const) test(`recorded issuer result survives restart and gives ${label} without changing provider figures`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-issuer-result-"));
  let client = await connect(dir);
  try {
    const before = (await call(client, "earnings", { symbol: "AAA" })).recent[0];
    await call(client, "confirm_earnings", { ...resultConfirmation, ...figures, ...consensus });
    const stored = JSON.parse(readFileSync(join(dir, "desk/earnings-confirmations/AAA-2026Q2.json"), "utf8"));
    expect(stored).toEqual({ ...resultConfirmation, ...figures, ...consensus, epsCurrency: "USD", recordedAt: "2026-10-01T15:00:00.000Z" });
    await client.close(); client = await connect(dir);
    const row = (await call(client, "earnings", { symbol: "AAA" })).recent[0];
    expect(row.issuerResult).toEqual({ ...figures, ...consensus, currency: "USD", comparedOn, outcome,
      sourceUrl: resultConfirmation.sourceUrl, recordedAt: "2026-10-01T15:00:00.000Z" });
    for (const field of ["reportedEPS", "estimatedEPS", "surpriseEPS", "surprisePct", "surpriseVerified", "surpriseBasis", "epsBasis", "epsAccountingBasis", "epsSource", "epsSourceUrl", "currency", "updated", "fetchedAt"]) expect(row[field]).toEqual(before[field]);
    expect(row.surpriseWarning).toBe("Use issuerResult for the beat or miss; the data provider's figure is not the company's.");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("issuer-only result has no outcome without consensus and replacement removes previous figures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-issuer-no-consensus-"));
  const client = await connect(dir);
  try {
    const input = { ...resultConfirmation, fiscal: "2025Q4", reportedEPS: 0.2, adjustedEPS: 0.3, epsCurrency: "EUR" };
    await call(client, "confirm_earnings", input);
    const row = (await call(client, "earnings", { symbol: "AAA" })).recent.find((r: { fiscal: string }) => r.fiscal === input.fiscal);
    expect(row.issuerResult).toEqual({ reportedEPS: 0.2, adjustedEPS: 0.3, currency: "EUR", comparedOn: "adjusted", sourceUrl: input.sourceUrl, recordedAt: "2026-10-01T15:00:00.000Z" });
    expect(row.reportedEPS).toBeUndefined();
    expect(row.surpriseWarning).toBeUndefined();
    await call(client, "confirm_earnings", { ...resultConfirmation, ...consensus, reportedEPS: -0.1, adjustedEPS: 0.1, consensusEPS: 0 });
    await call(client, "confirm_earnings", { ...resultConfirmation, reportedEPS: -0.2 });
    expect((await call(client, "earnings", { symbol: "AAA" })).recent.find((r: { fiscal: string }) => r.fiscal === resultConfirmation.fiscal).issuerResult).toEqual({ reportedEPS: -0.2, currency: "USD", comparedOn: "reported", sourceUrl: resultConfirmation.sourceUrl, recordedAt: "2026-10-01T15:00:00.000Z" });
    await call(client, "confirm_earnings", resultConfirmation);
    const replaced = (await call(client, "earnings", { symbol: "AAA" })).recent.find((r: { fiscal: string }) => r.fiscal === resultConfirmation.fiscal);
    expect(replaced.issuerResult).toBeUndefined();
    expect(replaced.surpriseWarning).toContain("Read the company's release and record its figures");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("result validation refuses unsupported evidence without replacing a healthy confirmation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-issuer-result-validation-"));
  const client = await connect(dir);
  try {
    await call(client, "confirm_earnings", resultConfirmation);
    const file = join(dir, "desk/earnings-confirmations/AAA-2026Q2.json"), original = readFileSync(file, "utf8");
    for (const fields of [
      { reportedEPS: 1, consensusEPS: 1, consensusUrl: consensus.consensusUrl },
      { reportedEPS: 1, consensusEPS: 1, consensusSource: consensus.consensusSource },
      { reportedEPS: 1, consensusEPS: 1, ...consensus, consensusSource: " " },
      { reportedEPS: 1, consensusEPS: 1, ...consensus, consensusUrl: "http://consensus.example/earnings" },
      { reportedEPS: 1, consensusEPS: 1, ...consensus, consensusUrl: "https://user:password@consensus.example/earnings" },
      { reportedEPS: 1, reportDate: "2026-10-02" },
      ...[{ adjustedEPS: 1 }, { epsCurrency: "USD" }, { consensusEPS: 1 }, consensus].map(fields => ({ ...fields })),
    ]) {
      const result = await client.callTool({ name: "confirm_earnings", arguments: { ...resultConfirmation, ...fields } });
      expect(result.isError, JSON.stringify(fields)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(original);
    }
    // Today's New York date is eligible, including zero earnings and zero consensus.
    await call(client, "confirm_earnings", { ...resultConfirmation, reportDate: "2026-10-01", reportedEPS: 0, consensusEPS: 0, ...consensus });
    expect((await call(client, "earnings", { symbol: "AAA" })).recent.find((r: any) => r.fiscal === resultConfirmation.fiscal && r.dateSource === "issuer").issuerResult.outcome).toBe("in line");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("result dates use New York rather than the UTC date around midnight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-issuer-new-york-date-"));
  const client = await connect(dir, "ny-midnight");
  try {
    const result = await client.callTool({ name: "confirm_earnings", arguments: { ...resultConfirmation, reportDate: "2026-10-02", reportedEPS: 1 } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Error: Result fields require a report date of today or earlier in New York." }]);
    expect(existsSync(join(dir, "desk/earnings-confirmations/AAA-2026Q2.json"))).toBe(false);
    await call(client, "confirm_earnings", { ...resultConfirmation, reportDate: "2026-10-01", reportedEPS: 1 });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLadder } from "../src/ladder";
import { resultsDefaults, resultsPrepArgs, runResultsPrep, readResultsState, selectBackfill, fillResultsBriefs, type ResultsCandidate } from "../src/results-prep";
import type { LiveSnapshot } from "../src/data/ibkr";
import type { Note, Idea } from "../src/store";

const date = "2031-04-12", lead = { host: "test-host", engine: "claude" as const, id: "11111111-1111-4111-8111-111111111111" };
const candidate = (symbol: string, holdingWeight: number, mode: "backfill" | undefined = "backfill"): ResultsCandidate => ({ symbol, holdingWeight, company: `Synthetic ${symbol}`, date, timing: "not applicable", dateSource: "standing check", mode, stepSize: 0, steps: [] });
const snapshot: LiveSnapshot = { account: "SYNTHETIC", fetchedAt: `${date}T09:00:00Z`, accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 5000, fx: {}, fills: [], positions: ["SYNTA", "SYNTB", "SYNTC", "SYNTD"].map((symbol, i) => ({ symbol, secType: "STK", currency: "USD", quantity: 10, marketPrice: 50, marketValue: 100 * (4 - i), avgCost: 40, unrealizedPnl: 100 })) };
const note = (symbol: string, file = `${symbol}-check.md`): Note => ({ file, title: "Synthetic evidence", body: "Synthetic only.", source: "background", symbols: [symbol], sources: [], createdAt: `${date}T10:00:00Z`, ladderView: { symbol, expectedReturnPct: 8, horizon: "2032-04-12", evidenceDate: date, lossAtExitPct: 12 } });
const review = (symbol: string): Note => ({ ...note(symbol, `${symbol}-review.md`), ladderView: undefined, createdAt: `${date}T12:00:00Z` });
const idea = (symbol: string, verdict: "agree" | "disagree"): Idea => ({ symbol, id: symbol, action: "buy", thesis: "Synthetic only.", source: "background", direction: "long", horizonDays: 365, createdAt: `${date}T11:00:00Z`, check: `${symbol}-check.md`, review: `${symbol}-review.md`, verdict });

test("backfill selects largest actual holdings lacking current checked or disagreeing views, independently of results due", () => {
  const notes = [note("SYNTA"), review("SYNTA"), note("SYNTB"), review("SYNTB"), note("SYNTC")];
  const ladder = buildLadder({ snapshot, today: "2031-04-20", steps: [], notes, ideas: [idea("SYNTA", "agree"), idea("SYNTB", "disagree")], results: { SYNTA: [{ fiscal: "2031Q1", reportDate: "2031-04-15", dateSource: "issuer" }] } });
  const candidates = [candidate("SYNTA", 4), candidate("SYNTB", 3), candidate("SYNTC", 2), candidate("SYNTD", 1), candidate("SYNTE", 10)];
  const result = selectBackfill(candidates, ladder, 2);
  expect(result.selected.map(c => c.symbol)).toEqual(["SYNTA", "SYNTC"]);
  expect(result.skipped.map(c => c.symbol)).toEqual(["SYNTD"]);
});

test("backfill checks a hurdle without a current view first, ahead of larger holdings", () => {
  const ladder = buildLadder({ snapshot, today: "2031-04-20", steps: [], notes: [], ideas: [], hurdleSymbol: "SYNTD" });
  const result = selectBackfill([candidate("SYNTA", 4), candidate("SYNTB", 3), candidate("SYNTD", 1)], ladder, 2);
  expect(result.selected.map(c => c.symbol)).toEqual(["SYNTD", "SYNTA"]);
  expect(result.skipped.map(c => c.symbol)).toEqual(["SYNTB"]);
});

test("backfill args validate n and effort while leaving ordinary results mode unchanged", () => {
  expect(resultsPrepArgs([])).toEqual({ dryRun: false, backfill: undefined, writerEffort: undefined });
  expect(resultsPrepArgs(["--backfill", "3", "--writer-effort", "xhigh", "--dry-run"])).toEqual({ dryRun: true, backfill: 3, writerEffort: "xhigh" });
  for (const args of [["--backfill", "0"], ["--backfill", "101"], ["--backfill", "1.5"], ["--writer-effort", "high"], ["--backfill", "2", "--writer-effort", "unknown"]]) expect(() => resultsPrepArgs(args)).toThrow("Usage");
});

test("backfill pairs have their own durable daily cap, separate from results, and dry-run never starts or writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ladder-backfill-state-")), stateRoot = join(root, "pairs");
  const templates = { writer: "{{context}} {{writer}} {{reviewer}}", reviewer: "{{context}} {{writer}} {{reviewer}}" };
  let starts = 0;
  const client = { async start(input: any) { starts++; return { host: "test-host", engine: input.engine, id: `${String(starts).padStart(8, "0")}-2222-4222-8222-222222222222` }; }, async send() {} };
  const config = { ...structuredClone(resultsDefaults), lead, cap: 1 };
  try {
    const input = { root: stateRoot, config, templates, client, candidates: [candidate("SYNTA", 4)] };
    const preview = await runResultsPrep({ ...input, dryRun: true });
    expect(preview.selected).toHaveLength(1); expect(preview.briefs[0]!.writer).toContain("Standing check: no results need be due");
    expect(starts).toBe(0); expect(existsSync(stateRoot)).toBe(false);
    await runResultsPrep(input); await runResultsPrep(input);
    expect(starts).toBe(1); expect(Object.keys(readResultsState(stateRoot).pairs)).toEqual([`backfill:SYNTA:${date}`]);
    const capped = await runResultsPrep({ ...input, candidates: [candidate("SYNTB", 8)], dryRun: true });
    expect(capped.selected).toHaveLength(0); expect(capped.skipped).toHaveLength(1); expect(starts).toBe(1);
    await runResultsPrep({ ...input, candidates: [{ ...candidate("SYNTC", 2), mode: undefined, dateSource: "issuer" }] });
    expect(starts).toBe(2);
    expect(Object.keys(readResultsState(stateRoot).pairs)).toEqual([`backfill:SYNTA:${date}`, `SYNTC:${date}`]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI backfill dry-run uses isolated saved data only, honors n and writer effort, and persists no state", async () => {
  const root = mkdtempSync(join(tmpdir(), "ladder-backfill-cli-"));
  try {
    for (const dir of ["results-prep", "account-readings", "book", "notes"]) mkdirSync(join(root, dir), { mode: 0o700 });
    // The lead now lives in desk.config.json; a dry run needs none.
    writeFileSync(join(root, "results-prep/config.json"), JSON.stringify({}), { mode: 0o600 });
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ ibkr: { account: "SYNTHETIC" } }));
    const fetchedAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(root, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({ ...snapshot, fetchedAt }));
    const script = `globalThis.fetch=async()=>{throw Error('Network forbidden')}; Bun.spawn=()=>{throw Error('External process forbidden')}; const {resultsPrepMain}=await import('./scripts/results-prep'); process.exitCode=await resultsPrepMain(['--backfill','2','--writer-effort','xhigh','--dry-run']);`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root, OML_DIR: join(root, "legacy"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.mode).toBe("backfill"); expect(result.selected.map((c: ResultsCandidate) => c.symbol)).toEqual(["SYNTA", "SYNTB"]);
    expect(result.skippedOverCap).toEqual(["SYNTC", "SYNTD"]);
    expect(result.briefs[0].writer).toContain("Standing check");
    expect(existsSync(join(root, "results-prep/state.json"))).toBe(false);
    expect(existsSync(join(root, "results-prep/run.lock"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("both job variants require sound ladder evidence and render without unresolved fields", () => {
  const [writer, reviewer] = ["check", "review"].map(name => readFileSync(join(import.meta.dir, `../jobs/results-${name}.md`), "utf8"));
  for (const template of [writer!, reviewer!])
    for (const field of ["ladderView", "returnParts", "expectedReturnPct", "lossKind", "lossPrice", "0.5 percentage points"])
      expect(template).toContain(field);
  const filled = fillResultsBriefs({ writer: writer!, reviewer: reviewer! }, candidate("SYNTA", 4), { ...resultsDefaults, lead }, join(tmpdir(), "results-prep"));
  expect(filled.writer).not.toContain("{{"); expect(filled.reviewer).not.toContain("{{");
});

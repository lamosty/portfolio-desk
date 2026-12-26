import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIQUIDITY_STUDY_FILE, UNTESTED_LABEL, liquidityLine, liquidityStudyLabel, netLiquidityView, repoReserveGaps, type LiquidityLineInputs } from "../src/calc/liquidity";
import { readLiquidityStudyLabel } from "../src/tools/market";

// Invented values in an invented year.
const asOf = "2030-03-14";
const lags = { netLiquidity: 10, reserves: 10, repoGap: 5, swapLines: 10 };
const inputs: LiquidityLineInputs = {
  balanceSheet: [{ date: "2030-02-13", value: 7_000_000 }, { date: "2030-03-06", value: 6_900_000 }, { date: "2030-03-13", value: 6_850_000 }],
  treasuryAccount: [{ date: "2030-02-13", value: 800_000 }, { date: "2030-03-06", value: 800_000 }, { date: "2030-03-13", value: 820_000 }],
  reverseRepo: [{ date: "2030-02-13", value: 100 }, { date: "2030-03-06", value: 100 }, { date: "2030-03-13", value: 110 }],
  reserves: [{ date: "2030-03-13", value: 2_994_000 }],
  sofr: [{ date: "2030-03-12", value: 4.1 }, { date: "2030-03-13", value: 4.22 }],
  iorb: [{ date: "2030-03-12", value: 4.15 }, { date: "2030-03-13", value: 4.15 }, { date: "2030-03-16", value: 4.15 }],
  swapLines: [{ date: "2030-03-13", value: 121 }],
};

test("net liquidity keeps the macro tool's shape: billions with whole-billion changes", () => {
  expect(netLiquidityView(inputs)).toEqual({ date: "2030-03-13", billionsUsd: 5920, chg1w: -80, chg4w: -180, chg13w: undefined });
  expect(repoReserveGaps(inputs.sofr, inputs.iorb)).toEqual([{ date: "2030-03-12", bp: -5 }, { date: "2030-03-13", bp: 7 }]);
});

test("the line with every part carries each part's own date and the label last", () => {
  const l = liquidityLine(inputs, asOf, lags, UNTESTED_LABEL);
  expect(l.text).toBe("Liquidity: net liquidity $5,920 billion on Mar 13, down $80 billion in a week, $20 billion of it the Treasury building up its cash, "
    + "and down $180 billion in four weeks, $20 billion of it the Treasury building up its cash; "
    + "bank reserves $2.99 trillion (Mar 13); repo rate 7 basis points above the reserve rate (Mar 13); swap lines $0.1 billion (Mar 13). Untested: no study yet.");
  expect(l.netLiquidity).toMatchObject({ chg1w: -80, chg4w: -180, treasuryCashChg1w: -20, treasuryCashChg4w: -20 });
  expect(l.repoGap).toEqual({ date: "2030-03-13", basisPoints: 7, sofrPct: 4.22, iorbPct: 4.15 });
  expect(l.label).toBe(UNTESTED_LABEL);
});

test("a week where most of the rise is the Treasury spending down its cash says so, with the reversal once", () => {
  const l = liquidityLine({ ...inputs,
    balanceSheet: [{ date: "2030-02-13", value: 7_000_000 }, { date: "2030-03-06", value: 7_000_000 }, { date: "2030-03-13", value: 7_006_000 }],
    treasuryAccount: [{ date: "2030-02-13", value: 850_000 }, { date: "2030-03-06", value: 900_000 }, { date: "2030-03-13", value: 805_000 }],
    reverseRepo: [{ date: "2030-02-13", value: 100 }, { date: "2030-03-06", value: 100 }, { date: "2030-03-13", value: 100 }] }, asOf, lags, UNTESTED_LABEL);
  expect(l.netLiquidity).toMatchObject({ billionsUsd: 6101, chg1w: 101, chg4w: 51, treasuryCashChg1w: 95, treasuryCashChg4w: 45 });
  expect(l.text).toContain("net liquidity $6,101 billion on Mar 13, up $101 billion in a week, $95 billion of it the Treasury spending down its cash, "
    + "which reverses when tax receipts refill it, and up $51 billion in four weeks, $45 billion of it the Treasury spending down its cash; bank reserves");
});

test("a part without current data says so in place and the rest stay", () => {
  const l = liquidityLine({ ...inputs, reserves: [{ date: "2030-02-20", value: 3_100_000 }], swapLines: [] }, asOf, lags, "No tested edge: sample label.");
  expect(l.reserves).toEqual({ unavailable: "no current data", latestDate: "2030-02-20" });
  expect(l.swapLines).toEqual({ unavailable: "no data" });
  expect(l.text).toContain("bank reserves: no current data (latest reading Feb 20)");
  expect(l.text).toContain("swap lines: no data. No tested edge: sample label.");
  expect(l.text).toContain("net liquidity $5,920 billion on Mar 13");
});

test("the label comes from the study file when there is a good one, and is untested otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-liquidity-line-"));
  try {
    expect(readLiquidityStudyLabel(dir)).toBe(UNTESTED_LABEL);
    writeFileSync(join(dir, LIQUIDITY_STUDY_FILE), "{ not json");
    expect(readLiquidityStudyLabel(dir)).toBe(UNTESTED_LABEL);
    writeFileSync(join(dir, LIQUIDITY_STUDY_FILE), JSON.stringify({ version: 1, label: "No tested edge: invented sample sentence." }));
    chmodSync(join(dir, LIQUIDITY_STUDY_FILE), 0o600);
    expect(readLiquidityStudyLabel(dir)).toBe("No tested edge: invented sample sentence.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(liquidityStudyLabel({ version: 2, label: "x" })).toBe(UNTESTED_LABEL);
  expect(liquidityStudyLabel({ version: 1, label: "x".repeat(601) })).toBe(UNTESTED_LABEL);
});

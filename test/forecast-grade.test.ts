import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  brier, forecasterOf, fridays, grade, parseForecastBlock, parseLedger, parseMarks, parseQuestions, resolveQuestion, resolveRule,
  summaryLine, weeksText, detailText, type Question, type Rule,
} from "../src/calc/forecast-grade";
import { gradeFolder, type Readers } from "../scripts/forecast-grade";
import { deskHistoryBars } from "../src/data/bars";

type DataRule = Exclude<Rule, { kind: "manual" }>;
const obs = (...rows: [string, number][]) => ({ obs: rows.map(([date, value]) => ({ date, value })) });
const anyRule = (extra: Partial<DataRule> = {}): DataRule =>
  ({ kind: "any", source: "close", symbol: "FICX", field: "close", op: "<", value: 100, from: "2026-12-14", to: "2026-12-19", settleDays: 5, gapDays: 4, ...extra } as DataRule);
const block = (o: object) => "Some words.\n\n```json\n" + JSON.stringify(o) + "\n```\n";

describe("forecaster files", () => {
  test("brief.md is no forecaster, desk-answer.md is the lead, other names stand for themselves", () => {
    expect(forecasterOf("brief.md")).toBeNull();
    expect(forecasterOf("desk-answer.md")).toBe("lead");
    expect(forecasterOf("neon.md")).toBe("neon");
    expect(forecasterOf("questions.json")).toBeNull();
  });

  test("the first block whose keys look like question ids wins; others are passed over", () => {
    const text = "```json\n{\"symbol\": \"FICX\"}\n```\n" + block({ Q1: 40, Q2: 45 }) + block({ Q1: 99 });
    expect(parseForecastBlock(text)!.odds).toEqual({ Q1: 40, Q2: 45 });
  });

  test("a file without a block gives null; odds out of range or not numbers are skipped with a warning", () => {
    expect(parseForecastBlock("no block here")).toBeNull();
    const r = parseForecastBlock(block({ Q1: 101, Q2: "40", Q3: -1, Q4: 0, Q5: 100 }))!;
    expect(r.odds).toEqual({ Q4: 0, Q5: 100 });
    expect(r.warnings).toHaveLength(3);
  });
});

describe("questions and marks", () => {
  test("a bad kind, op, date or source is an error naming the run and question; good ones still parse", () => {
    const { questions, errors } = parseQuestions("2026-12-12-topic", JSON.stringify({ questions: [
      { id: "Q1", topic: "stocks", rule: { kind: "sometimes" } },
      { id: "Q2", rule: { kind: "on", source: "close", symbol: "FICX", op: "=", value: 1, date: "2027-01-15" } },
      { id: "Q3", rule: { kind: "on", source: "close", symbol: "FICX", op: ">", value: 1, date: "2027-02-30" } },
      { id: "Q4", rule: { kind: "on", source: "yahoo", symbol: "FICX", op: ">", value: 1, date: "2027-01-15" } },
      { id: "Q5", topic: "fed", resolves: "2027-01-08", rule: { kind: "manual" } },
    ] }));
    expect(errors).toEqual([
      "2026-12-12-topic Q1: bad kind \"sometimes\"", "2026-12-12-topic Q2: bad op \"=\"",
      "2026-12-12-topic Q3: bad date \"2027-02-30\"", "2026-12-12-topic Q4: bad source \"yahoo\"",
    ]);
    expect(questions).toEqual([{ run: "2026-12-12-topic", id: "Q5", topic: "fed", resolves: "2027-01-08", rule: { kind: "manual" } }]);
  });

  test("marks take a plain outcome or an outcome with a date", () => {
    const { marks, warnings } = parseMarks("r", JSON.stringify({ Q5: "No", Q6: { outcome: "yes", on: "2027-03-01" }, Q7: "maybe" }));
    expect(marks).toEqual({ Q5: { outcome: "no" }, Q6: { outcome: "yes", on: "2027-03-01" } });
    expect(warnings).toHaveLength(1);
  });
});

describe("resolving rules", () => {
  test("any: an early yes on the first observation that meets it", () => {
    const r = resolveRule(anyRule(), obs(["2026-12-14", 101], ["2026-12-15", 99], ["2026-12-16", 98]), "2026-12-16");
    expect(r).toEqual({ state: "resolved", outcome: "yes", date: "2026-12-15", early: true });
  });

  test("any: still open before to, no once an observation on or after to arrives", () => {
    const rule = anyRule({ to: "2026-12-18" } as Partial<DataRule>);
    expect(resolveRule(rule, obs(["2026-12-14", 101], ["2026-12-17", 102]), "2026-12-17").state).toBe("open");
    expect(resolveRule(rule, obs(["2026-12-14", 101], ["2026-12-18", 102]), "2026-12-18")).toEqual({ state: "resolved", outcome: "no", date: "2026-12-18" });
  });

  test("any with a Saturday to: no only after the settle days, from a Friday observation", () => {
    const data = obs(["2026-12-14", 101], ["2026-12-18", 102]); // to is Sat Dec 19
    expect(resolveRule(anyRule(), data, "2026-12-24").state).toBe("open");
    expect(resolveRule(anyRule(), data, "2026-12-25")).toEqual({ state: "resolved", outcome: "no", date: "2026-12-19" });
    // newest observation more than gapDays (default 4) before to: needs a mark instead of a no
    const r = resolveRule(anyRule(), obs(["2026-12-10", 101]), "2026-12-25");
    expect(r.state === "open" && r.needsMark).toBe(true);
    // stale daily data five days short of to could hide a crossing; a weekly series allows 7 by its rule
    const stale = obs(["2026-12-14", 101]);
    const r5 = resolveRule(anyRule(), stale, "2026-12-25");
    expect(r5.state === "open" && r5.needsMark).toBe(true);
    expect(resolveRule(anyRule({ gapDays: 7 }), stale, "2026-12-25")).toEqual({ state: "resolved", outcome: "no", date: "2026-12-19" });
  });

  test("on: yes, no, open before the date, and a missing exact-date observation needs a mark after settling", () => {
    const rule = { kind: "on", source: "close", symbol: "FICY", field: "close", op: ">", value: 110, date: "2027-01-15", settleDays: 5 } as DataRule;
    expect(resolveRule(rule, obs(["2027-01-15", 111]), "2027-01-15")).toEqual({ state: "resolved", outcome: "yes", date: "2027-01-15" });
    expect(resolveRule(rule, obs(["2027-01-15", 110]), "2027-01-16")).toMatchObject({ state: "resolved", outcome: "no" });
    expect(resolveRule(rule, obs(["2027-01-14", 120]), "2027-01-14")).toMatchObject({ state: "open" });
    expect(resolveRule(rule, obs(["2027-01-14", 120]), "2027-01-20")).toEqual({ state: "open", reason: "waiting for the 2027-01-15 observation" });
    expect(resolveRule(rule, obs(["2027-01-14", 120], ["2027-01-19", 120]), "2027-01-21"))
      .toEqual({ state: "open", reason: "needs a mark: no observation on 2027-01-15", needsMark: true });
  });

  test("compare: the value on date against the value on than", () => {
    const rule = { kind: "compare", source: "fred", series: "FICZ", op: ">", date: "2027-01-15", than: "2026-12-11", settleDays: 5 } as DataRule;
    expect(resolveRule(rule, obs(["2026-12-11", 50], ["2027-01-15", 51]), "2027-01-15")).toEqual({ state: "resolved", outcome: "yes", date: "2027-01-15" });
    expect(resolveRule(rule, obs(["2026-12-11", 50], ["2027-01-15", 49]), "2027-01-15")).toMatchObject({ outcome: "no" });
    expect(resolveRule(rule, obs(["2026-12-11", 50]), "2027-01-10")).toMatchObject({ state: "open" });
    expect(resolveRule(rule, obs(["2027-01-15", 49]), "2027-01-15")).toMatchObject({ state: "open", reason: "needs a mark: no observation on 2026-12-11" });
  });

  test("observations after today are ignored, and a failed read leaves the question open with its reason", () => {
    expect(resolveRule(anyRule(), obs(["2026-12-15", 90]), "2026-12-14").state).toBe("open");
    expect(resolveRule(anyRule(), { error: "FRED HTTP 500" }, "2026-12-30")).toEqual({ state: "open", reason: "FRED HTTP 500" });
  });

  test("a mark wins over data, keeps the data's view, and dates itself from on, the rule, or the run", () => {
    const q: Question = { run: "r", id: "Q1", topic: "stocks", rule: anyRule() };
    const r = resolveQuestion(q, { outcome: "no" }, obs(["2026-12-15", 90]), "2026-12-16", "2026-12-12");
    expect(r).toMatchObject({ state: "resolved", outcome: "no", by: "mark", date: "2026-12-19", data: { outcome: "yes" } });
    const manual: Question = { run: "r", id: "Q6", topic: "economy", rule: { kind: "manual" } };
    expect(resolveQuestion(manual, { outcome: "yes" }, undefined, "2027-03-05", "2026-12-12")).toMatchObject({ date: "2026-12-12" });
    expect(resolveQuestion(manual, { outcome: "yes", on: "2027-03-01" }, undefined, "2027-03-05", "2026-12-12")).toMatchObject({ date: "2027-03-01" });
  });

  test("a window that has not started says when it starts, not that no data was read", () => {
    const q: Question = { run: "r", id: "Q1", topic: "stocks", rule: anyRule() };
    expect(resolveQuestion(q, undefined, undefined, "2026-12-12")).toMatchObject({ state: "open", reason: "starts 2026-12-14" });
    expect(resolveQuestion(q, undefined, undefined, "2026-12-15")).toMatchObject({ state: "open", reason: "no data read" });
  });
});

describe("ledger", () => {
  const table = [
    "Some heading", "",
    "| Prediction | Written | Odds | Resolves | Checked with | Outcome |",
    "|---|---|---|---|---|---|",
    "| FICX ends January above 100 | 2026-12-12 20:45 | 55% | 2027-01-29 | daily close | open |",
    "| see shadow/2026-12-12-topic/desk-answer.md | 2026-12-12 13:56 | see shadow/2026-12-12-topic/desk-answer.md | Dec 18 to Jan 31 | as in the brief | open |",
    "| FICY holds 50 into Friday | 2026-12-12 21:00 | 70 | 2026-12-18 | daily close | Yes |",
    "| FICZ split | 2026-12-12 21:05 | 30 | 2026-12-31 | filing | VOID |",
    "| FICX ends January above 99 | 2026-12-12 21:10 | 40 | 2026-12-01 | daily close | superseded 21:45 |",
    "", "after the table",
  ].join("\n");

  test("columns by name, % odds, pointer rows skipped, outcomes case-insensitive", () => {
    const { rows } = parseLedger(table);
    expect(rows.map(r => [r.row, r.odds, r.resolves, r.outcome])).toEqual([
      [1, 55, "2027-01-29", "open"], [3, 70, "2026-12-18", "yes"], [4, 30, "2026-12-31", "void"], [5, 40, "2026-12-01", "superseded"],
    ]);
  });

  test("an open row past due is to mark; void rows leave the count", () => {
    const g = grade({ today: "2027-02-01", runs: [], reads: new Map(), ledger: parseLedger(table).rows });
    expect(g.toMark).toEqual(["ledger row 1 (due Jan 29 2027)"]);
    expect(summaryLine(g)).toContain("lead's ledger 1 of 2 resolved, score 0.090");
  });
});

describe("scoring and text", () => {
  test("Brier arithmetic", () => {
    expect(brier(70, "yes")).toBeCloseTo(0.09, 10);
    expect(brier(70, "no")).toBeCloseTo(0.49, 10);
    expect(brier(50, "no")).toBeCloseTo(0.25, 10);
  });

  test("fridays from the first date through today", () => {
    expect(fridays("2026-12-12", "2027-01-01")).toEqual(["2026-12-18", "2026-12-25", "2027-01-01"]);
    expect(fridays("2026-12-18", "2026-12-18")).toEqual(["2026-12-18"]);
  });
});

describe("the script on a folder", () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "forecast-grade-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const run = join(root, "lead", "shadow", "2026-12-12-topic");
  mkdirSync(run, { recursive: true });
  mkdirSync(join(root, "market-history"), { recursive: true });
  const bar = (date: string, close: number) => ({ date, open: close, high: close + 1, low: close - 1, close, volume: 1000 });
  writeFileSync(join(root, "market-history", "ficx.json"), JSON.stringify({ series: { TRADES: [
    bar("2026-12-14", 101), bar("2026-12-15", 100.2), bar("2026-12-16", 103), bar("2026-12-17", 104), bar("2026-12-18", 105), bar("2026-12-21", 106),
  ] } }));
  writeFileSync(join(run, "brief.md"), "Answer with this block:\n\n" + block({ Q1: 0, Q2: 0, Q3: 0, Q4: 0, Q5: 0, Q6: 0 }));
  writeFileSync(join(run, "desk-answer.md"), block({ Q1: 70, Q2: 30, Q3: 60, Q4: 10, Q5: 40, Q6: 20 }));
  writeFileSync(join(run, "fable.md"), block({ Q1: 80, Q2: 20, Q3: 50, Q4: 5, Q5: 50, Q6: 30, Q9: 50 }));
  writeFileSync(join(run, "astra.md"), block({ Q1: 60, Q2: 150, Q3: 65 }));
  writeFileSync(join(run, "neon.md"), "I would rather not give numbers.");
  writeFileSync(join(run, "questions.json"), JSON.stringify({ questions: [
    { id: "Q1", topic: "stocks", rule: { kind: "any", source: "close", symbol: "FICX", op: "<", value: 100.5, from: "2026-12-14", to: "2027-01-15" } },
    { id: "Q2", topic: "stocks", rule: { kind: "on", source: "close", symbol: "FICX", op: ">", value: 110, date: "2026-12-21" } },
    { id: "Q3", topic: "stocks", rule: { kind: "compare", source: "fred", series: "FICZ", op: ">", date: "2026-12-17", than: "2026-12-11" } },
    { id: "Q4", topic: "bitcoin", rule: { kind: "any", source: "coinbase", product: "BTC-USD", field: "low", op: "<", value: 40000, from: "2026-12-12", to: "2027-01-15" } },
    { id: "Q5", topic: "fed", resolves: "2026-12-16", rule: { kind: "manual" } },
    { id: "Q6", topic: "economy", rule: { kind: "manual" } },
  ] }));
  writeFileSync(join(run, "marks.json"), JSON.stringify({ Q6: "void" }));
  writeFileSync(join(root, "lead", "predictions.md"), [
    "| Written | Prediction | Odds | Resolves | Checked with | Outcome |", "|---|---|---|---|---|---|",
    "| 2026-12-12 20:45 | FICX ends January above 100 | 55 | 2027-01-29 | daily close | open |",
    "| 2026-12-12 13:56 | see shadow/2026-12-12-topic/desk-answer.md | see shadow/2026-12-12-topic/desk-answer.md | Dec 18 to Jan 31 | as in the brief | open |",
    "| 2026-12-12 21:00 | FICY above 50 on Dec 22 | 80% | 2026-12-22 | daily close | yes |",
  ].join("\n"));

  const calls: string[] = [];
  const readers = (dir: string): Readers => ({
    close: (symbol) => { calls.push(`close ${symbol}`); return gradeFolderBars(dir, symbol); },
    fred: async (series, start) => { calls.push(`fred ${series} ${start}`); return [{ date: "2026-12-11", value: 50 }, { date: "2026-12-17", value: 52 }]; },
    coinbase: async (product) => { calls.push(`coinbase ${product}`); throw new Error("Public market-data HTTP 503"); },
  });

  test("one line: ranking best first, ledger, to mark, and each read once", async () => {
    const g = await gradeFolder(root, "2026-12-18", readers(root));
    expect(summaryLine(g)).toBe("Forecasts to Fri Dec 18 2026: shadow questions 2 of 5 resolved; best first lead 0.125 (2), "
      + "Astra 0.141 (2), Fable 0.145 (2), Neon no answers yet; lead's ledger 1 of 2 resolved, score 0.040; "
      + "to mark: 2026-12-12-topic Q5 (due Dec 16 2026); a 50% guess scores 0.250.");
    expect(calls.sort()).toEqual(["close FICX", "coinbase BTC-USD", "fred FICZ 2026-12-11"]);
  });

  test("--detail shows warnings, the failed read, the void and the pairs", async () => {
    const text = detailText(await gradeFolder(root, "2026-12-18", readers(root)));
    expect(text).toContain("2026-12-12-topic Q1 [stocks]: yes by data on 2026-12-15 (early yes)");
    expect(text).toContain("2026-12-12-topic Q2 [stocks]: open, due 2026-12-21");
    expect(text).toContain("2026-12-12-topic Q4 [bitcoin]: open, Coinbase read failed: Public market-data HTTP 503");
    expect(text).toContain("2026-12-12-topic Q6 [economy]: void by mark on 2026-12-12");
    expect(text).toContain("neon.md: no json block of question odds");
    expect(text).toContain("astra.md: Q2: odds 150 skipped");
    expect(text).toContain("Fable: Q9 not in questions.json, not graded");
    expect(text).toContain("lead 0.125 against Astra 0.141 on 2; lead closer on 1, Astra closer on 1, level on 0");
    expect(text).not.toContain("brief");
  });

  test("--weeks rebuilds each Friday from resolution dates", async () => {
    const g = await gradeFolder(root, "2026-12-25", readers(root));
    expect(weeksText(g).split("\n")).toEqual([
      "Fri Dec 18 2026: lead 0.125 (2), Astra 0.141 (2), Fable 0.145 (2), Neon none; ledger none",
      "Fri Dec 25 2026: Fable 0.110 (3), lead 0.113 (3), Astra 0.141 (2), Neon none; ledger 0.040 (1)",
    ]);
    const before = await gradeFolder(root, "2026-12-15", readers(root));
    expect(summaryLine(before)).toContain("shadow questions 1 of 5 resolved; best first Fable 0.040 (1), lead 0.090 (1), Astra 0.160 (1), Neon no answers yet;");
    expect(summaryLine(before)).toContain("to mark: none;");
  });
});

function gradeFolderBars(dir: string, symbol: string) { return deskHistoryBars(symbol, dir); }

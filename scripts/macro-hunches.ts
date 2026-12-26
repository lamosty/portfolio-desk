// Saves the macro read's dated hunches as a shadow run, so scripts/forecast-grade.ts grades them
// with Brier scores beside the lead's own forecasts, under their own forecaster name.
// Reads one JSON object on standard input:
//   {"slot": "close" | "data", "date": "YYYY-MM-DD", "note": "<the note's title>",
//    "hunches": [{"id": "Q1", "topic": "dollar", "question": "<plain words>", "odds": 55, "rule": {...}}],
//    "second": {"name": "macro-read-neon",
//               "hunches": [{"id": "Q4", ..., "odds": 40, "mainOdds": 55, "rule": {...}}]}}
// Each rule is one of docs/evaluation.md's "Forecast grades" rules; a manual rule also needs
// "resolves". "second" is optional: a second reader's own hunches, graded under its own name, with
// the main read's odds on them in "mainOdds", so both are scored on the same questions.
// The run folder is <dataDir>/lead/shadow/<date>-macro-<slot>/ and is never overwritten: a
// changed view is a new run. --check validates and prints what it would write, without writing.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { isDate, parseForecastBlock, parseQuestions } from "../src/calc/forecast-grade";

type Hunch = { id: string; topic: string; question: string; odds: number; mainOdds?: number; resolves?: string; rule: unknown };
const MAIN = "macro-read";
// The main read's own name, and names the grader gives another meaning (forecasterOf).
const RESERVED = new Set([MAIN, "lead", "brief", "desk-answer"]);

function fail(message: string): never { console.error(message); process.exit(1); }
// Odds of 0 or 100 are certainty, which a hunch never is.
const goodOdds = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 1 && n <= 99;

function checkList(list: unknown, who: string, needMainOdds: boolean): Hunch[] {
  if (!Array.isArray(list) || list.length < 1 || list.length > 3) fail(`${who}: hunches must hold one to three items.`);
  for (const [i, h] of (list as Hunch[]).entries()) {
    const name = `${who} hunch ${i + 1}`;
    if (typeof h?.question !== "string" || !h.question.trim()) fail(`${name}: question must say it in plain words.`);
    if (!goodOdds(h.odds)) fail(`${name}: odds must be a number from 1 to 99.`);
    if (needMainOdds && !goodOdds(h.mainOdds)) fail(`${name}: mainOdds (the main read's odds on it) must be a number from 1 to 99.`);
    if (typeof h.topic !== "string" || !h.topic.trim()) fail(`${name}: topic must name what it is about (dollar, rates, oil, bitcoin, stocks...).`);
  }
  return list as Hunch[];
}

function forecastFile(title: string, from: string, rows: { h: Hunch; odds: number }[]): string {
  const text = [
    `# ${title}`, "", from, "",
    ...rows.map(({ h, odds }) => `- ${h.id}: ${h.question.trim()} (${odds}%)`), "",
    "```json", JSON.stringify(Object.fromEntries(rows.map(({ h, odds }) => [h.id, odds]))), "```", "",
  ].join("\n");
  if (parseForecastBlock(text)?.warnings.length !== 0) fail("An odds block did not read back cleanly.");
  return text;
}

const check = process.argv.includes("--check");
let input: any;
try { input = JSON.parse(await Bun.stdin.text()); } catch { fail("Standard input must be one JSON object."); }
if (!input || typeof input !== "object") fail("Standard input must be one JSON object.");
const { slot, date, note, hunches, second } = input as { slot: unknown; date: unknown; note: unknown; hunches: unknown; second: unknown };
if (slot !== "close" && slot !== "data") fail('slot must be "close" or "data".');
if (typeof date !== "string" || !isDate(date)) fail("date must be YYYY-MM-DD.");
if (typeof note !== "string" || !note.trim()) fail("note must be the note's title.");
const main = checkList(hunches, "main", false);
let other: { name: string; list: Hunch[] } | undefined;
if (second !== undefined) {
  const s = second as { name?: unknown; hunches?: unknown } | null;
  if (typeof s?.name !== "string" || !/^[a-z][a-z0-9-]{2,40}$/.test(s.name) || RESERVED.has(s.name)) {
    fail(`second.name must be a lowercase name such as "macro-read-neon", other than ${[...RESERVED].join(", ")}.`);
  }
  other = { name: s.name, list: checkList(s.hunches, "second", true) };
}

const run = `${date}-macro-${slot}`;
const all = [...main, ...(other?.list ?? [])];
const questions = { questions: all.map(h => ({ id: h.id, topic: h.topic.trim(), question: h.question.trim(), ...(h.resolves !== undefined ? { resolves: h.resolves } : {}), rule: h.rule })) };
const questionsText = `${JSON.stringify(questions, null, 2)}\n`;
const parsed = parseQuestions(run, questionsText);
if (parsed.errors.length) fail(parsed.errors.join("\n"));
for (const q of parsed.questions) if (q.rule.kind === "manual" && !q.resolves) fail(`${run} ${q.id}: a manual question needs resolves (YYYY-MM-DD).`);
const from = `From the note "${note.trim()}".`;
const files: [string, string][] = [
  ["questions.json", questionsText],
  [`${MAIN}.md`, forecastFile(`Macro read hunches, ${date} (${slot})`, from,
    [...main.map(h => ({ h, odds: h.odds })), ...(other?.list ?? []).map(h => ({ h, odds: h.mainOdds! }))])],
  ...(other ? [[`${other.name}.md`, forecastFile(`Second reader's hunches, ${date} (${slot})`, from, other.list.map(h => ({ h, odds: h.odds })))] as [string, string]] : []),
  ["brief.md", [`# ${run}`, "", `Questions from the macro read note "${note.trim()}".`, "",
    ...all.map(h => `- ${h.id} (${h.topic.trim()}): ${h.question.trim()}`), ""].join("\n")],
];

const dir = join(config().dataDir, "lead", "shadow", run);
const who = [MAIN, ...(other ? [other.name] : [])].join(" and ");
if (check) { console.log(`Would write ${dir}: ${parsed.questions.length} question(s), forecasters ${who}.`); process.exit(0); }
if (existsSync(dir)) fail(`${dir} already exists; a changed view is a new run, never an edit.`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const [name, text] of files) writeFileSync(join(dir, name), text, { mode: 0o600 });
console.log(`Saved ${parsed.questions.length} hunch(es) for ${who} to ${dir}.`);

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { deskHistoryBars } from "../src/data/bars";
import { coinbaseDailyCandles, type DailyCandle } from "../src/data/crypto";
import { FredError, fredObservations } from "../src/data/fred";
import {
  detailText, forecasterOf, grade, isDate, parseForecastBlock, parseLedger, parseMarks, parseQuestions, ruleStart, sourceKey, summaryLine, weeksText,
  type Forecasts, type Grade, type LedgerRow, type Obs, type Question, type Rule, type RunInput, type SourceRead,
} from "../src/calc/forecast-grade";

// Read-only forecast grader: Brier scores for the lead's shadow-run questions and its predictions ledger.
// Reads <dataDir>/lead/shadow/<run>/ and <dataDir>/lead/predictions.md; writes nothing. See docs/evaluation.md,
// "Forecast grades". Usage: bun scripts/forecast-grade.ts [--detail | --weeks] [--today YYYY-MM-DD]

type DataRule = Exclude<Rule, { kind: "manual" }>;
export type Readers = {
  close: (symbol: string) => { date: string; close: number; low?: number; high?: number; complete?: boolean }[];
  fred: (series: string, start: string) => Promise<Obs[]>;
  coinbase: (product: string, start: string, end: string) => Promise<DailyCandle[]>;
};

export const liveReaders = (dataDir: string): Readers => ({
  close: (symbol) => deskHistoryBars(symbol, dataDir),
  fred: (series, start) => fredObservations(series, start),
  coinbase: (product, start, end) => coinbaseDailyCandles(product, start, end),
});

class Unreadable extends Error {}
function read(file: string): string {
  try { return readFileSync(file, "utf8"); } catch { throw new Unreadable(`cannot read ${file}`); }
}

/** Reads every run and the ledger; files that are present but unreadable stop the run (exit 1). */
export function loadInputs(leadDir: string): { runs: RunInput[]; ledger: LedgerRow[]; errors: string[]; warnings: string[] } {
  if (!existsSync(leadDir)) throw new Unreadable(`no lead folder at ${leadDir}`);
  const runs: RunInput[] = [], errors: string[] = [], warnings: string[] = [];
  const shadow = join(leadDir, "shadow");
  const runNames = existsSync(shadow) ? readdirSync(shadow).filter(n => !n.startsWith(".") && statSync(join(shadow, n)).isDirectory()).sort() : [];
  for (const name of runNames) {
    const dir = join(shadow, name), files = readdirSync(dir).sort();
    const date = name.slice(0, 10);
    const run: RunInput = { name, ...(isDate(date) ? { date } : {}), questions: [], marks: {}, forecasters: {} };
    if (files.includes("questions.json")) {
      const q = parseQuestions(name, read(join(dir, "questions.json")));
      run.questions = q.questions; errors.push(...q.errors);
    } else warnings.push(`${name}: no questions.json yet, so nothing in it is graded`);
    if (files.includes("marks.json")) {
      const m = parseMarks(name, read(join(dir, "marks.json")));
      run.marks = m.marks; warnings.push(...m.warnings);
    }
    for (const file of files) {
      const f = forecasterOf(file);
      if (!f) continue;
      const block = parseForecastBlock(read(join(dir, file)));
      // A forecaster without a block still counts, so the line can say it has no answers yet.
      if (!block) { warnings.push(`${name} ${file}: no json block of question odds`); run.forecasters[f] = {}; continue; }
      warnings.push(...block.warnings.map(w => `${name} ${file}: ${w}`));
      run.forecasters[f] = block.odds as Forecasts;
    }
    runs.push(run);
  }
  const ledgerFile = join(leadDir, "predictions.md");
  let ledger: LedgerRow[] = [];
  if (existsSync(ledgerFile)) { const l = parseLedger(read(ledgerFile)); ledger = l.rows; warnings.push(...l.warnings); }
  return { runs, ledger, errors, warnings };
}

/** One read per source: stored closes, one FRED call per series, one Coinbase pass per product. Failures become reasons. */
export async function readSources(questions: Question[], today: string, readers: Readers): Promise<Map<string, SourceRead>> {
  const rules = questions.map(q => q.rule).filter((r): r is DataRule => r.kind !== "manual" && ruleStart(r) <= today);
  const reads = new Map<string, SourceRead>();
  const earliest = (pick: (r: DataRule) => boolean) => rules.filter(pick).map(ruleStart).sort()[0]!;
  for (const r of rules) {
    const key = sourceKey(r);
    if (reads.has(key)) continue;
    if (r.source === "close") {
      try {
        const bars = readers.close(r.symbol).filter(b => b.complete !== false);
        const obs = bars.flatMap(b => { const v = b[r.field]; return typeof v === "number" ? [{ date: b.date, value: v }] : []; });
        reads.set(key, obs.length ? { obs } : { error: "no stored closes" });
      } catch { reads.set(key, { error: "stored closes could not be read" }); }
    } else if (r.source === "fred") {
      const start = earliest(x => x.source === "fred" && x.series === r.series);
      try { reads.set(key, { obs: await readers.fred(r.series, start) }); }
      catch (e) { reads.set(key, { error: e instanceof FredError ? e.message : "FRED read failed" }); }
    } else {
      const product = r.product, start = earliest(x => x.source === "coinbase" && x.product === product);
      const fields = ["low", "high", "close"] as const;
      try {
        const candles = await readers.coinbase(product, start, today);
        for (const f of fields) reads.set(`coinbase:${product}:${f}`, { obs: candles.map(c => ({ date: c.date, value: c[f] })) });
      } catch (e) {
        const msg = (e as Error).message;
        const error = /^(Public market-data|Invalid Coinbase|Stored-only)/.test(msg) ? `Coinbase read failed: ${msg}` : "Coinbase read failed";
        for (const f of fields) reads.set(`coinbase:${product}:${f}`, { error });
      }
    }
  }
  return reads;
}

export async function gradeFolder(dataDir: string, today: string, readers: Readers = liveReaders(dataDir)): Promise<Grade> {
  const inputs = loadInputs(join(dataDir, "lead"));
  const reads = await readSources(inputs.runs.flatMap(r => r.questions), today, readers);
  return grade({ today, reads, ...inputs });
}

const localToday = () => new Date().toLocaleDateString("en-CA");

if (import.meta.main) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--today"), today = i >= 0 ? args[i + 1] : localToday();
  if (!isDate(today)) { console.error("--today takes a date as YYYY-MM-DD"); process.exit(2); }
  try {
    const g = await gradeFolder(config().dataDir, today);
    console.log(args.includes("--detail") ? detailText(g) : args.includes("--weeks") ? weeksText(g) : summaryLine(g));
    if (!args.includes("--detail")) for (const e of g.errors) console.error(e);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

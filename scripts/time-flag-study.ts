import { realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { alignExitBars, breakoutEntries } from "../src/calc/exit-rule-study";
import { CASH_FUNDS, scoreTimeFlagSample, summarizeTimeFlagSamples } from "../src/calc/time-flag-study";
import { withCachedData } from "../src/data/access";
import { allSymbols, historyBars, nonUSHistory, type Bar } from "../src/data/bars";
import { LONG_ADJUSTMENT } from "../src/data/long-bars";
import { expectedHistorySessions } from "../src/data/volume";
import { brokerStockInputs } from "./exit-rule-study";

const splitAdjusted = (bar: Bar | undefined): bar is Bar => bar?.provenance?.adjustment === LONG_ADJUSTMENT;

export function privateStudyOutput(args: string[]) {
  if (args.length !== 2 || args[0] !== "--proof" || !/^[a-z0-9-]+\.json$/.test(basename(args[1]!))) {
    throw new Error("Use --proof with a new JSON filename in the private desk proof folder.");
  }
  const root = realpathSync(join(homedir(), ".local", "share", "oml-desk-proof"));
  const parent = realpathSync(dirname(resolve(args[1]!)));
  const folder = relative(root, parent);
  if (folder === ".." || folder.startsWith("../") || isAbsolute(folder)) throw new Error("The output must be inside the private desk proof folder.");
  const path = join(parent, basename(args[1]!));
  return (value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

function runStudy() {
  const benchmarkSymbol = "SPY";
  const benchmarkBars = historyBars(benchmarkSymbol).filter(splitAdjusted), through = benchmarkBars.at(-1)?.date;
  if (!through) throw new Error("Missing split-adjusted S&P 500 benchmark bars.");
  const benchmark = new Map(benchmarkBars.map(bar => [bar.date, bar]));
  const sessions = expectedHistorySessions(benchmarkBars.map(bar => bar.date), through);
  const cash = Object.fromEntries(CASH_FUNDS.map(symbol => [symbol, new Map(historyBars(symbol).filter(splitAdjusted).map(bar => [bar.date, bar]))]));
  const symbols = allSymbols();
  const breakout = symbols.map(symbol => {
    const raw = historyBars(symbol);
    const bars = (nonUSHistory(raw) ? raw : alignExitBars(raw, sessions)).map(bar => splitAdjusted(bar) ? bar : undefined);
    return scoreTimeFlagSample(bars, breakoutEntries(bars), benchmark, cash);
  });
  const { bySymbol, coverage } = brokerStockInputs(sessions);
  const actual = [...bySymbol.values()].map(({ bars, entries }) => scoreTimeFlagSample(bars, entries, benchmark, cash));
  return { benchmark: benchmarkSymbol, benchmarkThrough: through, adjustment: LONG_ADJUSTMENT, universeSymbols: symbols.length,
    breakouts: summarizeTimeFlagSamples(breakout), brokerBuys: { coverage, ...summarizeTimeFlagSamples(actual) } };
}

if (import.meta.main) {
  try {
    const write = privateStudyOutput(process.argv.slice(2));
    write(withCachedData(runStudy));
  } catch {
    console.error("Time flag study failed. It requires saved price and broker history and --proof with a new JSON file inside the private desk proof folder.");
    process.exitCode = 1;
  }
}

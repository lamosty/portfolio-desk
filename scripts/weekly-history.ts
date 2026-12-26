import { ownTerms } from "../src/config";
import { fetchWeeklyHistory } from "../src/data/weekly-history";

try {
  const symbols = [...new Set(process.argv.slice(2).map(s => s.toUpperCase()))];
  if (!symbols.length) throw new Error("Usage: weekly-history.ts SYMBOL...");
  if (!ownTerms("yahoo")) throw new Error("Weekly history needs Yahoo Finance. It is off in the source settings.");
  for (const symbol of symbols) {
    const saved = await fetchWeeklyHistory(symbol, AbortSignal.timeout(120_000));
    console.log(JSON.stringify({ symbol, weeks: saved.weekly.length, firstWeek: saved.weekly[0]?.date, lastWeek: saved.weekly.at(-1)?.date }));
  }
} catch (e) { console.error(e instanceof Error ? e.message : "Weekly history collection failed."); process.exitCode = 1; }

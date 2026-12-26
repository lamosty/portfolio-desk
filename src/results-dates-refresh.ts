import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { earningsCoverage } from "./data/earnings";
import type { EarningsRow } from "./data/marketdata";
import { savedUsShareSymbols } from "./data/report-dates";
import { linkedResultsSymbols, RESULTS_SYMBOL } from "./outside-dates";

export type ResultsRefreshStatus = { finishedAt: string; symbols: number; failed: number; credits: number; errors: string[] };
type ReadEarnings = (symbol: string, opts: { refresh: true; onCredits: (credits: number) => void }) => Promise<EarningsRow[]>;

export const RESULTS_REFRESH_STATUS = join("logs", "results-dates-status.json");

/** Held US shares (the whats_new holdings filter) and every company a Book `results` record links. */
export function resultsRefreshSymbols(root?: string, held: () => string[] = savedUsShareSymbols): string[] {
  return [...new Set([...held().map(s => s.toUpperCase()), ...linkedResultsSymbols(root)])].filter(s => RESULTS_SYMBOL.test(s)).sort();
}

/**
 * Reads each symbol's results dates afresh, one at a time through the caller's provider read and its
 * pacing, then saves a status file the nightly health sweep watches. Provider refusals are counted,
 * never thrown; only a failed save throws.
 */
export async function refreshResultsDates(dataDir: string, symbols: string[], read: ReadEarnings, now = () => new Date().toISOString()): Promise<ResultsRefreshStatus> {
  let credits = 0, failed = 0;
  const errors: string[] = [], onCredits = (n: number) => { credits += n; };
  for (const symbol of symbols) {
    try {
      const unavailable = earningsCoverage(await read(symbol, { refresh: true, onCredits })).providerUnavailable;
      if (unavailable) { failed++; errors.push(`${symbol}: ${unavailable}`); }
    } catch (e) { failed++; errors.push(`${symbol}: ${(e as Error).message}`); }
  }
  const status: ResultsRefreshStatus = { finishedAt: now(), symbols: symbols.length, failed, credits, errors: errors.slice(0, 20) };
  const file = join(dataDir, RESULTS_REFRESH_STATUS), temp = `${file}.${crypto.randomUUID()}.tmp`;
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  writeFileSync(temp, JSON.stringify(status) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  return status;
}

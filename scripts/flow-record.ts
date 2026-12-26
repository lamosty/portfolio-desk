import { flowRecord } from "../src/calc/flow-record";
import { flowSweeps } from "../src/data/flow";
import { historyBars, withBarHistoryCache } from "../src/data/bars";
import { settledUSSessionDate } from "../src/data/volume";

export function storedFlowRecord(asOf = settledUSSessionDate()) {
  if (asOf > settledUSSessionDate()) throw new Error("Future flow-record cutoffs are not allowed.");
  return withBarHistoryCache(() => flowRecord(flowSweeps(), historyBars, asOf));
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2), i = args.indexOf("--as-of");
    console.log(JSON.stringify(storedFlowRecord(i < 0 ? undefined : args[i + 1]), null, 2));
  } catch { console.error("Private flow record unavailable; verify the append-only store and cutoff."); process.exitCode = 1; }
}

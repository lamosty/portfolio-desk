import { ownTerms } from "../src/config";
import { fetchFundDistributions, INDEX_FUNDS } from "../src/data/fund-distributions";

// Saves the cash distributions of the index funds behind the weekly comparison's headline.
// Run by collect-bars.sh after the ordinary nightly sweep; a failure keeps the last saved record.
let failed = false;
if (!ownTerms("yahoo")) {
  console.log("Fund distributions skipped because Yahoo Finance is off.");
} else for (const { symbol } of Object.values(INDEX_FUNDS)) {
  try {
    const saved = await fetchFundDistributions(symbol, AbortSignal.timeout(60_000));
    console.log(JSON.stringify({ symbol, distributions: saved.distributions.length, lastExDate: saved.distributions.at(-1)?.exDate, through: saved.through }));
  } catch (e) { failed = true; console.error(`${symbol}: ${e instanceof Error ? e.message : "distribution fetch failed."}`); }
}
if (failed) process.exitCode = 1;

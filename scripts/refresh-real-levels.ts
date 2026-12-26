import { ownTerms } from "../src/config";
import { refreshRealLevels } from "../src/data/real-levels";

// Plain data job, no model: refreshes the tape's saved Yahoo daily histories (indices, futures,
// currencies) up to the last completed US session. The last line is the tile's summary.
if (!ownTerms("yahoo")) {
  console.log("Real levels refresh skipped because Yahoo Finance is off. No new observations.");
} else {
  const { through, results } = await refreshRealLevels();
  const count = (state: string) => results.filter(r => r.state === state).length;
  for (const r of results) if (r.state === "failed" || r.state === "stale") console.log(`${r.symbol}: ${r.state}, newest close ${r.asOf ?? "none"}${r.error ? `, ${r.error}` : ""}`);
  const behind = results.filter(r => r.state === "failed" || r.state === "stale");
  console.log(`Real levels through ${through}: ${count("refreshed")} refreshed, ${count("current")} already current, ${behind.length} behind${behind.length ? ` (${behind.map(r => r.symbol).join(", ")})` : ""}.`);
  // Only a broken request fails the run. A source with no newer close yet (Yahoo sometimes leaves a
  // day's close empty for hours) is named above, and market holds that row back with its date.
  process.exitCode = results.some(r => r.state === "failed") ? 1 : 0;
}

import { buildThemeStrength, themeStrengthCoverage } from "../src/data/theme-strength";
import { requireCurrentThemeSnapshot, saveThemeStrengthObservation } from "../src/data/theme-strength-observations";

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--preview")) throw new Error("Usage: bun scripts/capture-theme-strength.ts [--preview]");
  const snapshot = buildThemeStrength();
  requireCurrentThemeSnapshot(snapshot);
  if (args[0] === "--preview") console.log(JSON.stringify({ status: "preview", ...themeStrengthCoverage(snapshot) }, null, 2));
  else {
    const result = saveThemeStrengthObservation(snapshot);
    console.log(JSON.stringify({ status: result.status, asOfDate: result.observation.snapshot.asOfDate, observedAt: result.observation.observedAt,
      basketSlots: result.observation.snapshot.baskets.length, rankedSymbols: result.observation.snapshot.coverage.rankedSymbols }));
  }
} catch {
  // Private Favorites, paths and stored observations must never leak via parser errors.
  console.error("Theme capture failed. Check local membership, verified daily closes and private observation storage; no prior observation was replaced.");
  process.exitCode = 1;
}

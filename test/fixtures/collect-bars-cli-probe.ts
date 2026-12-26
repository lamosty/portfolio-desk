import { mock } from "bun:test";
import "./scoring-config";
const mode = process.argv[2]!;
process.argv = [process.execPath, "scripts/collect-bars.ts", ...(mode === "help" ? ["--help"] : mode === "invalid" ? ["--unknown"] : mode === "dry" ? ["--dry-run"] : [])];
mock.module("../../src/data/collect-bars", () => ({ collectBars: async () => {
  if (mode === "failed") throw new Error("Synthetic sweep failure");
  if (mode === "dry") return { dryRun: true, through: "2026-10-02", estimate: { symbols: 4 } };
  return { dryRun: false, through: "2026-10-02", newGaps: mode === "new" ? ["AAA"] : [],
    newlyMissing: mode === "cap" ? ["AAA", "BBB"] : [],
    summary: mode === "cap"
      ? "Daily bars updated 150 symbols through 2026-10-02; 0 symbols have known gaps and 0 symbols have new gaps; the 150-credit paid fallback cap was reached and 2 symbols were deferred for refill."
      : mode === "new"
      ? "Daily bars updated 3 symbols through 2026-10-02; 2 symbols have known gaps and 1 symbol has new gaps (AAA)."
      : "Daily bars updated 3 symbols through 2026-10-02; 2 symbols have known gaps and 0 symbols have new gaps." };
} }));
await import("../../scripts/collect-bars");

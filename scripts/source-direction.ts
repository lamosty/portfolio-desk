import { readFileSync } from "node:fs";
import { config } from "../src/config";
import { historyBars } from "../src/data/bars";
import { readJournal, requireJournalIntegrity } from "../src/idea-journal";
import type { Idea } from "../src/store";
import { saveSourceScores, scoreSources, sourceCalls } from "../src/source-direction";

// Offline only. The weekly source record supplies the frozen calls file; the
// journal contributes poster calls logged since then. No provider is imported.
if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) throw new Error("One calls file required.");
    const rows = readFileSync(args[0]!, "utf8").split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
    const root = config().dataDir, journal = readJournal(root); requireJournalIntegrity(journal);
    const scores = scoreSources(sourceCalls(rows, journal.ideas as Idea[]), historyBars);
    saveSourceScores(root, scores);
    console.log(JSON.stringify({ sources: scores.sources.length, firstCalls: scores.cases.length, asOf: scores.asOf, paidRequestsMade: 0 }));
  } catch {
    console.error("Source direction scoring failed: check the calls file, journal and local bars. No provider requests made.");
    process.exitCode = 1;
  }
}

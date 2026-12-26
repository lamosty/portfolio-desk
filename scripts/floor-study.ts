import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { historicalFloorEvents, summarizeFloorEvents, thinFloorEvents } from "../src/calc/floor-study";
import { chartHistory, defaultChartUniverse } from "../src/data/long-bars";
import { floorRecord, writeFloorStudy } from "../src/data/floor-study";
import { floorEventSchema } from "../src/floor-watch";

export async function runFloorStudy() {
  const universe = await defaultChartUniverse(), histories = new Map(universe.symbols.map(s => [s, chartHistory(s).weekly.filter(c => !c.partial)]));
  const qqq = histories.get("QQQ") ?? chartHistory("QQQ").weekly.filter(c => !c.partial);
  if (!qqq.length) throw new Error("Saved QQQ weekly history is required for the floor study.");
  const events = universe.symbols.flatMap(symbol => {
    const events = historicalFloorEvents(symbol, histories.get(symbol)!);
    console.error(`${symbol}: ${events.length} point-in-time floor events.`);
    return events;
  });
  const file = join(config().dataDir, "floor-events.jsonl");
  const live = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => floorEventSchema.parse(JSON.parse(line))) : [];
  return writeFloorStudy({ version: 1, studyDate: new Date().toISOString().slice(0, 10), descriptive: true, survivorshipBias: true, universeSymbols: universe.symbols.length,
    horizonWeeks: [4, 13, 26], eventSpacingWeeks: 8,
    method: "Saved spliced weekly prices only. Floors rebuilt on every completed prefix, no look-ahead. Watch only the main floor and range bottom, with at least two touches spanning 52 weeks; near within 3% above, broke below a floor held by the prior week. One event per symbol/zone per eight weeks, across kinds. Full symbol and QQQ calendar weeks required separately per horizon. Long price returns, no dividends, costs or execution assumption. Baseline: 1000 seeded draws with replacement within the same symbol/year after 52 weeks of warm-up, preserving sample symbol/year weights, as in chart-pattern-study. Random weeks may include events and ignore clustering; descriptive only, no inference. Today's holdings and Favorites, not historical membership. Live events graded separately.",
    historical: summarizeFloorEvents(events, histories, qqq), live: summarizeFloorEvents(thinFloorEvents(live), histories, qqq) });
}
if (import.meta.main) {
  try { const summary = await runFloorStudy(); console.log(JSON.stringify({ floorRecord: floorRecord(summary), ...summary })); }
  catch (e) { console.error(e instanceof Error ? e.message : "Floor study failed."); process.exitCode = 1; }
}

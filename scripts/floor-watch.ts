import { config } from "../src/config";
import { floorMap } from "../src/calc/floor-map";
import { historyBars } from "../src/data/bars";
import { collectLongBars, chartHistory, defaultChartUniverse } from "../src/data/long-bars";
import { writeFloorMap } from "../src/data/floor-map";
import { savedAccountBook } from "../src/data/account-book";
import { readWatchlist } from "../src/data/watchlist";
import { runFloorWatch, type FloorWatchOptions } from "../src/floor-watch";
import { notifyFloorLead, notifyJobLead, watchTriageLink } from "../src/level-notify";
import { writeChartPng } from "../src/chart-png";

export function floorWatchOptions(now = new Date().toISOString()): FloorWatchOptions {
  const cfg = config();
  return { root: cfg.dataDir, now, signal: AbortSignal.timeout(15 * 60_000),
    prepare: async () => {
      const universe = await defaultChartUniverse(), collected = await collectLongBars(universe.symbols), batch = writeFloorMap(universe.symbols, universe.note);
      const prior = new Map(universe.symbols.map(symbol => {
        const completed = chartHistory(symbol, historyBars(symbol), now.slice(0, 10)).weekly.filter(c => !c.partial);
        return [symbol, { symbol, ...floorMap(completed.slice(0, -1)) }];
      }));
      const saved = savedAccountBook()?.account, holdings = new Set(saved?.positions.filter(p => p.quantity !== 0).map(p => p.option?.underlying ?? p.symbol) ?? []);
      const names = Object.fromEntries((readWatchlist()?.entries ?? []).flatMap(e => e.symbol ? [[e.symbol, e.label]] : []));
      for (const [symbol, instrument] of Object.entries(cfg.dailyPage?.instruments ?? {})) names[symbol] = instrument.name;
      return { rows: batch.rows, prior, holdings, names, creditsUsed: collected.creditsUsed };
    },
    image: async symbol => (await writeChartPng({ symbol, image: "weekly" })).path,
    send: (text, files, signal) => notifyFloorLead(watchTriageLink(cfg), text, files, signal),
    failure: (text, signal) => notifyJobLead(watchTriageLink(cfg), text, signal),
  };
}
if (import.meta.main) {
  const status = await runFloorWatch(floorWatchOptions());
  console.log(JSON.stringify(status));
  if (status.errors.length) process.exitCode = 1;
}

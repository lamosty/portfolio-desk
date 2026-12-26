import { defaultChartUniverse } from "../src/data/long-bars";
import { writeFloorMap } from "../src/data/floor-map";

try {
  const requested = process.argv.slice(2).map(s => s.trim().toUpperCase());
  if (requested.some(s => !/^[A-Z0-9][A-Z0-9.-]{0,31}$/.test(s))) throw new Error("Usage: floor-map.ts [SYMBOLS...]");
  const universe = requested.length ? { symbols: requested } : await defaultChartUniverse();
  const result = writeFloorMap(universe.symbols, "note" in universe ? universe.note : undefined);
  console.log(JSON.stringify({ generatedAt: result.generatedAt, asOfWeek: result.asOfWeek, symbols: result.rows.length, ...("note" in result ? { note: result.note } : {}) }));
} catch (e) { console.error(e instanceof Error ? e.message : "Floor-map generation failed."); process.exitCode = 1; }

import { collectLongBars, defaultChartUniverse } from "../src/data/long-bars";

try {
  const args = process.argv.slice(2), refresh = args.includes("--refresh"), symbols = args.filter(s => s !== "--refresh");
  if (symbols.some(s => s.startsWith("--"))) throw new Error("Usage: long-bars.ts [SYMBOLS...] [--refresh]");
  const universe = symbols.length ? { symbols } : await defaultChartUniverse();
  const { rows, ...summary } = await collectLongBars(universe.symbols, refresh, row => console.log(JSON.stringify(row)));
  const statuses = { stored: 0, skipped: 0, refused: 0, failed: 0 };
  for (const row of rows) statuses[row.status as keyof typeof statuses]++;
  console.log(JSON.stringify({ ...summary, symbols: rows.length, statuses, ...("note" in universe ? { note: universe.note } : {}) }));
} catch (e) { console.error(e instanceof Error ? e.message : "Long-history collection failed."); process.exitCode = 1; }

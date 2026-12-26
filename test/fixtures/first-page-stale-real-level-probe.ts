import { setSystemTime } from "bun:test";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";

const at = "2026-10-22T12:00:00Z";
setSystemTime(new Date(at));
const directory = generateDemoData(join(process.argv[2]!, "data"), new Date(at));
process.env.DESK_DATA_DIR = directory;
process.env.OML_DIR = join(directory, "sources");
process.env.DESK_ENV_FILE = join(directory, "absent.env");
const { loadFirstPageInputs, composeFirstPage } = await import("../../src/web/first-page");
const tools = await import("../../src/tools");
const { TAPE_ROWS } = await import("../../web/js/market-tape.js");
// @ts-expect-error The browser renderer is pure and can render a composed page here.
const { renderFirstPage } = await import("../../web/js/first.js");
const identity = TAPE_ROWS.find((r: { fundSymbol?: string }) => r.fundSymbol === "QQQ")!;
identity.realSymbol = "FICX";
const stale = { symbol: "FICX", close: 112, currency: "USD", asOf: "2026-10-19", source: "Invented market", stale: true, chg1d: 12.34, closes30: [{ date: "2026-10-16", close: 100 }, { date: "2026-10-19", close: 112 }] };
const results = [];
for (const now of [at, "2026-10-22T15:00:00Z"]) {
  const inputs = await loadFirstPageInputs({ ...tools, market: async () => ({ lastSession: "2026-10-21", rows: [], giants: [], crypto: { assets: [] }, realLevels: [stale] }) } as unknown as typeof tools, now);
  const snapshotFromRealRow = inputs.prices.some(p => p.symbol === "FICX" && p.source === stale.source);
  const datedHistoryRetained = !!inputs.histories.FICX?.length;
  // Isolate the stale real level; dated history prices are tested separately by the loader assertion.
  inputs.prices = inputs.prices.filter(p => p.symbol !== "FICX");
  const page = composeFirstPage(inputs, now), row = page.tape.rows.find(r => r.priceSymbol === "FICX")!;
  const html = String(renderFirstPage(page, { now: Date.parse(now) }));
  const tapeRow = html.match(/<a class="first-row first-tape-row"[^>]*data-price-symbol="FICX"[\s\S]*?<\/a>/)?.[0] ?? "";
  results.push({ priceSymbol: row.priceSymbol, level: row.level, closeDay: row.closeDay, snapshotFromRealRow, datedHistoryRetained,
    showsCloseDay: tapeRow.includes(">19 Oct</span>"), showsOldMove: />[+−]?12\.3%<\/span>/.test(tapeRow) });
}
console.log(JSON.stringify(results));

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root, mode } from "./freshness-env";

mkdirSync(join(root, "market-history"), { recursive: true });
mkdirSync(join(root, "sources/data/market-history"), { recursive: true });
const partial = { date: "2026-12-10", close: 120, complete: false, provenance: { source: "ibkr-tws-historical-bars", fetchedAt: "2026-12-10T15:00:00Z", adjustment: "split-adjusted price; dividends unadjusted" } };
const owned = { date: "2026-12-08", close: 90, provenance: { source: "owned-provider", adjustment: "owned-basis" } };
const legacy = { date: "2026-12-09", close: 100, provenance: { source: "legacy-provider", adjustment: "legacy-basis" } };
writeFileSync(join(root, "market-history/fict.json"), JSON.stringify({ symbol: "FICT", series: { TRADES: mode === "complete-owned" ? [owned, partial] : [partial] } }));
if (mode !== "incomplete-only") writeFileSync(join(root, "sources/data/market-history/fict.json"), JSON.stringify({ symbol: "FICT", series: { TRADES: [legacy] } }));
const { historyBars, barHistoryStatus } = await import("../../src/data/bars");
console.log(JSON.stringify({ selected: historyBars("FICT"), status: barHistoryStatus("FICT", ["2026-12-08", "2026-12-09"]) }));

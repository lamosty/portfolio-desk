import { join } from "node:path";
import { config, ROOT } from "../config";
import { bars } from "../data/bars";
import { settledUSSessionDate } from "../data/volume";
import { withCachedData } from "../data/access";
import type * as Desk from "../tools";
import type { ThemeStrengthReadArgs } from "../data/theme-strength-read";
import { createMarketCache, fileVersion } from "./market-cache";

const caches = new Map<string, ReturnType<typeof createMarketCache>>();
function cache() {
  const dataDir = config().dataDir;
  if (!caches.has(dataDir)) caches.set(dataDir, createMarketCache());
  return caches.get(dataDir)!;
}
function version(kind: "market" | "sectors" | "strength") {
  const c = config();
  const files = [c.universesFile, join(c.dataDir, "sources", "issuer-universes.json"), join(ROOT, "config", "theme-etfs.json")];
  const dirs = [join(c.dataDir, "market-history"), join(c.omlDir, "data", "market-history")];
  if (kind === "market") {
    files.push(join(c.dataDir, "cache", "crypto", "market.json"));
    dirs.push(join(c.dataDir,"cache","market-real"));
  }
  if (kind === "sectors") dirs.push(join(c.dataDir, "cache", "themes"));
  if (kind === "strength") {
    files.push(join(c.dataDir, "owner-watchlist.json"));
    dirs.push(join(c.dataDir, "theme-strength", "observations"));
  }
  // The close guard changes expected coverage even when no collector has run.
  return `${c.benchmark}:${settledUSSessionDate()}:${fileVersion(files, dirs)}`;
}
export const safe = async <T>(fn: () => T | Promise<T>) => {
  try { return await fn(); } catch { return { unavailable: true, reason: "Cached coverage unavailable; no provider refresh performed." }; }
};

export function marketPanelData(tools: typeof Desk) {
  return withCachedData(async () => {
    const cached = cache();
    const holdings = await safe(() => tools.sectorHoldings());
    const holdingsVersion = "weights" in holdings ? JSON.stringify([holdings.heldWeightsAsOf, holdings.heldWeightsSource, [...holdings.weights]]) : null;
    const [market, sectors, macro] = await Promise.all([
      safe(() => cached("market", () => version("market"), async () => {
        const market = await tools.market({ breadthSessions: 20, detail: true });
        return { ...market, rows: market.rows.map(r => ({ ...r, closes30: bars(r.symbol).slice(-30).map(({ date, close }) => ({ date, close })) })) };
      })),
      holdingsVersion === null ? holdings : safe(() => cached("sectors", () => `${version("sectors")}:${holdingsVersion}`, () => tools.sectors({ offset: 0, limit: Number.MAX_SAFE_INTEGER }))),
      // Macro is a few milliseconds. Retain its read-time calendar and warnings.
      safe(() => tools.macro({})),
    ]);
    return { market, sectors, macro };
  });
}

export function marketStrengthData(tools: typeof Desk, args: ThemeStrengthReadArgs) {
  return withCachedData(() => {
    // Only the Market page's exact projection is cached; other pagination and
    // observed-history contracts continue through their existing validated path.
    if (args.view !== "current" || args.limit !== 100 || args.basket || args.date || args.offset) return tools.themeStrengthTool(args);
    return cache()("strength", () => version("strength"), () => tools.themeStrengthTool(args));
  });
}

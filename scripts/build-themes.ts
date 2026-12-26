import { politeExitCode, politeSourcePause, PoliteRefusal } from "../src/data/polite-http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "../src/config";
import { refreshThemes, type ThemeETFConfig } from "../src/data/etf-holdings";

const sourceHosts = new Set<string>(), args = process.argv.slice(2);
const partialHint = args[0] === "--allow-unavailable" ? "" : " To build the themes whose sources answer, run bun scripts/build-themes.ts --allow-unavailable.";
try {
  if (args.length && (args.length !== 1 || args[0] !== "--allow-unavailable")) throw new Error("Usage: bun scripts/build-themes.ts [--allow-unavailable]");
  const mapping = JSON.parse(readFileSync(join(ROOT, "config", "theme-etfs.json"), "utf8")) as ThemeETFConfig;
  const result = await refreshThemes(mapping, config().dataDir, (url, init) => {
    sourceHosts.add(new URL(url).hostname);
    return fetch(url, init);
  }, undefined, { allowUnavailable: args[0] === "--allow-unavailable" });
  console.log(JSON.stringify({ status: Object.keys(result.refreshErrors ?? {}).length ? "partial" : "complete", file: join(config().dataDir, "sources", "issuer-universes.json"), builtAt: result.builtAt,
    themes: Object.fromEntries(Object.entries(result.universes).map(([key, symbols]) => [key, symbols.length])),
    sources: result.sources.map(({ etf, asOf, sourceUrl, excluded }) => ({ etf, asOf, sourceUrl, excluded })),
    unsupportedThemes: result.unsupportedThemes, refreshErrors: result.refreshErrors ?? {}, privateOverridePresent: existsSync(config().universesFile) }, null, 2));
} catch (error) {
  if (error instanceof PoliteRefusal) sourceHosts.add(error.host);
  const retryAt = Math.max(0, ...[...sourceHosts].map(host => politeSourcePause(host)?.until ?? 0));
  if (politeExitCode() === 0 && retryAt) {
    console.error(`Theme refresh paused; no themes were built this run. Previous generated universe was not replaced. Rerun bun run themes:refresh after ${new Date(retryAt).toISOString()}.${partialHint}`);
  } else console.error(`Theme refresh failed; previous generated universe was not replaced. ${error instanceof Error ? error.message : String(error)}${partialHint}`);
  process.exitCode = politeExitCode();
}

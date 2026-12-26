import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { reportSymbols } from "../src/data/report-dates";
import { calendarStoredAt } from "../src/data/wild-list";
import { earnings, cachedEarnings } from "../src/data/marketdata";
import { earningsCoverage } from "../src/data/earnings";
import { symbolFailureReason } from "./collector-failure";

export async function collectWildCalendar(args: { symbols?: string[]; creditCap?: number; now?: number } = {}) {
  const now = args.now ?? Date.now(), creditCap = args.creditCap ?? 1500;
  if (!Number.isSafeInteger(creditCap) || creditCap < 0) throw new Error("credit cap must be a non-negative integer.");
  const symbols = args.symbols ?? reportSymbols(), skipped: { symbol: string; reason: string }[] = [], refreshed: string[] = [];
  let creditsSpent = 0, consecutiveFailures = 0, stopReason: string | undefined;
  for (const symbol of symbols) {
    const at = calendarStoredAt(symbol);
    let covered = false; try { covered = cachedEarnings(symbol).length > 0; } catch { /* Invalid caches are uncovered. */ }
    if (covered && at && now - Date.parse(at) <= 7 * 864e5) { skipped.push({ symbol, reason: "Stored calendar is at most seven days old." }); continue; }
    if (stopReason || creditsSpent >= creditCap) { skipped.push({ symbol, reason: stopReason ?? "Run credit cap reached." }); continue; }
    try {
      const rows = await earnings(symbol, { refresh: true, beforeRequest() { if (creditsSpent + 1 > creditCap) throw new Error("Calendar run credit cap reached."); }, onCredits(n) { creditsSpent += n; } });
      const savedAt = calendarStoredAt(symbol);
      if (!savedAt || savedAt === at) {
        // earnings() retains issuer confirmations on failure and returns the
        // provider error as coverage metadata instead of throwing it.
        const unavailable = earningsCoverage(rows).providerUnavailable;
        if (unavailable) throw new Error(unavailable);
        stopReason = "Provider work stopped after an earlier failure.";
        skipped.push({ symbol, reason: "Provider refresh unavailable; old calendar or issuer-only evidence retained." });
      } else { consecutiveFailures = 0; refreshed.push(symbol); }
    } catch (error) {
      const reason = symbolFailureReason(error);
      if (!reason) stopReason = "Provider work stopped after an earlier failure.";
      else if (++consecutiveFailures >= 3) stopReason = "Stopped after three consecutive symbol failures.";
      skipped.push({ symbol, reason: reason ? `${reason}${stopReason ? ` ${stopReason}` : ""}` : "Budget reserve or provider failure; no retry." });
    }
  }
  const result = { at: new Date(now).toISOString(), creditCap, creditsSpent, symbols: symbols.length, refreshed, skipped };
  const dir = join(config().dataDir, "wild-lists", "calendar-collections"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${result.at.replace(/[:.]/g, "-")}.json`), JSON.stringify(result), { mode: 0o600 });
  return result;
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2), value = (key: string) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : undefined; };
    const result = await collectWildCalendar({ creditCap: value("--credit-cap") === undefined ? undefined : Number(value("--credit-cap")), symbols: value("--symbols")?.split(",").map(s => s.trim().toUpperCase()) });
    console.log(JSON.stringify({ ...result, skipped: result.skipped.length, refreshed: result.refreshed.length, detail: "Private wild-lists/calendar-collections log contains every skipped symbol and reason." }));
  } catch { console.error("Calendar collection failed; verify the credit cap and stored sources."); process.exitCode = 1; }
}

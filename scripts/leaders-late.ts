import { config } from "../src/config";
import type { BtcDailyClose } from "../src/calc/btc-bands";
import { BTC_DAILY_SOURCE, refreshBtcDaily } from "../src/data/btc-daily";
import { settledUSSessionDate } from "../src/data/volume";
import { DEFAULT_LEADERS_THRESHOLDS, LATE_KEYS, leadersEngine, loadLeadersInput, markLeadersFlags, readLeadersSessions, saveLeadersBitcoinDaily, saveLeadersLateRow,
  type LeadersInput, type LeadersSession } from "../src/leaders";
import { publicHistory } from "../src/web/prices";

type Key = typeof LATE_KEYS[number];
type Dependencies = {
  now?: string; dataDir?: string;
  /** Called after the fetches, so it sees what they stored. */
  input?: (now: string) => LeadersInput;
  bitcoin?: (through: string) => Promise<BtcDailyClose[]>;
  /** Stores its bars in the market-history cache that loadLeadersInput reads. */
  oil?: () => Promise<unknown>;
};

/** The nightly watch runs before bitcoin's UTC day ends and before oil's futures bar is
 * final (New York midnight), so it stores both rows blank. This morning run fills them
 * beside the stored sessions; a row it cannot fill stays blank with its reason. */
export async function runLeadersLate(args: string[], deps: Dependencies = {}) {
  if (args.length) throw new Error("Use no arguments.");
  const now = deps.now ?? new Date().toISOString(), settled = settledUSSessionDate(now), dataDir = deps.dataDir ?? config().dataDir;
  const blank = (s: LeadersSession) => LATE_KEYS.filter(key => s.rows.some(r => r.kind === "cross-asset" && r.key === key && r.unavailable !== undefined));
  // The settled session and the five stored before it, late rows already laid over.
  const stored = readLeadersSessions(dataDir, settled, 6);
  const targets = (stored.at(-1)?.asOf === settled ? stored : stored.slice(-5)).filter(s => blank(s).length);
  if (!targets.length) return { status: "nothing-to-do" as const };

  const reasons = new Map<Key, string>(), newest = (key: Key) => targets.filter(s => blank(s).includes(key)).at(-1)?.asOf;
  const reason = (e: unknown) => e instanceof Error ? e.message : "The request failed.";
  const bitcoinThrough = newest("bitcoin");
  if (bitcoinThrough) {
    let rows: BtcDailyClose[] | undefined;
    try { rows = await (deps.bitcoin ?? (through => refreshBtcDaily(through, fetch, 0)))(bitcoinThrough); }
    catch (e) { reasons.set("bitcoin", reason(e)); }
    if (rows) saveLeadersBitcoinDaily(dataDir, { source: BTC_DAILY_SOURCE, fetchedAt: now, rows });
  }
  if (newest("oil")) {
    try { await (deps.oil ?? (() => publicHistory({ symbol: "CL=F", currency: "USD" }, AbortSignal.timeout(120_000), 60_000)))(); }
    catch (e) { reasons.set("oil", reason(e)); }
  }

  const engine = leadersEngine((deps.input ?? loadLeadersInput)(now), DEFAULT_LEADERS_THRESHOLDS);
  const written: string[] = [], missing: { date: string; key: Key; reason: string }[] = [];
  for (const target of targets) {
    const raw = engine.at(target.asOf, true, new Set(LATE_KEYS.map(key => `cross-asset:${key}`)));
    // Read again: an older target's late rows count as prior evidence for the newer one.
    const prior = readLeadersSessions(dataDir, target.asOf, 6).filter(s => s.asOf < target.asOf);
    const marked = raw && markLeadersFlags(raw, prior);
    for (const key of blank(target)) {
      const row = marked?.rows.find(r => r.kind === "cross-asset" && r.key === key);
      if (row && row.unavailable === undefined) {
        if (saveLeadersLateRow(dataDir, target.asOf, now, row) === "saved") written.push(`${target.asOf}:${key}`);
      } else missing.push({ date: target.asOf, key, reason: reasons.get(key) ?? row?.unavailable ?? "The index funds have no settled bar for this session." });
    }
  }
  return { status: missing.length ? written.length ? "partly-filled" as const : "still-missing" as const : "filled" as const, written, missing };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await runLeadersLate(process.argv.slice(2)))); }
  catch { console.error(JSON.stringify({ status: "error", reason: "Late leaders rows could not read or store local evidence; no prices or credentials printed." })); process.exitCode = 1; }
}

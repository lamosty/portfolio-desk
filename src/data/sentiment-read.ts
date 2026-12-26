import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { breadthHistory, currentBreadth50d, deskBreadthSource } from "../calc/breadth";
import { settledUSSessionDate } from "./volume";
import { readBreadthWatch } from "../breadth-watch";
import { MORNING_WARNING_IDS, morningWarning } from "../morning-warning";
import { realHistory } from "../web/market-history";
import type { Series } from "./fred";
import { downsideWarningRows } from "../calc/sentiment-downside";
import type { SentimentRecord } from "../calc/sentiment-record";
import { readSentimentHistory, SENTIMENT_SOURCES, sentimentPercentile, sentimentRoot } from "./sentiment";

function latestJson(dir: string): unknown | null {
  try {
    const file = readdirSync(dir).filter(f => f.endsWith(".json")).sort().at(-1);
    return file ? JSON.parse(readFileSync(join(dir, file), "utf8")) : null;
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("Saved sentiment evidence is unreadable."); }
}
export function sentimentPanel(root = sentimentRoot(), now = new Date().toISOString()) {
  const day = now.slice(0, 10);
  let collection: unknown;
  try {
    const saved = latestJson(join(root, "runs")) as { at?: string; crypto?: { status?: string } } | null;
    collection = saved ? { at: saved.at, crypto: saved.crypto, status: saved.crypto?.status ?? "unavailable",
      fred: { status: "unavailable", reason: "Live reads only" } } : null;
  } catch { collection = { status: "unavailable", reason: "Saved collection status is unreadable." }; }
  return { asOf: now, collection, gauges: SENTIMENT_SOURCES.map(source => {
    if (!source.enabled) return { ...source, available: false, value: null, record: "untested", error: source.reason };
    let rows: ReturnType<typeof readSentimentHistory>;
    try { rows = readSentimentHistory(root, source.id).filter(r => r.date <= day && r.availableDate <= day); }
    catch { return { ...source, available: false, value: null, record: "untested", error: "Saved history is unreadable." }; }
    const latest = rows.at(-1), ageDays = latest ? Math.floor((Date.parse(day) - Date.parse(latest.date)) / 864e5) : null;
    let record: SentimentRecord | "untested" = "untested", recordError: string | undefined;
    try {
      const saved = latestJson(join(root, "records", source.id)) as SentimentRecord | null;
      if (saved) {
        if (saved.version !== 1 || saved.gauge !== source.id || !Array.isArray(saved.instruments) || !saved.observationWindow) throw new Error();
        record = { ...saved, instruments: saved.instruments.filter(i => i.symbol === "SPY" || i.symbol === "QQQ") };
      }
    } catch { recordError = "Saved measured record is unreadable."; }
    return { ...source, available: !!latest, value: latest?.value ?? null, observationDate: latest?.date ?? null,
      dataSource: latest?.source ?? null, attribution: source.id === "crypto-fear-greed" ? "Data from Alternative.me" : source.enabled ? "Data from FRED; underlying source retained in series links." : null,
      components: latest?.components ?? null,
      collectedAt: latest?.collectedAt ?? null, ageDays, stale: ageDays === null || ageDays > source.staleAfterDays,
      percentile: latest ? sentimentPercentile(rows.map(r => r.value), latest.value) : null,
      percentileBasis: "Midrank percentile within the gauge's own saved history, including this reading; descriptive, not a prediction.",
      history: { count: rows.length, from: rows[0]?.date ?? null, through: latest?.date ?? null }, record,
      recordCoverage: record === "untested" ? null : { expected: ["SPY", "QQQ"],
        missing: ["SPY", "QQQ"].filter(symbol => !record.instruments.some(i => i.symbol === symbol)) },
      recordStale: record === "untested" ? null : record.observationWindow.count !== rows.length || record.observationWindow.through !== latest?.date,
      ...(recordError ? { recordError } : {}) };
  }), note: "No composite score or cycle verdict. Each series describes its own population. Untested gauges and thin samples do not establish an edge." };
}
/** Reuse the existing calculators with their saved inputs. This path never refreshes a provider. */
export function sentimentCycleInputs(dataDir = config().dataDir, now = new Date().toISOString()) {
  let breadth: unknown;
  try {
    const latestSession = settledUSSessionDate(now), s = deskBreadthSource(), b = breadthHistory(s.members, s.readHistories(), s.dates.filter(d => d <= latestSession), 1);
    const current = currentBreadth50d(b.latest?.asOf, b.latest?.pctAbove50d, b.latest?.above50dDenominator ?? 0, b.universeMembers, latestSession);
    breadth = { universe: b.universe, universeMembers: b.universeMembers, membershipBasis: b.membershipBasis,
      latest: b.latest && current.unknown ? { ...b.latest, pctAbove50d: null } : b.latest, ...(current.unknown ? { pctAbove50dUnknown: current.unknown } : {}), comparison: b.comparison, method: b.method };
  } catch { breadth = { unavailable: "Local universe or daily bars cannot be read." }; }
  const got = new Map<string, Series>();
  const oil = realHistory("CL=F");
  const future = oil?.currency === "USD" && Array.isArray(oil.bars) ? { obs: oil.bars.map(b => ({ date: b.date, value: b.close })), source: "front-month future", fetchedDay: oil.fetchedDay } : undefined;
  const asOf = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date(now));
  const warning = morningWarning(got, asOf, future);
  return { breadth, washout: readBreadthWatch(dataDir), morningWarning: warning, downsideInputs: downsideWarningRows(warning.rows, got), basis: "Existing breadth, washout watcher and macro warning calculators; saved inputs only, no provider calls or writes." };
}

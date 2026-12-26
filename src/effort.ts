import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callKind, isDeskCall, type CallKind } from "./grade";
import type { Idea, Note } from "./store";
import { deskTimeZone } from "./config";

// The effort the result cost, beside the result: sessions used, decisions asked of the owner and
// the desk's own reversals. Sessions come from scripts/count-sessions.ts,
// which reads native transcripts this server cannot see; it writes only per-day counts by kind.

export const SESSION_KINDS = ["check writer", "reviewer", "contrarian", "committee", "scheduled job", "build", "other"] as const;
export type SessionKind = typeof SESSION_KINDS[number];
export type SessionCounts = { countedAt: string; since: string; days: Record<string, Partial<Record<SessionKind, number>>> };

export const sessionsFile = (dataDir: string) => join(dataDir, "state", "sessions.json");
export const deskDate = (at: string | number | Date) => new Date(at).toLocaleDateString("sv-SE", { timeZone: deskTimeZone() });
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const shortDate = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function readSessionCounts(dataDir: string): SessionCounts | undefined {
  const file = sessionsFile(dataDir);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return typeof raw?.countedAt === "string" && Number.isFinite(Date.parse(raw.countedAt)) && typeof raw.since === "string" && raw.days && typeof raw.days === "object" ? raw : undefined;
  } catch { return undefined; }
}

/** The audit's flip rule: a desk, persona or unattributed call on the same symbol within 72 hours
 * of the previous such call that changed its kind of call, or its size by more than 25%.
 * Withdrawals and unrecognised actions neither count nor reset the previous call. */
export function reversals(ideas: Idea[]) {
  const previous = new Map<string, { at: string; kind: CallKind; size?: number }>();
  const out: { symbol: string; at: string; previousAt: string; from: CallKind; to: CallKind }[] = [];
  for (const i of ideas.filter(isDeskCall).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const kind = callKind(i), symbol = i.symbol.toUpperCase();
    if (kind === "withdrawn" || kind === "other") continue;
    const prev = previous.get(symbol), size = i.sizePctNav;
    if (prev) {
      const hours = (Date.parse(i.createdAt) - Date.parse(prev.at)) / 36e5;
      const resized = prev.size !== undefined && size !== undefined && prev.size > 0 && size > 0 && Math.abs(size - prev.size) / prev.size > 0.25;
      if (hours <= 72 && (kind !== prev.kind || resized)) out.push({ symbol, at: i.createdAt, previousAt: prev.at, from: prev.kind, to: kind });
    }
    previous.set(symbol, { at: i.createdAt, kind, size });
  }
  return out;
}

/** Last 7 and 30 days in the desk's time zone, today included. Sessions are left out, with the reason, when
 * the count is missing, older than 8 days, or does not reach back over the window. */
export function effortSummary(ideas: Idea[], notes: Pick<Note, "createdAt" | "bookImpact">[], sessions: SessionCounts | undefined, now = new Date()) {
  const today = deskDate(now), flips = reversals(ideas);
  const fresh = sessions && now.getTime() - Date.parse(sessions.countedAt) <= 8 * 864e5 ? sessions : undefined;
  const countedTo = fresh && deskDate(fresh.countedAt);
  const window = (days: number) => {
    const from = addDays(today, 1 - days), inWindow = (at: string) => { const d = deskDate(at); return d >= from && d <= today; };
    const counted = fresh && fresh.since <= from ? Object.entries(fresh.days).filter(([d]) => d >= from && d <= today)
      .reduce((sum, [, kinds]) => sum + SESSION_KINDS.reduce((s, k) => s + (kinds[k] ?? 0), 0), 0) : undefined;
    const decisionsAsked = notes.filter(n => n.bookImpact === "needs-you" && inWindow(n.createdAt)).length;
    const reversalCount = flips.filter(f => inWindow(f.at)).length;
    const sessionWords = counted !== undefined ? `${plural(counted, "session")}${countedTo! < today ? ` (counted to ${shortDate(countedTo!)})` : ""}`
      : sessions ? `sessions not counted (last counted ${shortDate(deskDate(sessions.countedAt))})` : "sessions not counted yet";
    return { from, to: today, ...(counted !== undefined ? { sessions: counted } : {}), decisionsAsked, reversals: reversalCount,
      line: `Last ${days} days: ${sessionWords}, ${plural(decisionsAsked, "decision")} asked of the owner, ${plural(reversalCount, "reversal")}.` };
  };
  return { last7: window(7), last30: window(30), ...(sessions ? { sessionsCountedAt: sessions.countedAt } : {}),
    method: "Sessions are native Claude and Codex sessions working in this repository or its releases, counted by scripts/count-sessions.ts per day in the desk's time zone. Decisions asked of the owner are notes marked bookImpact needs-you. A reversal is a desk, persona or unattributed call on the same symbol within 72 hours of the previous one that changed the kind of call or its size by more than 25%." };
}

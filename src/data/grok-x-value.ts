import { chmodSync, closeSync, constants, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ensureGrokXStore, grokXDir, localIsoDate, readGrokXRuns, statusLink, type GrokRunRecord } from "./grok-x";
import { isUsageReading, type GrokUsageEntry } from "./grok-usage";

export type ValueEffect = "changed" | "confirmed";
export type ValueMark = { at: string; link: string; effect: ValueEffect; why: string; by: string };

export const grokXValueFile = (root: string) => join(grokXDir(root), "value.jsonl");

/** Normalized status links flagged as firstFacts in any saved (non-noSave) stored run record. */
export function flaggedFirstFactLinks(runs: GrokRunRecord[]): Set<string> {
  const out = new Set<string>();
  for (const r of runs) {
    if (r.noSave) continue;
    for (const f of r.firstFacts ?? []) {
      const norm = statusLink(f.link)?.link ?? f.link;
      if (norm) out.add(norm);
    }
  }
  return out;
}

export function readValueMarks(root: string): ValueMark[] {
  const file = grokXValueFile(root);
  if (!existsSync(file)) return [];
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const out: ValueMark[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t) as Record<string, unknown>;
      if (typeof v?.at === "string" && typeof v.link === "string"
        && (v.effect === "changed" || v.effect === "confirmed")
        && typeof v.why === "string" && typeof v.by === "string") {
        out.push({ at: v.at, link: v.link, effect: v.effect, why: v.why, by: v.by });
      }
    } catch { /* Skip torn lines. */ }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

const singleLine = (s: string, max: number) => {
  const t = s.trim();
  return t.length > 0 && t.length <= max && !/[\r\n]/.test(t) ? t : undefined;
};

/** Appends a manual changed/confirmed verdict to grok-x/value.jsonl (mode 600).
 *  Refuses any link that no stored run record flagged in `firstFacts`. */
export function markFirstFact(
  root: string,
  input: { link: string; effect: ValueEffect; why: string; by: string },
  now = Date.now(),
): ValueMark {
  const parsed = statusLink(input.link);
  if (!parsed) throw new Error("Link must be a valid X status link.");
  if (input.effect !== "changed" && input.effect !== "confirmed") throw new Error("Effect must be changed or confirmed.");
  const why = singleLine(input.why, 400);
  if (!why) throw new Error("Reason (--why) must be a non-empty single line.");
  const by = singleLine(input.by, 200);
  if (!by) throw new Error("Attribution (--by) must be a non-empty single line.");

  const runs = readGrokXRuns(root);
  const flagged = flaggedFirstFactLinks(runs);
  if (!flagged.has(parsed.link)) {
    throw new Error(`Link was not flagged as a firstFact in any stored grok-x run: ${parsed.link}`);
  }
  const prior = readValueMarks(root).find(m =>
    statusLink(m.link)?.statusId === parsed.statusId || (statusLink(m.link)?.link ?? m.link).toLowerCase() === parsed.link.toLowerCase(),
  );
  if (prior) {
    throw new Error(`Link was already marked (${prior.effect} at ${prior.at}): ${parsed.link}`);
  }

  ensureGrokXStore(root);
  const mark: ValueMark = { at: new Date(now).toISOString(), link: parsed.link, effect: input.effect, why, by };
  const file = grokXValueFile(root);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  try { writeSync(fd, JSON.stringify(mark) + "\n"); } finally { closeSync(fd); }
  chmodSync(file, 0o600);
  return mark;
}

/** Monday YYYY-MM-DD of the ISO week containing calendar `day`. */
export function utcWeekStart(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const shift = dow === 0 ? 6 : dow - 1;
  return new Date(d.getTime() - shift * 864e5).toISOString().slice(0, 10);
}
function utcWeekEnd(monday: string): string {
  return new Date(Date.parse(`${monday}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10);
}

/** Per-week value log summary in the desk's time zone across live runs, test (--no-save) runs, CLI price, tokens,
 *  weekly usage %, first facts and marked outcomes. Test runs appear on their own line with cost included in totals. */
export function formatValueReport(
  runs: GrokRunRecord[],
  marks: ValueMark[],
  usageHistory: GrokUsageEntry[],
  fromDay: string,
  toDay: string,
  timeZone = "UTC",
): string {
  const inRange = (day: string) => day >= fromDay && day <= toDay;
  // Map each flagged link to the earliest saved run day that flagged it, so marks roll up into their fact's week.
  const factDay = new Map<string, string>();
  for (const r of [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    if (r.noSave) continue;
    const day = localIsoDate(r.startedAt, timeZone);
    for (const f of r.firstFacts ?? []) {
      const link = statusLink(f.link)?.link ?? f.link;
      if (!factDay.has(link)) factDay.set(link, day);
    }
  }

  type WeekBucket = {
    runs: number; testRuns: number; testUsd: number; testTokens: number;
    usd: number; tokens: number; firstFacts: number;
    latestUsage?: { weeklyPct: number; plan: string; at: string };
    marks: ValueMark[];
  };
  const weeks = new Map<string, WeekBucket>();
  const bucket = (day: string) => {
    const mon = utcWeekStart(day);
    let b = weeks.get(mon);
    if (!b) { b = { runs: 0, testRuns: 0, testUsd: 0, testTokens: 0, usd: 0, tokens: 0, firstFacts: 0, marks: [] }; weeks.set(mon, b); }
    return b;
  };

  for (const r of runs) {
    const day = localIsoDate(r.startedAt, timeZone);
    if (!inRange(day)) continue;
    const b = bucket(day);
    const u = r.usage as { usage?: { total_tokens?: unknown }; total_cost_usd?: unknown };
    const usd = typeof u.total_cost_usd === "number" && Number.isFinite(u.total_cost_usd) ? u.total_cost_usd : 0;
    const tokens = typeof u.usage?.total_tokens === "number" && Number.isFinite(u.usage.total_tokens) ? u.usage.total_tokens : 0;
    b.usd += usd;
    b.tokens += tokens;
    if (r.noSave) {
      b.testRuns++;
      b.testUsd += usd;
      b.testTokens += tokens;
    } else {
      b.runs++;
      b.firstFacts += r.firstFacts?.length ?? 0;
    }
  }

  for (const e of usageHistory) {
    if (!isUsageReading(e)) continue;
    const day = localIsoDate(e.at, timeZone);
    if (!inRange(day)) continue;
    const b = bucket(day);
    if (!b.latestUsage || e.at > b.latestUsage.at) {
      b.latestUsage = { weeklyPct: e.weeklyPct, plan: e.plan, at: e.at };
    }
  }

  for (const m of marks) {
    const day = factDay.get(m.link) ?? localIsoDate(m.at, timeZone);
    if (!inRange(day)) continue;
    bucket(day).marks.push(m);
  }

  const lines = [`Grok X value log ${fromDay} to ${toDay} (${timeZone} weeks):`];
  if (!weeks.size) {
    lines.push("No runs, usage readings or value marks in this range.");
    return lines.join("\n");
  }

  let totalRuns = 0, totalTestRuns = 0, totalUsd = 0, totalTokens = 0, totalFacts = 0, totalChanged = 0, totalConfirmed = 0;
  for (const [mon, b] of [...weeks].sort(([a], [b]) => a.localeCompare(b))) {
    const changed = b.marks.filter(m => m.effect === "changed").length;
    const confirmed = b.marks.filter(m => m.effect === "confirmed").length;
    totalRuns += b.runs; totalTestRuns += b.testRuns; totalUsd += b.usd; totalTokens += b.tokens; totalFacts += b.firstFacts;
    totalChanged += changed; totalConfirmed += confirmed;
    const usageText = b.latestUsage ? `latest weekly usage ${b.latestUsage.weeklyPct}% (${b.latestUsage.plan})` : "weekly usage none";
    lines.push(
      `Week ${mon} to ${utcWeekEnd(mon)}: ${b.runs} runs, $${b.usd.toFixed(2)}, ${b.tokens} tokens, ${usageText}, ${b.firstFacts} first facts flagged, ${b.marks.length} marked (${changed} changed, ${confirmed} confirmed).`,
    );
    if (b.testRuns > 0) {
      lines.push(
        `  Test runs (--no-save): ${b.testRuns} run${b.testRuns === 1 ? "" : "s"}, $${b.testUsd.toFixed(2)}, ${b.testTokens} tokens (cost included in week total).`,
      );
    }
    for (const m of b.marks) {
      lines.push(`  - [${m.effect}] ${m.link} — ${m.why} (${m.by})`);
    }
  }
  const testPart = totalTestRuns > 0 ? `, ${totalTestRuns} test run${totalTestRuns === 1 ? "" : "s"}` : "";
  lines.push(`Totals: ${totalRuns} runs${testPart}, $${totalUsd.toFixed(2)}, ${totalTokens} tokens, ${totalFacts} first facts flagged, ${totalChanged + totalConfirmed} marked (${totalChanged} changed, ${totalConfirmed} confirmed).`);
  return lines.join("\n");
}

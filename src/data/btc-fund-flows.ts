import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextTradingDay, HOLIDAYS_THROUGH } from "../calc/forced-flow";
import { estimateIssuerDays, readIssuerInputs } from "./btc-issuer-flows";

/** One trading day of US spot bitcoin fund flows as Farside Investors posted it on X.
 *  Fund columns stay generic: whatever tickers the post carried. null is the post's dash. */
export type FundFlowDay = { date: string; funds: Record<string, number | null>; totalUsdM: number; link: string; postedAt: string; readAt: string; source?: string };
export type FundFlowChange = { date: string; before: { totalUsdM: number; link: string }; after: { totalUsdM: number; link: string } };
type FlowFile = { version: 1; source: string; days: FundFlowDay[] };

export const FUND_FLOW_SOURCE = "Daily bitcoin fund figures; attribution is stored on each row";
export const fundFlowFile = (root: string) => join(root, "btc-fund-flows.json");

const isDay = (value: unknown): value is FundFlowDay => {
  const d = value as FundFlowDay;
  return !!d && typeof d.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && typeof d.totalUsdM === "number" && Number.isFinite(d.totalUsdM)
    && Number.isFinite(Date.parse(d.date)) && new Date(d.date).toISOString().slice(0, 10) === d.date
    && !!d.funds && typeof d.funds === "object" && !Array.isArray(d.funds) && Object.values(d.funds).every(v => v === null || (typeof v === "number" && Number.isFinite(v)))
    && typeof d.link === "string" && typeof d.postedAt === "string" && typeof d.readAt === "string"
    && (d.source === undefined || typeof d.source === "string" && !!d.source);
};

/** Stored days, oldest first; empty when nothing is stored. A malformed file throws rather than reading as empty. */
export function readFundFlows(root: string): FundFlowDay[] {
  const file = fundFlowFile(root);
  if (!existsSync(file)) return [];
  const saved = JSON.parse(readFileSync(file, "utf8")) as FlowFile;
  if (!saved || !Array.isArray(saved.days) || !saved.days.every(isDay)) throw new Error("Stored bitcoin fund flows are invalid.");
  // The installed v1 file predates per-row attribution. Reading never migrates or rewrites it.
  return saved.days.map(d => ({ ...d, source: d.source ?? "farside" })).sort((a, b) => a.date.localeCompare(b.date));
}

const sameDay = (a: Omit<FundFlowDay, "readAt">, b: Omit<FundFlowDay, "readAt">) => {
  if (a.totalUsdM !== b.totalUsdM || (a.source ?? "farside") !== (b.source ?? "farside")) return false;
  const keys = new Set([...Object.keys(a.funds), ...Object.keys(b.funds)]);
  return [...keys].every(k => (a.funds[k] ?? null) === (b.funds[k] ?? null));
};

/** Merge newly read days: one row per date. A later read that differs replaces the stored day and is reported
 *  as a change; an identical read keeps the stored row (and its first readAt). Writes mode 600, atomically. */
export function mergeFundFlows(root: string, rows: Omit<FundFlowDay, "readAt">[], readAt: string) {
  const days = new Map(readFundFlows(root).map(d => [d.date, d]));
  const added: string[] = [], changed: FundFlowChange[] = [];
  for (const row of rows) {
    const old = days.get(row.date);
    if (old && sameDay(old, row)) continue;
    if (old) changed.push({ date: row.date, before: { totalUsdM: old.totalUsdM, link: old.link }, after: { totalUsdM: row.totalUsdM, link: row.link } });
    else added.push(row.date);
    days.set(row.date, { ...row, source: row.source ?? "farside", readAt });
  }
  if (added.length || changed.length) {
    const file = fundFlowFile(root), temp = `${file}.${process.pid}.tmp`;
    const value: FlowFile = { version: 1, source: FUND_FLOW_SOURCE, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
    writeFileSync(temp, JSON.stringify(value, null, 1) + "\n", { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  }
  return { added, changed };
}

const label = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const money = (m: number) => `${m < 0 ? "-" : "+"}$${Math.abs(m).toLocaleString("en-US", { maximumFractionDigits: 2 })}m`;

/** Weekdays after `from` up to and including `to` (both YYYY-MM-DD). */
export function weekdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let t = Date.parse(`${from}T12:00:00Z`) + 864e5; t <= Date.parse(`${to}T12:00:00Z`); t += 864e5) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) n++;
  }
  return n;
}

/** Prefer local issuer observations once their dates catch up. Historical post figures and estimates
 * never share a rolling sum. Incomplete days show coverage, not an industry total. */
export function fundFlowLine(root: string, now: number): string | undefined {
  type DisplayDay = { date: string; totalUsdM: number | null; funds: Record<string, number | null>; source: string; cohort: string; reported: number; expected: number };
  let days: DisplayDay[];
  try {
    const stored = readFundFlows(root), listed = new Set(stored.flatMap(d => Object.keys(d.funds)));
    days = stored.map(d => {
      const values = Object.values(d.funds), reported = values.filter(v => v !== null).length;
      return { ...d, source: d.source ?? "farside", cohort: Object.keys(d.funds).sort().join(","), reported, expected: listed.size,
        totalUsdM: listed.size > 0 && reported === listed.size ? d.totalUsdM : null };
    });
    const inputs = readIssuerInputs(root), issuerDays = inputs ? estimateIssuerDays(inputs) : [];
    if (issuerDays.length && (!days.length || issuerDays.at(-1)!.date >= days.at(-1)!.date)) days = issuerDays;
  } catch { return "Bitcoin funds' daily flows: a stored input file is unreadable; figures unavailable."; }
  if (!days.length) return undefined;
  const newest = days.at(-1)!, recent = days.slice(-5);
  const complete = recent.length === 5 && recent.every((d, i) => d.totalUsdM !== null && d.source === newest.source && d.cohort === newest.cohort
    && d.date >= "2026-01-01" && d.date <= HOLIDAYS_THROUGH && (!i || nextTradingDay(recent[i - 1]!.date) === d.date));
  const span = complete ? `; ${label(recent[0]!.date)} to ${label(newest.date)} (5 trading sessions) ${money(recent.reduce((s, d) => s + d.totalUsdM!, 0))}` : "; five-session figure unavailable";
  const source = newest.source === "issuer-estimate" ? "issuer share-count estimates, user-supplied file" : newest.source === "farside" ? "historical Farside posts on X, unverified" : newest.source;
  const coverage = `${newest.reported} of ${newest.expected} ${newest.source === "issuer-estimate" ? "supplied " : "listed "}funds reported`;
  const figure = newest.totalUsdM === null ? `full figure unavailable (${coverage})` : `${money(newest.totalUsdM)} (${coverage})`;
  const today = new Date(now).toISOString().slice(0, 10), age = weekdaysBetween(newest.date, today);
  const old = age > 3 ? ` The newest day is ${age} weekdays old.` : "";
  return `Bitcoin funds' daily flows (${source}): ${label(newest.date)} ${figure}${span}.${old}`;
}

import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedText, safeRoot } from "./idea-journal";
import { callDirection, type Idea } from "./store";
import { sessionClock } from "./data/volume";
import type { Bar } from "./data/bars";
import { z } from "zod";

export const SOURCE_HORIZONS = [5, 21, 63] as const;
type Direction = "bullish" | "bearish";
type Call = { source: string; asset: string; direction: Direction; at: string; date: string; dateBasis: string;
  conditional: boolean; supported: boolean; base?: { date: string; price: number; basis: string } };
type Outcome = { status: "graded" | "open" | "unavailable" | "conditional, not graded"; through?: string; rawPct?: number; signedPct?: number };
export type SourceCase = Call & { entry: Call["base"] | null; windows: Record<number, Outcome> };
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const round = (v: number) => Math.round(v * 10000) / 10000;
const handle = (v: unknown) => typeof v === "string" && /^@?[A-Za-z0-9_]{1,15}$/.test(v) ? v.replace(/^@/, "").toLowerCase() : null;
// Crypto calls must never resolve to the US-listed BTC/ETH funds. Ambiguous
// index, yield and futures labels stay ungraded rather than inventing a proxy.
const unsupported = new Set(["SPX", "NASDAQ", "NQ", "ES", "GC", "SI", "CL", "GOLD", "VIX", "DXY", "SX7E", "US10Y-YIELD"]);
function assetName(v: unknown) {
  if (typeof v !== "string") return null;
  const s = v.trim().toUpperCase();
  if (["BTC", "BITCOIN", "BTC-USD", "BTCUSD"].includes(s)) return "BTCUSD";
  if (["ETH", "ETHEREUM", "ETH-USD", "ETHUSD"].includes(s)) return "ETHUSD";
  return /^[A-Z][A-Z0-9.-]{0,14}$/.test(s) ? s : null;
}
const crypto = (s: string) => s === "BTCUSD" || s === "ETHUSD";
function dated(source: string, asset: string, direction: Direction, at: unknown, dateBasis: string, conditional: boolean, supported: boolean): Call | null {
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
  const date = crypto(asset) ? new Date(at).toISOString().slice(0, 10) : sessionClock(at).date;
  return { source, asset, direction, at: new Date(at).toISOString(), date, dateBasis, conditional, supported };
}
export function sourceCalls(rows: Record<string, any>[], ideas: Idea[]): Call[] {
  const out: Call[] = [];
  const frozenPosts = new Set(rows.flatMap(r => {
    const source = handle(r.account), asset = assetName(r.ticker);
    return source && asset && typeof r.postId === "string" ? [`${source}/${asset}/${r.postId}`] : [];
  }));
  for (const r of rows) {
    const source = handle(r.account), asset = assetName(r.ticker);
    if (!source || !asset || r.eligible === false || !["long", "short"].includes(r.direction)) continue;
    const call = dated(source, asset, r.direction === "short" ? "bearish" : "bullish", r.postTimeUtc, "publication time", !!r.conditional,
      !unsupported.has(asset) && !r.gradeExclusionReason && (!r.market || r.market === "US" || crypto(asset)));
    if (!call) continue;
    const b = r.priceBase;
    if (b && typeof b.date === "string" && validDate(b.date) && positive(b.entry?.price) && typeof b.entry.basis === "string"
      && b.entry.source && typeof b.entry.time === "string" && Number.isFinite(Date.parse(b.entry.time))
      && Date.parse(b.entry.time) >= Date.parse(call.at) && b.date >= call.date && !crypto(asset)) {
      call.base = { date: b.date, price: b.entry.price, basis: b.entry.basis };
    }
    out.push(call);
  }
  for (const i of ideas) {
    const source = handle(i.origin?.match(/^x:(@?[A-Za-z0-9_]+)$/i)?.[1]), asset = assetName(i.symbol);
    if (!source || !asset || i.amends || !["long", "short"].includes(i.direction)) continue;
    const postId = i.post?.match(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/\s]+\/status\/(\d{1,20})\b/)?.[1];
    // Frozen extraction owns a known post's eligibility, conditions and entry.
    // Its journal mirror must not reintroduce a retrospective or conditional call.
    if (postId && frozenPosts.has(`${source}/${asset}/${postId}`)) continue;
    let at = i.createdAt, dateBasis = "logged time; publication time unavailable";
    if (postId) {
      const time = Number((BigInt(postId) >> 22n) + 1288834974657n);
      if (time > 1288834974657 && time <= Date.parse(i.createdAt)) { at = new Date(time).toISOString(); dateBasis = "publication time from post ID"; }
    }
    const call = dated(source, asset, callDirection(i) === "short" ? "bearish" : "bullish", at, dateBasis,
      !!(i.entryCondition || i.entryNotBefore || i.entryMin !== undefined || i.entryMax !== undefined || i.pendingEntry), !unsupported.has(asset));
    if (call) out.push(call);
  }
  return out;
}
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return { count: n, averagePct: n ? round(sorted.reduce((a, b) => a + b, 0) / n) : null,
    medianPct: n ? round((sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2) : null };
}
export function scoreSources(calls: Call[], readBars: (symbol: string) => Bar[], asOf = new Date().toISOString()) {
  if (!Number.isFinite(Date.parse(asOf))) throw new Error("Invalid score date.");
  const day = asOf.slice(0, 10), histories = new Map<string, Bar[]>();
  const bars = (symbol: string) => {
    if (!histories.has(symbol)) histories.set(symbol, readBars(symbol).filter(b => validDate(b.date) && b.date <= day && b.complete !== false && positive(b.close)).sort((a, b) => a.date.localeCompare(b.date)));
    return histories.get(symbol)!;
  };
  const first = new Map<string, Call>();
  for (const call of [...calls].filter(c => c.at <= asOf).sort((a, b) => a.at.localeCompare(b.at) || Number(!!b.base) - Number(!!a.base))) {
    const key = `${call.source}/${call.asset}/${call.direction}`;
    if (!first.has(key)) first.set(key, call);
  }
  const cases: SourceCase[] = [...first.values()].map(call => {
    const own = bars(call.asset), byDate = new Map(own.map(b => [b.date, b]));
    const calendar = crypto(call.asset) ? [] as string[] : [...new Set(bars("SPY").map(b => b.date))];
    // Crypto has daily sessions even if a cached candle is missing. Counting
    // available rows instead would shorten missing windows and bias the record.
    if (crypto(call.asset) && own.length) for (let d = own[0]!.date; d <= day; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)) calendar.push(d);
    const baseIndex = calendar.length && call.date >= calendar[0]! ? calendar.findIndex(d => d >= (call.base?.date ?? call.date)) : -1;
    const baseDate = calendar[baseIndex], baseBar = baseDate ? byDate.get(baseDate) : undefined;
    const entry = call.base ?? (baseBar ? { date: baseBar.date, price: baseBar.close, basis: "first session close on or after call date; directional diagnostic, not a fill" } : null);
    const windows = Object.fromEntries(SOURCE_HORIZONS.map(h => {
      const through = baseIndex >= 0 ? calendar[baseIndex + h] : undefined;
      let outcome: Outcome;
      if (call.conditional) outcome = { status: "conditional, not graded" };
      else if (!call.supported || baseIndex < 0 || !entry || entry.date !== baseDate) outcome = { status: "unavailable" };
      else if (!through) outcome = { status: "open" };
      else if (calendar.slice(baseIndex, baseIndex + h + 1).some(d => !byDate.has(d))) outcome = { status: "unavailable", through };
      else {
        const rawPct = (byDate.get(through)!.close / entry.price - 1) * 100;
        outcome = { status: "graded", through, rawPct: round(rawPct), signedPct: round(rawPct * (call.direction === "bearish" ? -1 : 1)) };
      }
      return [h, outcome];
    }));
    return { ...call, entry, windows };
  });
  const sources = [...new Set(cases.map(c => c.source))].sort().map(source => ({ source, rows: (["bullish", "bearish"] as const).map(direction => {
    const own = cases.filter(c => c.source === source && c.direction === direction);
    return { direction, firstCalls: own.length, conditionalNotGraded: own.filter(c => c.conditional).length,
      horizons: Object.fromEntries(SOURCE_HORIZONS.map(h => {
        const windows = own.map(c => c.windows[h]!), signed = windows.filter(w => w.status === "graded").map(w => w.signedPct!);
        const right = signed.filter(v => v > 0), wrong = signed.filter(v => v < 0).map(v => -v);
        return [h, { graded: signed.length, shareRightPct: signed.length ? round(right.length / signed.length * 100) : null,
          ...stats(signed), record: signed.length < 10 ? "thin record" : "descriptive record; no skill claim",
          open: windows.filter(w => w.status === "open").length, unavailable: windows.filter(w => w.status === "unavailable").length,
          ...(direction === "bearish" ? { fallAvoidedWhenRight: stats(right), reboundMissedWhenWrong: stats(wrong) }
            : { gainCaughtWhenRight: stats(right), fallSufferedWhenWrong: stats(wrong) }) }];
      })) };
  }) }));
  return { version: 1 as const, asOf, method: "First dated call per source, asset and direction across both inputs. Verified saved entry where available, otherwise first session close. Exact forward sessions; conditional calls excluded. Underlying direction only, not option or portfolio returns. Ties are not right. No costs, dividends or skill inference.", sources, cases };
}
export type DirectionScores = ReturnType<typeof scoreSources>;
export function saveSourceScores(root: string, scores: DirectionScores) {
  safeRoot(root);
  const file = join(root, "source-direction.json"), temp = `${file}.${globalThis.crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(scores) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file); chmodSync(file, 0o600);
}
const metricSchema = z.object({ count: z.number().int().nonnegative(), averagePct: z.number().finite().nullable(), medianPct: z.number().finite().nullable() });
const windowSchema = metricSchema.extend({ graded: z.number().int().nonnegative(), shareRightPct: z.number().min(0).max(100).nullable(),
  open: z.number().int().nonnegative(), unavailable: z.number().int().nonnegative(),
  fallAvoidedWhenRight: metricSchema.optional(), reboundMissedWhenWrong: metricSchema.optional(),
  gainCaughtWhenRight: metricSchema.optional(), fallSufferedWhenWrong: metricSchema.optional() });
const savedSchema = z.object({ version: z.literal(1), asOf: z.string().datetime(), sources: z.array(z.object({ source: z.string().regex(/^[a-z0-9_]{1,15}$/),
  rows: z.array(z.object({ direction: z.enum(["bullish", "bearish"]), conditionalNotGraded: z.number().int().nonnegative(),
    horizons: z.object({ 5: windowSchema, 21: windowSchema, 63: windowSchema }) })).length(2) })) });
export function readSourceScores(root: string): DirectionScores | null {
  try {
    const scores = JSON.parse(ownedText(join(root, "source-direction.json"))) as DirectionScores;
    if (!savedSchema.safeParse(scores).success) return null;
    return scores;
  } catch { return null; }
}
export function sourceDirectionLine(source: string, scores: DirectionScores | null, now = Date.now()) {
  if (!scores) return "Direction record missing or unreadable; no source score available.";
  const age = now - Date.parse(scores.asOf), date = scores.asOf.slice(0, 10);
  if (age < 0) return `Direction record dated ${date} is in the future; unavailable.`;
  const prefix = `Direction record ${date}${age > 14 * 864e5 ? " (older than 14 days; stale)" : ""}`;
  const row = scores.sources.find(s => s.source === handle(source));
  if (!row) return `${prefix}: no dated calls for this source.`;
  const pct = (v: number | null) => v === null ? "unavailable" : `${v.toFixed(1)}%`;
  // Keep the post annotation to the monthly window; all three horizons and
  // missing/open counts remain in the saved record rather than every feed post.
  return `${prefix}, 21 sessions: ${row.rows.map(r => {
    const w = r.horizons[21]!;
    const bearish = "fallAvoidedWhenRight" in w ? `, fall avoided/rebound missed median ${pct(w.fallAvoidedWhenRight.medianPct)}/${pct(w.reboundMissedWhenWrong.medianPct)}` : "";
    return `${r.direction} ${w.graded} graded, ${pct(w.shareRightPct)} right, avg/median ${pct(w.averagePct)}/${pct(w.medianPct)}${bearish}${w.graded < 10 ? ", thin record" : ""}, ${r.conditionalNotGraded} conditional not graded`;
  }).join(" | ")}.`;
}

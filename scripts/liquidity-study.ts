import { chmodSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../src/config";
import { historyBars } from "../src/data/bars";
import { fredObservations } from "../src/data/fred";
import { leadersBitcoinBars } from "../src/leaders";
import { LIQUIDITY_STUDY_FILE, netLiquidityAt, netLiquidityChange, type LiqObs, type NetLiquidityInputs } from "../src/calc/liquidity";

// Run by hand: does a big 4-week fall in US net liquidity (Fed balance sheet minus the Treasury's cash
// account minus overnight reverse repo) tell us anything about the Nasdaq 100 or bitcoin over the next
// one or three months? Writes liquidity-study.json in the data folder; the macro tool's liquidity line
// takes its label sentence from that file. See docs/data.md, "Liquidity study".
//
// Price sources, chosen because no new provider is allowed:
// - Nasdaq 100: FRED's NASDAQ100 index closes (price only, no dividends), read through the same paced FRED
//   reader. The desk's stored fund closes start in 2021, which would leave the 2009-2017 half empty; the
//   missing dividends (under 1% a year) shift every bucket alike, so the bucket-against-all comparison holds.
// - Bitcoin: the stored Coin Metrics daily UTC closes the leaders list reads, from July 2010.

export const STUDY_START = "2009-01-01";
export const SPLIT_AT = "2018-01-01";
export const DROP_BILLIONS = -200;
/** Before the Fed's daily overnight reverse repo began (testing from late 2013), FRED leaves most days
 *  blank because no operation ran; a blank there means zero, not "carry the last reading forward". */
const RRP_STALE_DAYS = 7;

export type Horizon = { asset: "nasdaq100" | "bitcoin"; name: string; months: 1 | 3; tradingDays?: number; calendarDays?: number };
export const HORIZONS: Horizon[] = [
  { asset: "nasdaq100", name: "Nasdaq 100, 21 trading days", months: 1, tradingDays: 21 },
  { asset: "nasdaq100", name: "Nasdaq 100, 63 trading days", months: 3, tradingDays: 63 },
  { asset: "bitcoin", name: "Bitcoin, 30 calendar days", months: 1, calendarDays: 30 },
  { asset: "bitcoin", name: "Bitcoin, 91 calendar days", months: 3, calendarDays: 91 },
];

export type Week = { date: string; billions: number; chg4w: number; chg4wPct: number };
export type Obs = { week: string; chg4w: number; chg4wPct: number; start: number; end: number; ret: number };
export type BucketStats = { medianPct: number | null; meanPct: number | null; positiveShare: number | null; weeks: number; windows: number };
export type BucketName = "down200" | "bottomFifth" | "middleFifths" | "topFifth" | "all";
export const BUCKETS: BucketName[] = ["down200", "bottomFifth", "middleFifths", "topFifth", "all"];
export type Buckets = Record<BucketName, BucketStats>;
export type Cutoffs = { bottomFifthMaxPct: number; topFifthMinPct: number };

const day = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 864e5);
const iso = (n: number) => new Date(n * 864e5).toISOString().slice(0, 10);
const round = (x: number, places = 2) => Math.round(x * 10 ** places) / 10 ** places;

/** Reverse repo with each blank day before a reading filled as zero when the last reading is over a week old. */
export function reverseRepoAt(rrp: readonly LiqObs[], dates: string[]): LiqObs[] {
  const out: LiqObs[] = [];
  let j = -1;
  for (const d of dates) {
    while (j + 1 < rrp.length && rrp[j + 1]!.date <= d) j++;
    const last = j >= 0 ? rrp[j]! : undefined;
    out.push({ date: d, value: last && day(d) - day(last.date) <= RRP_STALE_DAYS ? last.value : 0 });
  }
  return out;
}

/** Every H.4.1 Wednesday from the start with its net liquidity and 4-week change (billions and % of the level 4 weeks before). */
export function weeklyChanges(x: NetLiquidityInputs, from = STUDY_START): Week[] {
  const out: Week[] = [];
  for (const o of x.balanceSheet) {
    if (o.date < from || new Date(`${o.date}T00:00:00Z`).getUTCDay() !== 3) continue;
    const now = netLiquidityAt(x, o.date), chg = netLiquidityChange(x, o.date, 28);
    if (now === undefined || chg === undefined) continue;
    const before = now - chg;
    if (before > 0) out.push({ date: o.date, billions: round(now, 0), chg4w: chg, chg4wPct: round(100 * chg / before, 3) });
  }
  return out;
}

/** Fifth cutoffs on the 4-week change as a share of the level, so 2009's smaller balance sheet ranks fairly against today's. */
export function fifthCutoffs(weeks: Week[]): Cutoffs {
  const s = weeks.map(w => w.chg4wPct).sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { bottomFifthMaxPct: q(0.2), topFifthMinPct: q(0.8) };
}

/** H.4.1 comes out Thursday after the close, so the entry is the first close after that Thursday. */
export function entryAfter(week: string): string { return iso(day(week) + 1); }

/** Forward returns for one horizon: entry is the first close dated after the publication Thursday. */
export function observations(weeks: Week[], closes: readonly { date: string; close: number }[], h: Horizon): Obs[] {
  const out: Obs[] = [];
  const index = new Map(closes.map((c, i) => [c.date, i]));
  let i = 0;
  for (const w of weeks) {
    const thursday = entryAfter(w.date);
    while (i < closes.length && closes[i]!.date <= thursday) i++;
    if (i >= closes.length) break;
    const entry = closes[i]!;
    if (day(entry.date) - day(thursday) > 7) continue; // the price history hasn't started yet
    let exit: { date: string; close: number } | undefined, start: number, end: number;
    if (h.tradingDays) { exit = closes[i + h.tradingDays]; start = i; end = i + h.tradingDays; }
    else { const j = index.get(iso(day(entry.date) + h.calendarDays!)); exit = j === undefined ? undefined : closes[j]; start = day(entry.date); end = start + h.calendarDays!; }
    if (!exit) continue;
    out.push({ week: w.date, chg4w: w.chg4w, chg4wPct: w.chg4wPct, start, end, ret: 100 * (exit.close / entry.close - 1) });
  }
  return out;
}

/** Windows that don't overlap, counted greedily from the earliest. */
export function separateWindows(obs: Obs[]): number {
  let n = 0, free = -Infinity;
  for (const o of obs) if (o.start >= free) { n++; free = o.end; }
  return n;
}

export function stats(obs: Obs[]): BucketStats {
  if (!obs.length) return { medianPct: null, meanPct: null, positiveShare: null, weeks: 0, windows: 0 };
  const r = obs.map(o => o.ret).sort((a, b) => a - b), m = r.length >> 1;
  return { medianPct: round(r.length % 2 ? r[m]! : (r[m - 1]! + r[m]!) / 2), meanPct: round(r.reduce((a, b) => a + b, 0) / r.length),
    positiveShare: round(r.filter(x => x > 0).length / r.length, 3), weeks: obs.length, windows: separateWindows(obs) };
}

export function buckets(obs: Obs[], c: Cutoffs): Buckets {
  return {
    down200: stats(obs.filter(o => o.chg4w <= DROP_BILLIONS)),
    bottomFifth: stats(obs.filter(o => o.chg4wPct <= c.bottomFifthMaxPct)),
    middleFifths: stats(obs.filter(o => o.chg4wPct > c.bottomFifthMaxPct && o.chg4wPct < c.topFifthMinPct)),
    topFifth: stats(obs.filter(o => o.chg4wPct >= c.topFifthMinPct)),
    all: stats(obs),
  };
}

export type Verdict = "Tested" | "No tested edge";
/** "Tested" only when the drop bucket's median sits on the same side of the all-weeks median in both halves, by at least
 *  2 points over a month or 4 over three months, with at least 10 separate windows in each half. */
export function verdict(early: Buckets, late: Buckets, months: 1 | 3): { verdict: Verdict; reason: string } {
  const need = months === 1 ? 2 : 4;
  const gap = (b: Buckets) => b.down200.medianPct === null || b.all.medianPct === null ? null : b.down200.medianPct - b.all.medianPct;
  const [g1, g2] = [gap(early), gap(late)];
  if (early.down200.windows < 10 || late.down200.windows < 10) return { verdict: "No tested edge", reason: `too few separate windows after drops (${early.down200.windows} before 2018, ${late.down200.windows} since)` };
  if (g1 === null || g2 === null || Math.sign(g1) !== Math.sign(g2)) return { verdict: "No tested edge", reason: "the two halves point different ways" };
  if (Math.abs(g1) < need || Math.abs(g2) < need) return { verdict: "No tested edge", reason: `the gap is under ${need} points in at least one half (${round(g1, 1)} and ${round(g2, 1)})` };
  return { verdict: "Tested", reason: `drops ${g1 > 0 ? "beat" : "trailed"} all weeks by ${round(g1, 1)} and ${round(g2, 1)} points` };
}

const pct = (x: number | null) => x === null ? "n/a" : `${x.toFixed(1)}%`;

/** The liquidity line's label: the Nasdaq 100 three-month result with its sample size. */
export function labelSentence(v: Verdict, sinceYear: string, full: Buckets): string {
  const d = full.down200, a = full.all;
  if (!d.weeks) return `${v}: since ${sinceYear}, no 4-week drop in net liquidity reached $200 billion with a 3-month Nasdaq 100 return to measure (all weeks: median ${pct(a.medianPct)}).`;
  return `${v}: since ${sinceYear}, 4-week drops of $200 billion or more were followed by a median 3-month Nasdaq 100 return of ${pct(d.medianPct)} against ${pct(a.medianPct)} for all weeks (${d.windows} separate window${d.windows === 1 ? "" : "s"}).`;
}

export type StudyResult = ReturnType<typeof runStudy>;
export function runStudy(x: NetLiquidityInputs, prices: { nasdaq100: readonly { date: string; close: number }[]; bitcoin: readonly { date: string; close: number }[] }, builtAt: string) {
  const weeks = weeklyChanges(x);
  const cutoffs = fifthCutoffs(weeks);
  const results = HORIZONS.map(h => {
    const obs = observations(weeks, prices[h.asset], h);
    const full = buckets(obs, cutoffs), early = buckets(obs.filter(o => o.week < SPLIT_AT), cutoffs), late = buckets(obs.filter(o => o.week >= SPLIT_AT), cutoffs);
    return { asset: h.asset, horizon: h.name, months: h.months, firstWeek: obs[0]?.week ?? null, lastWeek: obs.at(-1)?.week ?? null,
      ...verdict(early, late, h.months), full, before2018: early, since2018: late };
  });
  const headline = results.find(r => r.asset === "nasdaq100" && r.months === 3)!;
  return {
    version: 1 as const, builtAt,
    label: labelSentence(headline.verdict, (headline.firstWeek ?? STUDY_START).slice(0, 4), headline.full),
    method: {
      netLiquidity: "WALCL minus WTREGEN minus RRPONTSYD on each H.4.1 Wednesday, in billions; reverse repo blanks before the daily program count as zero",
      change: "4-week change in billions, and as a share of the level 4 weeks before",
      entry: "first close dated after the Thursday the H.4.1 is published",
      buckets: "down $200 billion or more; fifths by the 4-week change as a share of the level, cutoffs from all weeks",
      halves: `before ${SPLIT_AT} and from ${SPLIT_AT}`,
      windows: "separate windows are counted greedily from the earliest, none overlapping",
      labelRule: "Tested only when the drop bucket's median differs from all weeks the same way in both halves by 2 points (1 month) or 4 points (3 months), with at least 10 separate windows in each half",
    },
    sources: {
      nasdaq100: "FRED NASDAQ100 index closes, price only, no dividends",
      bitcoin: "stored Coin Metrics daily UTC closes",
    },
    weeks: { count: weeks.length, first: weeks[0]?.date ?? null, last: weeks.at(-1)?.date ?? null, down200: weeks.filter(w => w.chg4w <= DROP_BILLIONS).length },
    cutoffs, results,
  };
}

export function writeStudy(dataDir: string, result: StudyResult): string {
  const file = join(dataDir, LIQUIDITY_STUDY_FILE), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(temp, file); } catch (e) { unlinkSync(temp); throw e; }
  chmodSync(file, 0o600);
  return file;
}

export function table(result: StudyResult): string {
  const lines = [`Net liquidity weeks ${result.weeks.first} to ${result.weeks.last}: ${result.weeks.count}, of them ${result.weeks.down200} down $200 billion or more in four weeks.`,
    `Fifths by 4-week change as a share of the level: bottom at or under ${result.cutoffs.bottomFifthMaxPct.toFixed(2)}%, top at or over ${result.cutoffs.topFifthMinPct.toFixed(2)}%.`];
  const names: Record<BucketName, string> = { down200: "down $200bn+", bottomFifth: "bottom fifth", middleFifths: "middle 3/5", topFifth: "top fifth", all: "all weeks" };
  for (const r of result.results) {
    lines.push("", `${r.horizon} (weeks ${r.firstWeek} to ${r.lastWeek}): ${r.verdict}, ${r.reason}.`,
      `${"bucket".padEnd(14)}${["all years", "before 2018", "since 2018"].map(s => s.padEnd(34)).join("")}`,
      `${"".padEnd(14)}${["median mean  pos  weeks windows"].map(s => s.padEnd(34)).join("").repeat(3)}`);
    for (const b of BUCKETS) {
      const cell = (s: BucketStats) => `${pct(s.medianPct).padStart(6)} ${pct(s.meanPct).padStart(6)} ${(s.positiveShare === null ? "n/a" : `${Math.round(s.positiveShare * 100)}%`).padStart(4)} ${String(s.weeks).padStart(5)} ${String(s.windows).padStart(7)}`.padEnd(34);
      lines.push(`${names[b].padEnd(14)}${cell(r.full[b])}${cell(r.before2018[b])}${cell(r.since2018[b])}`);
    }
  }
  return lines.concat("", `Label: ${result.label}`).join("\n");
}

if (import.meta.main) {
  const dataDir = config().dataDir;
  console.log(`Writing ${join(dataDir, LIQUIDITY_STUDY_FILE)}`);
  const read = async (id: string) => (await fredObservations(id, "2008-11-01")).map(o => ({ date: o.date, value: o.value }));
  const balanceSheet = await read("WALCL"), treasuryAccount = await read("WTREGEN"), rrp = await read("RRPONTSYD"), nasdaq = await read("NASDAQ100");
  const x: NetLiquidityInputs = { balanceSheet, treasuryAccount, reverseRepo: reverseRepoAt(rrp, [...new Set([...balanceSheet.map(o => o.date), ...balanceSheet.map(o => iso(day(o.date) - 28))])].sort()) };
  const fund = historyBars("QQQ");
  console.log(`The stored Nasdaq 100 fund closes start ${fund[0]?.date ?? "nowhere"}, so the study uses FRED's Nasdaq 100 index from 2009.`);
  const result = runStudy(x, { nasdaq100: nasdaq.map(o => ({ date: o.date, close: o.value })), bitcoin: leadersBitcoinBars(dataDir) }, new Date().toISOString());
  console.log(table(result));
  console.log(`Wrote ${writeStudy(dataDir, result)}`);
}

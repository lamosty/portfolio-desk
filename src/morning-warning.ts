import type { Obs, Series } from "./data/fred";
import { netLiquidityView, repoReserveGaps } from "./calc/liquidity";
import { US_SESSION_HOLIDAYS } from "./data/volume";

type State = "red" | "watching" | "calm" | "unavailable";
type Definition = { id: string; label: string; units: string; frequency: RegExp; displayUnit: string };
const DEFINITIONS: Definition[] = [
  { id: "DFF", label: "Fed effective rate", units: "Percent", frequency: /^Daily, 7-Day$/, displayUnit: "%" },
  { id: "DCOILWTICO", label: "WTI spot oil", units: "Dollars per Barrel", frequency: /^Daily(?:,|$)/, displayUnit: "USD/barrel" },
  { id: "DGS10", label: "10-year Treasury", units: "Percent", frequency: /^Daily(?:,|$)/, displayUnit: "%" },
  // FRED calls the spread's units Percent; its numeric level is percentage points.
  { id: "BAMLH0A0HYM2", label: "High-yield spread", units: "Percent", frequency: /^Daily(?:,|$)/, displayUnit: "percentage points" },
  { id: "IC4WSA", label: "Initial claims, 4-week average", units: "Number", frequency: /^Weekly(?:,|$)/, displayUnit: "claims" },
  { id: "SAHMREALTIME", label: "Real-time Sahm rule", units: "Percentage Points", frequency: /^Monthly$/, displayUnit: "percentage points" },
];

/** The six FRED series the switch reads first. */
export const MORNING_WARNING_IDS = DEFINITIONS.map((d) => d.id);

export type WtiFutureCloses = { obs: Obs[]; source: string; fetchedDay: string };

export type MorningWarningRow = {
  id: string; label: string; source: string; state: State;
  value: number | null; units: string; date: string | null; displayValue: string;
  unavailable?: string;
  qualifyingRises?: { date: string; from: number; to: number }[];
  baseline?: Obs;
  windowStart?: string;
  redThrough?: string;
  evidence?: Obs[];
  aboveLineRun?: { count: number; since: string | null };
  frontMonthFuture?: { value: number | null; date: string | null; aboveLineOfLastFive: number | null; stale: boolean; source: string };
};

// Shared by the downside panel so distances retain the switch's exact strict/inclusive lines.
export const MORNING_RED_LEVELS: Record<string, { threshold: number; operator: ">" | ">="; units: string }> = {
  DCOILWTICO: { threshold: 100, operator: ">", units: "USD/barrel" },
  DGS10: { threshold: 5.5, operator: ">", units: "percentage points" },
  BAMLH0A0HYM2: { threshold: 4, operator: ">", units: "percentage points" },
  IC4WSA: { threshold: 300_000, operator: ">", units: "claims" },
  SAHMREALTIME: { threshold: .5, operator: ">=", units: "percentage points" },
};
const DAY = 864e5;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });
function validDate(date: unknown): date is string {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

function validate(s: Series | undefined, d: Definition, asOf: string): string | undefined {
  if (!s) return "Series not supplied";
  if (s.id !== d.id) return "Series identity mismatch";
  if (s.units !== d.units) return `Expected units: ${d.units}`;
  if (typeof s.frequency !== "string" || !d.frequency.test(s.frequency)) return "Incompatible observation frequency";
  if (!Array.isArray(s.obs) || !s.obs.length) return "No observations";
  let previous = "";
  for (const o of s.obs) {
    if (!o || !validDate(o.date) || typeof o.value !== "number" || !Number.isFinite(o.value)) return "Malformed observation";
    if (o.date > asOf) return "Future observation";
    if (o.date <= previous) return "Observations must have unique, ascending dates";
    previous = o.date;
  }
}

/** Weekdays after the earlier date, through the later date; not an exchange holiday calendar. */
function weekdaysBehind(earlier: string, later: string): number {
  let count = 0;
  for (let time = Date.parse(earlier) + DAY; time <= Date.parse(later); time += DAY) {
    const day = new Date(time).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

function oilRow(s: Series | undefined, d: Definition, asOf: string, future?: WtiFutureCloses): MorningWarningRow {
  const error = validate(s, d, asOf);
  const official = error ? undefined : s!.obs.at(-1);
  const futureLatest = Array.isArray(future?.obs) ? future.obs.at(-1) : undefined;
  const futureStale = !!futureLatest && validDate(futureLatest.date) && weekdaysBehind(futureLatest.date, asOf) > 2;
  let previous = "";
  const futureValid = Array.isArray(future?.obs) && future.obs.length >= 5 && future.obs.every(o => {
    if (!o || !validDate(o.date) || o.date >= asOf || o.date <= previous || typeof o.value !== "number" || !Number.isFinite(o.value) || o.value <= 0) return false;
    previous = o.date;
    return true;
  }) && (!official || future.obs.at(-1)!.date >= official.date)
    && !futureStale;
  const frontMonthFuture = { value: futureValid ? futureLatest!.value : null, date: futureValid ? futureLatest!.date : null,
    aboveLineOfLastFive: futureValid ? future!.obs.slice(-5).filter(o => o.value > MORNING_RED_LEVELS.DCOILWTICO!.threshold).length : null,
    stale: futureStale, source: future?.source ?? "front-month future" };
  const obs = error ? [] : s!.obs;
  const lag = official ? weekdaysBehind(official.date, asOf) : null;
  const evidence = obs.slice(-5).map(o => ({ ...o }));
  let run = 0;
  for (let i = obs.length - 1; i >= 0 && obs[i]!.value > MORNING_RED_LEVELS.DCOILWTICO!.threshold; i--) run++;
  const aboveLineRun = { count: run, since: run ? obs[obs.length - run]!.date : null };
  // EIA publishes these daily spot readings weekly: 3–7 weekdays of lag is normal.
  // Only official spot judges the Book's five-reading rule; futures cannot repair missing spot.
  const unavailable = error ?? (obs.length < 5 ? "Need five published official readings"
    : lag! > 7 ? `Official spot ends ${official!.date}, ${lag} weekdays behind (maximum 7)` : undefined);
  const state = unavailable ? "unavailable" : run >= 5 ? "red"
    : official!.value > MORNING_RED_LEVELS.DCOILWTICO!.threshold || futureValid && futureLatest!.value > MORNING_RED_LEVELS.DCOILWTICO!.threshold ? "watching" : "calm";
  const displayValue = official ? `${number.format(official.value)} USD/barrel (official spot, ${official.date}, ${lag} weekdays behind); ${run} straight published ${run === 1 ? "reading" : "readings"} above 100${aboveLineRun.since ? ` since ${aboveLineRun.since}` : ""}` : "official spot unavailable";
  const futureDisplay = futureValid ? `front-month future ${number.format(Math.round(futureLatest!.value * 100) / 100)} on ${futureLatest!.date}, ${frontMonthFuture.aboveLineOfLastFive} of its last 5 settles above 100` : "front-month future unavailable";
  return { id: d.id, label: d.label, source: `https://fred.stlouisfed.org/series/${d.id}`,
    state, value: official?.value ?? null, units: d.displayUnit, date: official?.date ?? null, evidence, frontMonthFuture,
    ...(official ? { aboveLineRun } : {}), displayValue: `${displayValue}; ${futureDisplay}`,
    ...(unavailable ? { unavailable } : {}) };
}

function row(got: ReadonlyMap<string, Series>, d: Definition, asOf: string, future?: WtiFutureCloses): MorningWarningRow {
  if (d.id === "DCOILWTICO") return oilRow(got.get(d.id), d, asOf, future);
  const base = { id: d.id, label: d.label, source: `https://fred.stlouisfed.org/series/${d.id}`, units: d.displayUnit };
  const unavailable = (reason: string): MorningWarningRow => ({ ...base, state: "unavailable", value: null, date: null, displayValue: "unavailable", unavailable: reason });
  const s = got.get(d.id);
  const error = validate(s, d, asOf);
  if (error) return unavailable(error);
  const obs = s!.obs;
  const latest = obs.at(-1)!;
  const value = number.format(latest.value);
  const out: MorningWarningRow = { ...base, state: "calm", value: latest.value, date: latest.date,
    displayValue: d.displayUnit === "%" ? `${value}%` : `${value} ${d.displayUnit}` };

  if (d.id === "DFF") {
    const windowStart = new Date(Date.parse(`${asOf}T00:00:00Z`) - 89 * DAY).toISOString().slice(0, 10);
    out.windowStart = windowStart;
    // Include a step on the boundary, measured against the observation before it.
    const baseline = obs.findLast((o) => o.date < windowStart);
    if (!baseline || latest.date < windowStart) return { ...out, state: "unavailable", unavailable: "Need a baseline before the 90-day window and observations inside it" };
    out.baseline = { ...baseline };
    // DFF publishes all seven days. An interior gap could hide rises or combine several
    // moves into one step. Check through the latest published day, without a freshness rule.
    if (Date.parse(`${windowStart}T00:00:00Z`) - Date.parse(`${baseline.date}T00:00:00Z`) !== DAY) return { ...out, state: "unavailable", unavailable: "Missing daily effective-rate baseline immediately before the window" };
    const rises: NonNullable<MorningWarningRow["qualifyingRises"]> = [];
    let previous = baseline;
    for (let i = 1; i < obs.length; i++) {
      const before = obs[i - 1]!, after = obs[i]!;
      if (after.date < windowStart) continue;
      if (Date.parse(`${after.date}T00:00:00Z`) - Date.parse(`${previous.date}T00:00:00Z`) !== DAY) return { ...out, state: "unavailable", unavailable: "Missing interior daily effective-rate observation" };
      previous = after;
      // Only absorb binary subtraction error (e.g. 4.8 - 4.6), not economic rounding.
      const epsilon = Number.EPSILON * Math.max(1, Math.abs(before.value), Math.abs(after.value)) * 4;
      const change = after.value - before.value;
      if (change > 0 && change >= 0.20 - epsilon) rises.push({ date: after.date, from: before.value, to: after.value });
    }
    out.qualifyingRises = rises;
    out.state = rises.length ? "red" : "calm";
    const lastRise = rises.at(-1);
    if (lastRise) {
      out.redThrough = new Date(Date.parse(lastRise.date) + 89 * DAY).toISOString().slice(0, 10);
      out.displayValue += `; rise on ${lastRise.date} (${number.format(lastRise.from)}% to ${number.format(lastRise.to)}%), red through ${out.redThrough}`;
    } else out.displayValue += "; no rise in 90 days";
  } else {
    const line = MORNING_RED_LEVELS[d.id]!;
    const red = line.operator === ">=" ? latest.value >= line.threshold : latest.value > line.threshold;
    out.state = red ? "red" : "calm";
  }
  return out;
}

/** The parts of `macro`'s fedPath this module reads. */
export type FedPathMeetings = { asOf?: string | null; meetings: readonly ({ date: string; expectedChangeBps: number } | { date: string; missing: true; reason: string })[] };
const shortDay = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));

/**
 * The market's odds of a rise at each of the next two Fed meetings: context beside the six rows,
 * never a row, a red or part of the switch. Each figure is the chance of a rise at that meeting
 * itself, not of a higher range by then. Futures price an expected change, which CME's method
 * splits between the two nearest quarter-point steps: 20 basis points is an 80% chance of one rise.
 */
export function fedRiseOdds(path: FedPathMeetings) {
  const meetings = path.meetings.slice(0, 2).map((m) => "missing" in m ? { date: m.date, risePct: null, unavailable: m.reason }
    : { date: m.date, risePct: Math.round(Math.min(Math.max(m.expectedChangeBps / 25, 0), 1) * 100) });
  const parts = meetings.map((m) => `${m.risePct === null ? "unavailable" : `${m.risePct}%`} at the ${shortDay(m.date)} meeting`);
  if (parts.length === 1) parts.push("unavailable for the one after");
  const line = `Market odds of a Fed rise: ${parts.length ? parts.join(", ") : "unavailable"}${path.asOf ? ` (futures closes of ${shortDay(path.asOf)})` : ""}. Context only, not counted as a red.`;
  return { asOf: path.asOf ?? null, meetings, line };
}

/** Pure calculation over the macro tool's existing, unrounded observations. No acquisition or owner rules. */
export function morningWarning(got: ReadonlyMap<string, Series>, asOf: string, future?: WtiFutureCloses, fedPath?: FedPathMeetings) {
  if (!validDate(asOf)) throw new Error("Morning warning requires a valid as-of date");
  const rows = DEFINITIONS.map((d) => row(got, d, asOf, future));
  const knownRedCount = rows.filter((r) => r.state === "red").length;
  const unavailableCount = rows.filter((r) => r.state === "unavailable").length;
  const complete = unavailableCount === 0;
  const switchOn = knownRedCount >= 3;
  const possibleSwitchOn = !switchOn && knownRedCount + unavailableCount >= 3;
  const count = `${knownRedCount} red${unavailableCount ? `, ${unavailableCount} unavailable` : ""}`;
  const switchLine = switchOn ? `${count}: switch ON.${complete ? "" : " Table INCOMPLETE."}`
    : possibleSwitchOn ? `${count}: table INCOMPLETE; could be switch on, check the unavailable rows.`
    : !complete ? `${count}: table INCOMPLETE; switch status unconfirmed.` : `${count}: switch OFF (three red needed).`;
  // Compact pipe rows remain readable in the plain-text Telegram delivery as well as Markdown.
  // Source links and unavailable reasons stay alongside each structured row for the linked research note.
  const renderedTable = ["**2022 switch**", `As of ${asOf}.`, "", "| Signal | Value | Observed | State |", "| --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.label} | ${r.displayValue} | ${r.date ?? "unavailable"} | ${r.state} |`)].join("\n");
  const placement = switchOn ? "lead" : "below_table";
  const odds = fedPath && fedRiseOdds(fedPath);
  // The odds come last, apart from the count they don't belong to.
  return { asOf, rows, knownRedCount, unavailableCount, complete, switchOn, possibleSwitchOn, placement,
    switchLine, renderedTable, ...(odds ? { fedRiseOdds: odds } : {}),
    renderedBlock: [...(switchOn ? [switchLine, renderedTable] : [renderedTable, switchLine]), ...(odds ? [odds.line] : [])].join("\n\n") };
}

// ---- Dollar-squeeze lines, tracked separately from the six-row warning table ----
// These lines stay out of DEFINITIONS, the six-row table and the 2022 switch count, so the owner's
// morning table and the site's switch are unchanged. Each line is silent until it crosses; the
// macro-watch job then tells the lead conversation once per crossing, and the lead decides whether
// the owner hears it. The euro-dollar swap basis (no free source) and the British 30-year are left out.

export type MacroPoint = { date: string; value: number };
export type SwapOperation = { counterparty: string; settlementDate: string; maturityDate: string; amount: number };
export type MacroWatchInputs = {
  /** Only deliberate exclusions. Undefined values outside this list are coverage gaps. */
  disabled?: readonly ("dollarIndex" | "euro" | "yen" | "swapOperations" | "swapLines")[];
  /** FRED DTWEXBGS, index level: daily values, published weekly. */
  dollarIndex?: MacroPoint[];
  /** Yahoo EURUSD=X, dollars per euro, the daily stand-in. */
  euro?: MacroPoint;
  /** Yahoo JPY=X, yen per dollar, the daily stand-in. */
  yen?: MacroPoint;
  /** New York Fed dollar liquidity swap operations, amounts in dollars. */
  swapOperations?: SwapOperation[];
  /** FRED SWPT, millions of dollars, Wednesday level: the weekly check. */
  swapLines?: MacroPoint[];
  /** FRED WMTSECL1, millions of dollars, Wednesday level. */
  foreignTreasuries?: MacroPoint[];
  /** Finance ministry 30-year yield, percent, one row per Tokyo trading day. */
  japan30y?: MacroPoint[];
  /** Net liquidity parts: FRED WALCL and WTREGEN in millions (Wednesday levels), RRPONTSYD in billions (daily). */
  balanceSheet?: MacroPoint[];
  treasuryAccount?: MacroPoint[];
  reverseRepo?: MacroPoint[];
  /** FRED WRESBAL, bank reserves in millions, Wednesday level. */
  reserves?: MacroPoint[];
  /** FRED SOFR and IORB, percent; SOFR has one row per business day, IORB is daily. */
  sofr?: MacroPoint[];
  iorb?: MacroPoint[];
};
export const MACRO_WATCH_LEVELS = { dollarIndexAbove: 128, euroBelow: 1.05, yenAbove: 162,
  swapLinesAboveBillions: 1,
  foreignTreasuriesDropBillions: 50, japan30yRisePoints: 0.3,
  netLiquidityDrop4wBillions: 200, repoGapBasisPoints: 5, repoGapBusinessDays: 3, reservesBelowTrillions: 2.8 } as const;
// A credit-swap line is named after its configured issuer's key (src/calc/cds.ts).
export type MacroLineId = "dollar" | "swap-lines" | "foreign-treasuries" | "japan-30y" | "net-liquidity" | "repo-reserve-gap" | "reserves" | `${string}-cds`;
export type MacroLine = { id: MacroLineId; label: string; state: "crossed" | "quiet" | "unavailable"; text: string; dates: string[]; sources?: string[] };

const dayMs = 86_400_000;
const daysBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / dayMs;
const goodPoints = (points: MacroPoint[] | undefined, asOf: string) => (points ?? [])
  .filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && p.date <= asOf && Number.isFinite(p.value)).sort((a, b) => a.date.localeCompare(b.date));
// A source older than this reads as unavailable rather than quiet.
const fresh = (p: MacroPoint | undefined, asOf: string, maxDays: number): p is MacroPoint => !!p && p.date <= asOf
  && Number.isFinite(p.value) && daysBetween(p.date, asOf) <= maxDays;
const billions = (millions: number) => `$${(millions / 1000).toFixed(1)} billion`;
type Part = { crossed: boolean; text: string; date: string; source?: string };
function macroLine(id: MacroLineId, label: string, parts: (Part | undefined)[], quietNote: string, disabled: boolean[] = []): MacroLine {
  const expected = parts.filter((_, i) => !disabled[i]);
  const got = expected.filter((p): p is Part => !!p), crossed = got.filter(p => p.crossed);
  const state = crossed.length ? "crossed" : got.length && got.length === expected.length ? "quiet" : "unavailable";
  const text = state === "unavailable" ? `${label}: ${!expected.length ? "all inputs disabled" : got.length ? "incomplete data" : "no current data"}.`
    : `${label}: ${(crossed.length ? crossed : got).map(p => p.text).join("; ")}${state === "quiet" ? ` (${quietNote})` : ""}.`;
  const sources = got.flatMap(p => p.source ? [p.source] : []);
  return { id, label, state, text, dates: got.map(p => p.date), ...(sources.length ? { sources } : {}) };
}

/** Pure: the four dollar-squeeze lines and the three liquidity lines on `asOf` (a YYYY-MM-DD day). */
export function macroWatchLines(got: MacroWatchInputs, asOf: string): MacroLine[] {
  const L = MACRO_WATCH_LEVELS;
  const index = goodPoints(got.dollarIndex, asOf).at(-1), euro = got.euro, yen = got.yen;
  const disabled = new Set(got.disabled);
  const dollarOff = [disabled.has("dollarIndex"), disabled.has("euro"), disabled.has("yen")];
  const limits = [`index above ${L.dollarIndexAbove}`, `euro below $${L.euroBelow}`, `yen past ${L.yenAbove}`].filter((_, i) => !dollarOff[i]);
  const dollar = macroLine("dollar", "Dollar squeeze", [
    fresh(index, asOf, 14) ? { source: "FRED", crossed: index.value > L.dollarIndexAbove, date: index.date,
      text: `broad dollar index ${index.value.toFixed(1)} on ${index.date}${index.value > L.dollarIndexAbove ? `, above ${L.dollarIndexAbove}` : ""}` } : undefined,
    fresh(euro, asOf, 4) && euro.value > 0 ? { source: "Yahoo euro rate", crossed: euro.value < L.euroBelow, date: euro.date,
      text: `euro $${euro.value.toFixed(3)} on ${euro.date}${euro.value < L.euroBelow ? `, below $${L.euroBelow}` : ""}` } : undefined,
    fresh(yen, asOf, 4) && yen.value > 0 ? { source: "Yahoo yen rate", crossed: yen.value > L.yenAbove, date: yen.date,
      text: `${yen.value.toFixed(1)} yen per dollar on ${yen.date}${yen.value > L.yenAbove ? `, weaker than ${L.yenAbove}` : ""}` } : undefined,
  ], `${limits.length === 1 ? "line" : "lines"}: ${limits.join(", ")}`, dollarOff);

  // Outstanding on the day: settled and not yet matured. An empty list means nothing outstanding.
  const outstanding = got.swapOperations?.filter(o => o.settlementDate <= asOf && asOf < o.maturityDate && Number.isFinite(o.amount) && o.amount > 0);
  const daily = outstanding?.reduce((sum, o) => sum + o.amount, 0), weekly = goodPoints(got.swapLines, asOf).at(-1);
  const swapLimit = L.swapLinesAboveBillions * 1000;
  const swaps = macroLine("swap-lines", "Fed swap lines", [
    outstanding && daily !== undefined ? { source: "New York Fed swap operations", crossed: daily / 1e6 > swapLimit, date: asOf,
      text: `${billions(daily / 1e6)} outstanding on ${asOf} in the New York Fed's operations${outstanding.length ? ` (${[...new Set(outstanding.map(o => o.counterparty))].join(", ")})` : ""}` } : undefined,
    fresh(weekly, asOf, 14) ? { source: "FRED", crossed: weekly.value > swapLimit, date: weekly.date, text: `${billions(weekly.value)} in the Fed's weekly report for ${weekly.date}` } : undefined,
  ], `line: above $${L.swapLinesAboveBillions} billion`, [disabled.has("swapOperations"), disabled.has("swapLines")]);

  // Wednesday levels: the latest against the one four weeks earlier (within three days either way).
  const custody = goodPoints(got.foreignTreasuries, asOf), last = custody.at(-1);
  const earlier = last && [...custody].reverse().find(p => { const d = daysBetween(p.date, last.date); return d >= 25 && d <= 31; });
  const change = last && earlier ? last.value - earlier.value : undefined;
  const foreign = macroLine("foreign-treasuries", "Foreign central banks' Treasuries at the Fed", [
    fresh(last, asOf, 14) && earlier && change !== undefined ? { crossed: change <= -L.foreignTreasuriesDropBillions * 1000, date: last.date,
      text: `${change < 0 ? "down" : "up"} ${billions(Math.abs(change))} in the four weeks to ${last.date}, to ${billions(last.value)}` } : undefined,
  ], `line: down $${L.foreignTreasuriesDropBillions} billion in four weeks`);

  // Five Tokyo trading days: the latest row against the sixth-latest.
  const jgb = goodPoints(got.japan30y, asOf), now30 = jgb.at(-1), then30 = jgb.at(-6);
  const rise = now30 && then30 ? now30.value - then30.value : undefined;
  const japan = macroLine("japan-30y", "Japanese 30-year yield", [
    fresh(now30, asOf, 7) && then30 && rise !== undefined && daysBetween(then30.date, now30.date) <= 12 ? { crossed: rise >= L.japan30yRisePoints - 1e-9, date: now30.date,
      text: `${now30.value.toFixed(2)}% on ${now30.date}, ${rise >= 0 ? "up" : "down"} ${Math.abs(rise).toFixed(2)} points in five trading days from ${then30.value.toFixed(2)}% on ${then30.date}` } : undefined,
  ], `line: up ${L.japan30yRisePoints.toFixed(2)} points in five trading days`);
  return [dollar, swaps, foreign, japan, ...liquidityWatchLines(got, asOf)];
}

/** US business days of a YYYY-MM month: weekdays outside the desk's market holiday list (weekdays only outside its years). */
function calendarBusinessDays(month: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${month}-01T00:00:00Z`); d.toISOString().slice(0, 7) === month; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10), w = d.getUTCDay();
    if (w !== 0 && w !== 6 && !US_SESSION_HOLIDAYS.has(day)) out.push(day);
  }
  return out;
}

/** The first two and last two business days of each month that `dates` (SOFR observation days, sorted) touch.
 *  A month edge the data covers (it has days before the month starts, or after it ends) comes from the data;
 *  an edge it doesn't reach yet comes from the weekday calendar with the holiday list. */
export function monthEdgeDays(dates: string[]): Set<string> {
  const out = new Set<string>();
  for (const month of new Set(dates.map(d => d.slice(0, 7)))) {
    const inMonth = dates.filter(d => d.slice(0, 7) === month), calendar = calendarBusinessDays(month);
    const start = dates[0]! < `${month}-01` ? inMonth.slice(0, 2) : calendar.slice(0, 2);
    const end = dates.at(-1)!.slice(0, 7) > month ? inMonth.slice(-2) : calendar.slice(-2);
    for (const d of [...start, ...end]) out.add(d);
  }
  return out;
}

/** The latest unbroken run of counted days with the repo rate at least `minBp` above the reserve rate;
 *  month-edge days are dropped first, so they neither count nor break a run. */
export function repoGapRun(sofr: MacroPoint[], iorb: MacroPoint[], minBp: number) {
  const gaps = repoReserveGaps(sofr, iorb), ignored = monthEdgeDays(sofr.map(p => p.date));
  const counted = gaps.filter(g => !ignored.has(g.date)), run: { date: string; bp: number }[] = [];
  for (let i = counted.length - 1; i >= 0 && counted[i]!.bp >= minBp; i--) run.unshift(counted[i]!);
  return { latest: gaps.at(-1), latestIgnored: !!gaps.at(-1) && ignored.has(gaps.at(-1)!.date), run };
}

const basisPoints = (bp: number) => bp === 0 ? "level with" : `${Math.abs(bp)} basis ${Math.abs(bp) === 1 ? "point" : "points"} ${bp >= 0 ? "above" : "below"}`;

/** Pure: the three liquidity lines (net liquidity, repo against reserve rate, bank reserves). */
function liquidityWatchLines(got: MacroWatchInputs, asOf: string): MacroLine[] {
  const L = MACRO_WATCH_LEVELS;
  const net = netLiquidityView({ balanceSheet: goodPoints(got.balanceSheet, asOf), treasuryAccount: goodPoints(got.treasuryAccount, asOf), reverseRepo: goodPoints(got.reverseRepo, asOf) });
  const netLine = macroLine("net-liquidity", "Net liquidity", [
    net.date && fresh({ date: net.date, value: 0 }, asOf, 14) && net.billionsUsd !== undefined && net.chg4w !== undefined ? { crossed: net.chg4w <= -L.netLiquidityDrop4wBillions, date: net.date,
      text: `$${net.billionsUsd.toLocaleString("en-US")} billion on ${net.date}, ${net.chg4w < 0 ? "down" : "up"} $${Math.abs(net.chg4w).toLocaleString("en-US")} billion in four weeks` } : undefined,
  ], `line: down $${L.netLiquidityDrop4wBillions} billion in four weeks`);

  const sofr = goodPoints(got.sofr, asOf), repo = repoGapRun(sofr, goodPoints(got.iorb, asOf), L.repoGapBasisPoints);
  const crossedRepo = repo.run.length >= L.repoGapBusinessDays;
  const repoLine = macroLine("repo-reserve-gap", "Repo rate against the reserve rate", [
    repo.latest && fresh({ date: repo.latest.date, value: 0 }, asOf, 5) ? { crossed: crossedRepo, date: repo.latest.date,
      text: crossedRepo
        ? `the repo rate (SOFR) was ${L.repoGapBasisPoints} or more basis points above the reserve rate on ${repo.run.length} straight business days: ${repo.run.map(g => `${g.date} (${g.bp})`).join(", ")}; month-edge days left out`
        : `repo rate ${basisPoints(repo.latest.bp)} the reserve rate on ${repo.latest.date}${repo.latestIgnored ? ", a month-edge day left out of the count" : ""}${repo.run.length ? `; ${repo.run.length} straight counted ${repo.run.length === 1 ? "day" : "days"} at ${L.repoGapBasisPoints} or more` : ""}` } : undefined,
  ], `line: ${L.repoGapBasisPoints} basis points or more on ${L.repoGapBusinessDays} straight business days, month edges left out`);

  const r = goodPoints(got.reserves, asOf).at(-1);
  const reservesLine = macroLine("reserves", "Bank reserves", [
    fresh(r, asOf, 14) ? { crossed: r.value < L.reservesBelowTrillions * 1e6, date: r.date, text: `$${(r.value / 1e6).toFixed(2)} trillion on ${r.date}` } : undefined,
  ], `line: below $${L.reservesBelowTrillions} trillion`);
  return [netLine, repoLine, reservesLine];
}

export type MacroWatchState = { version: 1; lines: Partial<Record<MacroLineId, { crossed: boolean; since?: string; told?: string }>> };
/** Pure: which crossed lines the lead has not yet heard about. A quiet line re-arms; an unavailable
 *  line keeps its last state, so a data gap never repeats or drops a notice. The caller sets `told`. */
export function macroWatchStep(lines: MacroLine[], prior: MacroWatchState, at: string): { tell: MacroLine[]; next: MacroWatchState } {
  const next: MacroWatchState = { version: 1, lines: { ...prior.lines } }, tell: MacroLine[] = [];
  for (const l of lines) {
    const was = prior.lines[l.id];
    if (l.state === "quiet") next.lines[l.id] = { crossed: false };
    else if (l.state === "crossed") {
      next.lines[l.id] = { crossed: true, since: was?.crossed ? was.since ?? at : at, ...(was?.crossed && was.told ? { told: was.told } : {}) };
      if (!next.lines[l.id]!.told) tell.push(l);
    }
  }
  return { tell, next };
}

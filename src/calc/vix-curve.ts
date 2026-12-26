// The VIX curve flag: spot VIX above the three-month VIX means near-term fear is priced above later fear. On its own
// it says little about what follows, so the desk shows it as context and a prompt for judgment, never a sell rule.
// Spot VIX against the three-month VIX stands in for the front against the second future: CBOE's terms for automated
// storage of its futures settlements were not established (the desk's own source review, src/data/sentiment.ts).
export type CurveDay = { date: string; vix: number; vix3m: number };
export type CurveState = "normal" | "flat" | "inverted";
export type FundCloses = ReadonlyMap<string, number>;

/** Within 3% of each other the curve is flat; the desk's own check of past flat days used this ratio. */
export const VIX_FLAT_FROM = 0.97;
/** A flip counts after this many closes with the VIX at or below the three-month VIX. */
export const VIX_FLIP_CALM_SESSIONS = 5;
export const VIX_RULE_FROM = "2010-01-04";
export const VIX_START_GAP = 20, VIX_START_HORIZON = 20;
export const VIX_CURVE_LABEL = "Context and a prompt for judgment, never a sell rule: an inverted curve is a warning, and the event behind it is looked for before anything is decided.";
export const VIX_CURVE_RULE = `The ratio is the VIX close over the three-month VIX close on the same date: above 1 is inverted, from ${VIX_FLAT_FROM} to 1 flat, below ${VIX_FLAT_FROM} normal. The tested rule sells at the next close after the VIX closes above the three-month VIX and buys back at the next close after it closes below, from ${VIX_RULE_FROM}, on dividend-adjusted fund closes, cash earning nothing. An inversion start is the first close above 1 after one at or below it, at most one per ${VIX_START_GAP} sessions, measured over ${VIX_START_HORIZON} sessions from the next close.`;

export const curveState = (ratio: number): CurveState => ratio > 1 ? "inverted" : ratio >= VIX_FLAT_FROM ? "flat" : "normal";
const ratioOf = (d: CurveDay) => d.vix / d.vix3m;
const round = (n: number, digits: number) => Number(n.toFixed(digits));

/** The latest close's state, the date it started and the closes spent in it. */
export function curveNow(days: CurveDay[]) {
  const last = days.at(-1);
  if (!last) return undefined;
  const state = curveState(ratioOf(last));
  let i = days.length - 1;
  while (i > 0 && curveState(ratioOf(days[i - 1]!)) === state) i--;
  let calm = 0;
  for (let j = days.length - 2; j >= 0 && ratioOf(days[j]!) <= 1; j--) calm++;
  return { date: last.date, vix: round(last.vix, 2), vix3m: round(last.vix3m, 2), ratio: round(ratioOf(last), 3), state, since: days[i]!.date, sessions: days.length - i,
    /** Closes at or below the three-month VIX just before the latest one. */
    calmBefore: calm, flip: state === "inverted" && calm >= VIX_FLIP_CALM_SESSIONS };
}

function growth(values: number[], dates: string[]) {
  const years = (Date.parse(dates.at(-1)!) - Date.parse(dates[0]!)) / (365.25 * 864e5);
  let peak = values[0]!, worst = 0;
  for (const v of values) { peak = Math.max(peak, v); worst = Math.min(worst, v / peak - 1); }
  return { perYearPct: round(((values.at(-1)! / values[0]!) ** (1 / years) - 1) * 100, 1), worstFallPct: round(worst * 100, 0) };
}

/** Holding against the rule, on the dates both curve values and the fund close exist. */
export function curveRule(days: CurveDay[], fund: FundCloses, from = VIX_RULE_FROM) {
  const rows = days.filter(d => d.date >= from && fund.has(d.date));
  if (rows.length < 2) return undefined;
  const price = rows.map(d => fund.get(d.date)!), held = [1], rule = [1];
  let inside = true, out = 0, switches = 0;
  for (let i = 1; i < rows.length; i++) {
    // The close at i-1 executes the signal seen at the close before it: a VIX close (16:15 New York) comes after the
    // fund's own close, so trading on the signal's own close would use a price nobody could still get.
    if (i >= 2) {
      const r = ratioOf(rows[i - 2]!), want: boolean = r > 1 ? false : r < 1 ? true : inside;
      if (want !== inside) switches++;
      inside = want;
    }
    held.push(price[i]! / price[0]!);
    rule.push(rule.at(-1)! * (inside ? price[i]! / price[i - 1]! : 1));
    if (!inside) out++;
  }
  const dates = rows.map(d => d.date);
  return { from: dates[0]!, through: dates.at(-1)!, hold: growth(held, dates), rule: growth(rule, dates), outPct: round(out / (rows.length - 1) * 100, 0),
    switchesPerYear: round(switches / ((Date.parse(dates.at(-1)!) - Date.parse(dates[0]!)) / (365.25 * 864e5)), 1) };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length ? (s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2) : null;
};
/** The fund's move over the sessions after each inversion start, from the next close (the first one anyone could
 * still trade, as in the rule), against every day with a full window. */
export function inversionStarts(days: CurveDay[], fund: FundCloses, horizon = VIX_START_HORIZON) {
  const rows = days.filter(d => fund.has(d.date)), price = rows.map(d => fund.get(d.date)!);
  const starts: { date: string; movePct: number | null }[] = [];
  let last = -Infinity;
  for (let i = 1; i < rows.length; i++) {
    if (!(ratioOf(rows[i]!) > 1 && ratioOf(rows[i - 1]!) <= 1 && i - last >= VIX_START_GAP)) continue;
    last = i;
    starts.push({ date: rows[i]!.date, movePct: i + 1 + horizon < rows.length ? (price[i + 1 + horizon]! / price[i + 1]! - 1) * 100 : null });
  }
  const complete = starts.flatMap(s => s.movePct === null ? [] : [s.movePct]);
  const all = price.slice(0, Math.max(0, price.length - horizon)).map((p, i) => (price[i + horizon]! / p - 1) * 100);
  const m = median(complete), b = median(all), share = (xs: number[], test: (x: number) => boolean) => xs.length ? round(xs.filter(test).length / xs.length * 100, 0) : null;
  return { from: rows[0]?.date ?? null, horizon, count: complete.length, pending: starts.length - complete.length,
    medianPct: m === null ? null : round(m, 2), allDaysMedianPct: b === null ? null : round(b, 2),
    downShare: share(complete, x => x < 0), worseThan5Pct: share(complete, x => x < -5), allDaysWorseThan5Pct: share(all, x => x < -5), starts };
}

const signed = (n: number, digits = 1) => `${n < 0 ? "−" : n > 0 ? "+" : ""}${Math.abs(n).toFixed(digits)}%`;
const pct = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}%`;
const day = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** One line for every market read: the state, its start and its measured record. */
export function vixCurveLine(now: NonNullable<ReturnType<typeof curveNow>>, rules: { name: string; rule: ReturnType<typeof curveRule> }[], starts: ReturnType<typeof inversionStarts>) {
  const where = now.state === "inverted" ? "above" : now.vix === now.vix3m ? "level with" : "below";
  const head = `VIX curve ${now.state} at the ${day(now.date)} close: VIX ${now.vix.toFixed(2)} ${where} the three-month VIX ${now.vix3m.toFixed(2)} (ratio ${now.ratio.toFixed(2)}), ${now.state} since ${day(now.since)} (${now.sessions} session${now.sessions === 1 ? "" : "s"}).`;
  const fall = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n)}%`;
  const tested = rules.flatMap(({ name, rule }) => rule ? [`${pct(rule.rule.perYearPct)} a year against ${pct(rule.hold.perYearPct)} holding the ${name} (worst fall ${fall(rule.rule.worstFallPct)} against ${fall(rule.hold.worstFallPct)})`] : []);
  const record = tested.length ? `Since ${rules.find(r => r.rule)!.rule!.from.slice(0, 4)}, selling at the next close after an inversion and buying back after it ended made ${tested.join(", and ")}.` : "";
  const after = starts.medianPct !== null && starts.allDaysMedianPct !== null
    ? `Since ${starts.from!.slice(0, 4)}, the ${starts.count} inversion starts were followed by a median S&P 500 fund move of ${signed(starts.medianPct)} over ${starts.horizon} sessions, against ${signed(starts.allDaysMedianPct)} for all days.` : "";
  return [head, VIX_CURVE_LABEL, record, after].filter(Boolean).join(" ");
}

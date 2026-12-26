import { config } from "./config";
import { barHistoryStatus, bars, nonUSHistory, type Bar } from "./data/bars";
import { US_SESSION_HOLIDAYS } from "./data/volume";
import { expiryPnl, riskBasis, STRATEGIES, type Strategy } from "./calc/options";
import { callDirection, isIntent, originOf, type FindCheckNote, type GradeBar, type Idea } from "./store";
import { wildPremium } from "./wild";
import { ownerTrade } from "./fill-evidence";
import { mixReturn, roundSensitivities, type DriverSeries, type Sensitivities } from "./calc/drivers";
import { standingPlanInstruments } from "./standing-plans";

// Hypothetical calls use prospective common closes for shares and SPY. Logged quotes remain
// references, not unmatched return bases. Conditions are full later-session observations, not
// actual fills. Checkpoints/horizon are hold-to-close returns; exit evidence never invents a stop.
// Options use their own expiry payoff, not the underlying's return. Intent and linked amendments
// stay visible but cannot inflate independent return averages.

export const CHECKPOINTS = [5, 21, 63] as const;

/** Risk-adjusted grading: a share call is also measured against the same money in its own
 * mix of the S&P 500, the tech tilt and bitcoin, so a jumpy stock gets no credit for a rising
 * market. Sensitivities come from closes before the entry only. Shown beside vsBench, never
 * replacing it. */
export type RiskMix = { series: DriverSeries;
  reading: (symbol: string, before: string) => { sensitivities: Sensitivities; explainedPct: number; days: number; twin?: boolean } | undefined };

export type Graded = Pick<Idea, "check" | "review" | "verdict" | "contrarian" | "tape"> & {
  id: string;
  symbol: string;
  action: string;
  source: string;
  origin: string;
  deskView?: Idea["deskView"];
  model?: string;
  amends?: string;
  rootId?: string;
  observationBasis?: string;
  observationDate?: string;
  observationEndDate?: string;
  plan?: { horizonDate?: string; horizon?: { date: string; pct: number; vsBenchPct: number }; exitStatus?: "observed" | "unknown" | "not_observed"; exitObservation?: { date: string; levelPct: number; openPct?: number; gapBeyond?: boolean; note: string } };
  bucket?: Idea["bucket"];
  createdAt: string;
  kind: "stock" | "option" | "intent";
  direction?: "long" | "short";
  entryPrice?: number;
  priceQuality?: Idea["priceQuality"];
  legPriceQuality?: (Idea["priceQuality"] | null)[];
  sessions: number;
  nowPct?: number;
  nowVsBenchPct?: number;
  /** The benchmark's own return from the entry observation to the latest common close; not direction-adjusted. */
  benchNowPct?: number;
  checkpoints: Record<string, { pct: number; vsBenchPct: number }>;
  missingCloseDates?: string[];
  fill?: "filled" | "pending" | "not_filled" | "unknown";
  fillDate?: string;
  entryGate?: { entryNotBefore?: string; entryCondition?: string; confirmedAt?: string; fillBy: string;
    status: "waiting_for_date" | "waiting_for_price" | "awaiting_confirmation" | "awaiting_option_prices" | "entered" | "expired" | "unknown";
    priceReachedOn?: string; enteredOn?: string; priceObservations: { date: string; close: number; beforeNotBefore: boolean }[]; note?: string };
  pendingEntry?: { condition: "pending" | "traded" | "not_filled" | "unknown"; conditionDate?: string; fillBy: string; pricedAmendment?: string; expiry?: string; referenceLegs?: Idea["legs"]; note: string };
  option?: {
    expiry: string;
    status: "open" | "settled" | "unavailable";
    returnOnRiskPct?: number;
    underlyingPct?: number;
    settledOn?: string;
    premiumUsd?: number;
    payoffUsd?: number;
    /** What the number measures when it isn't the whole position (a covered call's call leg). */
    measures?: string;
    /** A leg was priced from a model, not a quote: shown, but left out of the averages. */
    modelPriced?: boolean;
    note?: string;
  };
  /** Direction-adjusted return minus the call's own three-driver mix, in points. */
  riskAdj?: { sensitivities: Sensitivities; explainedPct: number; fitDays: number; twin?: boolean; nowPct?: number; horizonPct?: number; checkpoints: Record<string, number> };
  /** Direction/date-window candidate only; date-only trades do not establish causality. */
  acted?: "candidate_match" | "no";
  ungraded?: string;
};

const r1 = (x: number) => Math.round(x * 10) / 10;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
/** The US session date of a timestamp: an idea logged at 9 pm New York belongs to that day, not the next UTC one. */
export const nyDate = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

function closeAt(b: Bar[], date: string): { i: number; close: number } | undefined {
  for (let i = b.length - 1; i >= 0; i--) if (b[i]!.date <= date) return { i, close: b[i]!.close };
  return undefined;
}

export const isOptionIdea = (i: Pick<Idea, "action" | "legs">) =>
  !!i.legs?.length || STRATEGIES.includes(i.action as Strategy) || /(^|[\s_-])(calls?|puts?)($|[\s_-])/i.test(i.action);

/** Inclusive range intersection. A close is observed too; absent extremes never become fills. */
function conditionTrades(bar: Bar, min?: number, max?: number): boolean | undefined {
  if (min === undefined && max === undefined) return Number.isFinite(bar.close) && bar.close > 0 ? true : undefined;
  if (min !== undefined && max !== undefined) {
    if (bar.close >= min && bar.close <= max) return true;
    if (bar.high !== undefined && bar.high < min || bar.low !== undefined && bar.low > max) return false;
    if (bar.low === undefined || bar.high === undefined) return undefined;
    return bar.low <= max && bar.high >= min;
  }
  const extreme = max !== undefined ? bar.low : bar.high;
  return extreme === undefined ? undefined : max !== undefined ? extreme <= max : extreme >= min!;
}

/** `ownerFillRequired` is for score paths that have just reconciled `ownerFill` from saved fills.
 * Other views keep the price path: a stored `ownerFill` is a log-time snapshot and goes stale. */
export function grade(idea: Idea, getBars: (symbol: string) => Bar[] = bars, riskMix?: RiskMix, opts: { ownerFillRequired?: boolean; recordHorizon?: boolean } = {}): Graded {
  const rejectedDates = (symbol: string, rows: Bar[]) => [...new Set([
    ...rows.flatMap(b => (b as GradeBar).rejectedCloseDates ?? []),
    ...(getBars === bars ? barHistoryStatus(symbol).incompleteDates : []),
  ])];
  // Config accepts any listing and stores no venue. Only these known US comparators
  // justify the published US calendar; other benchmarks need actual complete bars.
  const usBenchmark = ["SPY", "QQQ", "DIA", "IWM", "RSP", "VTI", "VOO", "IVV"].includes(config().benchmark.toUpperCase());
  const calendarStatus = (date: string): "open" | "closed" | "unknown" => {
    if (!usBenchmark) return "unknown";
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) return "closed";
    if (date < "2026-01-01" || date > "2028-12-31") return "unknown";
    return US_SESSION_HOLIDAYS.has(date) ? "closed" : "open";
  };
  const sessionDates = (symbol: string, rows: Bar[]) => [...new Set([...rows.map(b => b.date),
    ...rejectedDates(symbol, rows).filter(date => calendarStatus(date) === "open"),
  ])].sort();
  const origin = originOf(idea);
  const direction = callDirection(idea);
  const base: Graded = {
    id: idea.id,
    symbol: idea.symbol,
    action: idea.action,
    source: idea.source,
    origin,
    model: idea.model ?? "unknown",
    ...(idea.check !== undefined ? { check: idea.check } : {}),
    ...(idea.review !== undefined ? { review: idea.review } : {}),
    ...(idea.verdict !== undefined ? { verdict: idea.verdict } : {}),
    ...(idea.contrarian !== undefined ? { contrarian: idea.contrarian } : {}),
    ...(idea.tape !== undefined ? { tape: idea.tape } : {}),
    ...(idea.amends ? { amends: idea.amends, rootId: idea.rootId } : {}),
    deskView: idea.deskView ?? (origin === "desk" ? "act" : undefined),
    ...(idea.bucket ? { bucket: idea.bucket } : {}),
    createdAt: idea.createdAt,
    kind: isIntent(idea) || idea.marketWatch ? "intent" : isOptionIdea(idea) ? "option" : "stock",
    ...(direction ? { direction } : {}),
    entryPrice: idea.entryPrice,
    ...(idea.priceQuality ? { priceQuality: idea.priceQuality } : {}),
    ...(idea.legs?.some((l) => l.priceQuality) ? { legPriceQuality: idea.legs.map((l) => l.priceQuality ?? null) } : {}),
    sessions: 0,
    checkpoints: {},
  };
  if (opts.ownerFillRequired && ownerTrade(idea) && idea.ownerFill?.state !== "seen") return { ...base, ungraded: `Owner trade fill ${idea.ownerFill?.state ?? "unknown"}; excluded from returns until a matching execution is seen.` };
  if (idea.entryNotBefore || idea.entryCondition) {
    const day = nyDate(idea.createdAt), today = nyDate(new Date().toISOString()), by = idea.fillBy ?? addDays(day, 10);
    const notBefore = idea.entryNotBefore ?? day;
    const confirmedDay = idea.entryConditionConfirmedAt ? nyDate(idea.entryConditionConfirmedAt) : undefined;
    const stock = getBars(idea.symbol), byDate = new Map(stock.map(b => [b.date, b]));
    const dates = [...new Set([...sessionDates(config().benchmark, getBars(config().benchmark)), ...stock.map(b => b.date)])]
      .sort().filter(d => d > day && d <= by && d <= today);
    const observations: NonNullable<Graded["entryGate"]>["priceObservations"] = [];
    let entered: string | undefined, priceReachedOn: string | undefined, missing = false;
    const conditional = idea.entryMin !== undefined || idea.entryMax !== undefined;
    if (!conditional && base.kind === "option" && (!idea.entryCondition || confirmedDay)) entered = nyDate(idea.createdAt);
    for (const date of dates) {
      const bar = byDate.get(date), hit = bar ? conditionTrades(bar, idea.entryMin, idea.entryMax) : undefined;
      if (hit) observations.push({ date, close: bar!.close, beforeNotBefore: date < notBefore });
      if (date < notBefore) continue;
      if (hit && !priceReachedOn) priceReachedOn = date;
      if (idea.entryCondition && (!confirmedDay || date <= confirmedDay)) continue;
      if (hit === undefined) { missing = true; continue; }
      if (hit && !entered && !missing) entered = date;
    }
    const status: NonNullable<Graded["entryGate"]>["status"] = entered ? "entered" : missing && (!idea.entryCondition || confirmedDay) ? "unknown" : today > by ? "expired"
      : today < notBefore ? "waiting_for_date" : idea.entryCondition && !confirmedDay && priceReachedOn ? "awaiting_confirmation"
      : missing && (!idea.entryCondition || confirmedDay) ? "unknown" : "waiting_for_price";
    base.entryGate = { ...(idea.entryNotBefore ? { entryNotBefore: idea.entryNotBefore } : {}), ...(idea.entryCondition ? { entryCondition: idea.entryCondition } : {}),
      ...(idea.entryConditionConfirmedAt ? { confirmedAt: idea.entryConditionConfirmedAt } : {}), fillBy: by, status, priceReachedOn, ...(entered ? { enteredOn: entered } : {}), priceObservations: observations,
      ...(status === "awaiting_confirmation" ? { note: "Price reached, condition awaiting confirmation." } : {}) };
    if (status !== "entered") return { ...base, fill: status === "expired" ? "not_filled" : status === "unknown" ? "unknown" : "pending",
      ...(base.kind === "option" ? { pendingEntry: { condition: status === "expired" ? "not_filled" as const : status === "unknown" ? "unknown" as const : "pending" as const,
        conditionDate: priceReachedOn, fillBy: by, expiry: idea.expiry, referenceLegs: idea.legs,
        note: "Results-gated option reference legs earn no return. Confirm any non-price condition by amendment and supply freshly priced legs after an eligible price." } } : {}) };
  }
  if (base.kind === "option" && (idea.pendingEntry || idea.entryMax !== undefined || idea.entryMin !== undefined)) {
    const day = nyDate(idea.createdAt), by = idea.fillBy ?? addDays(day, 10);
    const stock = new Map(getBars(idea.symbol).map((b) => [b.date, b]));
    const sessions = [...new Set([...sessionDates(config().benchmark, getBars(config().benchmark)), ...stock.keys()])]
      .sort().filter(date => date > day && (!base.entryGate || ((!idea.entryNotBefore || date >= idea.entryNotBefore) && (!idea.entryConditionConfirmedAt || date > nyDate(idea.entryConditionConfirmedAt))))).map(date => ({ date }));
    let condition: NonNullable<Graded["pendingEntry"]>["condition"] = "pending", conditionDate: string | undefined;
    if (!sessions.length) condition = "unknown";
    for (const session of sessions) {
      if (session.date > by) break;
      const bar = stock.get(session.date);
      const hit = bar ? conditionTrades(bar, idea.entryMin, idea.entryMax) : undefined;
      if (hit === undefined) { condition = "unknown"; break; }
      if (hit) { condition = "traded"; conditionDate = session.date; break; }
    }
    if (condition === "pending" && sessions.at(-1)!.date >= by) condition = "not_filled";
    if (base.entryGate) base.entryGate = { ...base.entryGate, status: "awaiting_option_prices", note: "Price reached; awaiting freshly priced option amendment." };
    return { ...base, fill: condition === "not_filled" ? "not_filled" : "pending",
      pendingEntry: { condition, conditionDate, fillBy: by, expiry: idea.expiry, referenceLegs: idea.legs,
        note: "Pending option entry: these legs were priced before the underlying trigger and never earn a return. After the condition trades, log newly priced legs with amends and omit the condition; that amendment is graded." } };
  }
  if (base.kind === "option") {
    const badQuality = [idea.priceQuality, ...(idea.legs?.map((l) => l.priceQuality) ?? [])].find((q) => q === "crossed" || q === "invalid" || q === "stale");
    if (badQuality) return { ...base, ungraded: `option price basis ${badQuality}; excluded from return averages` };
  }
  const b = getBars(idea.symbol);
  if (!b.length) return { ...base, ungraded: "no local bars" };
  const unitConflict = base.kind === "option" ? (b as GradeBar[]).find(b => b.optionSettlementUnavailable)?.optionSettlementUnavailable : undefined;
  if (unitConflict) return { ...base, ungraded: unitConflict, option: { expiry: idea.expiry ?? "", status: "unavailable", note: unitConflict } };
  const sign = direction === "short" ? -1 : 1;
  const last = b.at(-1)!;

  if (base.kind === "option") {
    if (!idea.entryDate || !idea.entryPrice) return { ...base, ungraded: "no entry price (no local bars when logged)" };
    const logged = closeAt(b, idea.entryDate);
    if (!logged) return { ...base, ungraded: "no retained entry observations for this option" };
    const underlyingPct = r1(sign * (last.close / idea.entryPrice - 1) * 100);
    if (!idea.legs?.length || !idea.expiry) return { ...base, sessions: b.length - 1 - logged.i, ungraded: "option idea logged without legs and expiry; the stock's move is not the option's result", option: { expiry: idea.expiry ?? "", status: "open", underlyingPct } };
    const labels = {
      ...(/covered/i.test(idea.action) ? { measures: "the call sold against shares already held, versus just holding them; the shares' own move is not included" } : {}),
      ...(idea.legs.some((l) => l.priceSource === "model") ? { modelPriced: true } : {}),
    };
    if (last.date < idea.expiry) return { ...base, sessions: b.length - 1 - logged.i, option: { expiry: idea.expiry, status: "open", underlyingPct, ...labels } };
    const benchmark = getBars(config().benchmark);
    const observedExpiry = benchmark.some(x => x.date === idea.expiry);
    const expiryCalendar = observedExpiry ? "open" : calendarStatus(idea.expiry);
    const rejectedExpiry = rejectedDates(idea.symbol, b).includes(idea.expiry) || rejectedDates(config().benchmark, benchmark).includes(idea.expiry);
    // A rejected placeholder on a known closure does not block the prior verified close.
    // An unknown venue/calendar cannot certify either a trading session or a closure.
    if (rejectedExpiry && expiryCalendar === "unknown" && !b.some(x => x.date === idea.expiry)) {
      const reason = `expiry calendar unavailable for benchmark ${config().benchmark}; rejected observations do not verify a ${idea.symbol} settlement price on ${idea.expiry}`;
      return { ...base, ungraded: reason, option: { expiry: idea.expiry, status: "unavailable", note: reason, ...labels } };
    }
    if (rejectedDates(idea.symbol, b).includes(idea.expiry) && expiryCalendar !== "closed") {
      const reason = `no verified ${idea.symbol} close on the explicitly rejected expiry session ${idea.expiry}; not settled on an older price`;
      return { ...base, ungraded: reason, option: { expiry: idea.expiry, status: "unavailable", note: reason, ...labels } };
    }
    const settle = closeAt(b, idea.expiry);
    if (idea.bucket === "wild" && !b.some(x => x.date === idea.expiry)) return { ...base, ungraded: `no ${idea.symbol} close on the expiry date ${idea.expiry}; wild ticket not settled on an older price`, option: { expiry: idea.expiry, status: "unavailable", ...labels } };
    if (!settle || settle.i < logged.i) return { ...base, ungraded: "no underlying price between logging and expiry", option: { expiry: idea.expiry, status: "open", ...labels } };
    const settledOn = b[settle.i]!.date;
    // Only eligible rejected dates supplement observed benchmark sessions.
    if (settledOn !== idea.expiry && sessionDates(config().benchmark, benchmark).includes(idea.expiry)) {
      return { ...base, ungraded: `no ${idea.symbol} close on the expiry date ${idea.expiry}; not settled on an older price`, option: { expiry: idea.expiry, status: "open", ...labels } };
    }
    const weekday = new Date(`${idea.expiry}T00:00:00Z`).getUTCDay();
    const pnl = expiryPnl(idea.legs, settle.close);
    return {
      ...base,
      sessions: settle.i - logged.i,
      option: {
        expiry: idea.expiry,
        status: "settled",
        returnOnRiskPct: r1((pnl / riskBasis(idea.legs, idea.entryPrice)) * 100),
        settledOn,
        ...(idea.bucket === "wild" ? { premiumUsd: wildPremium(idea), payoffUsd: Math.max(0, (pnl + idea.legs[0]!.price) * 100 * (idea.contracts ?? 1)) } : {}),
        ...labels,
        ...(settledOn !== idea.expiry && weekday >= 1 && weekday <= 5 ? { note: `no bar on the expiry date; settled on the ${settledOn} close` } : {}),
      },
    };
  }

  const bench = getBars(config().benchmark);
  const day = nyDate(idea.createdAt);
  const calendar = sessionDates(config().benchmark, bench);
  const benchmarkByDate = new Map(bench.map(b => [b.date, b]));
  const priorSession = calendar.filter(date => date < day).at(-1);
  if (!idea.observationBasis && priorSession && idea.entryDate && idea.entryDate < priorSession) {
    return { ...base, ungraded: `entry dated ${idea.entryDate}, before ${priorSession}, the last session before the idea was logged (its bars lagged): no return from before the idea is credited` };
  }
  // A legacy quote has no contemporaneous comparator. Rebase BOTH sides prospectively too.
  base.observationBasis = "first common close on a New York date after logging; conditional entries use the close of the first later session that meets the level";
  if (!bench.length) return { ...base, ungraded: "no benchmark bars" };
  if (bench[0]!.date > day) return { ...base, ungraded: "entry observations have rolled off and were not retained; no replacement entry inferred" };
  const eligible = (date: string) => date > day && (!idea.entryNotBefore || date >= idea.entryNotBefore)
    && (!idea.entryConditionConfirmedAt || date > nyDate(idea.entryConditionConfirmedAt));
  const first = calendar.filter(eligible).map(date => ({ date }))[0];
  if (!first) return { ...base, ungraded: "waiting for the first common close after logging" };
  if (!b.some((x) => x.date === first.date)) return { ...base, ungraded: `no ${idea.symbol} close on the first benchmark observation ${first.date}` };
  // Session dates define the clock independently of prices. A valid underlying bar also
  // proves a session, so missing benchmark prices cannot suppress established stock exits.
  const common = [...new Set([...calendar, ...b.map(x => x.date)])].sort()
    .filter(date => date >= first.date && date <= last.date).map(date => ({ date }));
  const byDate = new Map(b.map((x) => [x.date, x]));
  const missingCloseDates = common.filter((x) => !byDate.has(x.date)).map((x) => x.date);
  let start = 0;
  let fill: Graded["fill"];
  const below = idea.entryMax;
  const above = idea.entryMin;
  if (below !== undefined || above !== undefined) {
    const by = idea.fillBy ?? addDays(day, 10);
    // No same-day high/low can fill a call retrospectively.
    start = -1;
    for (let j = 0; j < common.length; j++) {
      const date = common[j]!.date;
      if (date > by) break;
      const bar = byDate.get(date);
      if (!bar) return { ...base, fill: "unknown", ungraded: `entry condition unknown: missing bar on ${date}` };
      const hit = conditionTrades(bar, above, below);
      if (hit === undefined) return { ...base, fill: "unknown", ungraded: `entry condition unknown: missing ${below !== undefined && above !== undefined ? "high/low" : below !== undefined ? "low" : "high"} on ${bar.date}` };
      if (hit) { start = j; break; }
    }
    if (start < 0) return { ...base, fill: common.at(-1)!.date >= by ? "not_filled" : "pending" };
    fill = "filled";
  }
  const entryBar = byDate.get(common[start]!.date)!;
  const entry = entryBar.close;
  const benchmarkEntry = benchmarkByDate.get(entryBar.date);
  if (!benchmarkEntry) return { ...base, ungraded: `no benchmark close on the entry observation ${entryBar.date}` };
  const benchStart = benchmarkEntry.close;
  const signed = (close: number, benchClose: number) => {
    const own = (close / entry - 1) * 100;
    const mkt = (benchClose / benchStart - 1) * 100;
    return { pct: r1(sign * own), vsBenchPct: r1(sign * (own - mkt)) };
  };
  // Legacy calls can lack a horizon. Keep their existing return diagnostics;
  // voice scoring waits for 20 observed sessions rather than inventing a date.
  const horizonDate = Number.isFinite(idea.horizonDays) && idea.horizonDays > 0 ? addDays(day, idea.horizonDays) : undefined;
  const out: Graded = { ...base, entryPrice: entry, observationDate: entryBar.date, sessions: common.length - 1 - start,
    ...(fill ? { fill, fillDate: entryBar.date } : {}), ...(missingCloseDates.length ? { missingCloseDates } : {}), checkpoints: {}, plan: { ...(horizonDate ? { horizonDate } : {}) } };
  const latest = common.at(-1)!;
  out.observationEndDate = latest.date;
  const latestStock = byDate.get(latest.date);
  const latestBenchmark = benchmarkByDate.get(latest.date);
  if (latestStock && latestBenchmark) {
    const now = signed(latestStock.close, latestBenchmark.close);
    out.nowPct = now.pct;
    out.nowVsBenchPct = now.vsBenchPct;
    out.benchNowPct = r1((latestBenchmark.close / benchStart - 1) * 100);
  } else if (latestStock) {
    out.nowPct = r1(sign * (latestStock.close / entry - 1) * 100);
    out.ungraded = `no benchmark close at the current stock endpoint ${latest.date}`;
  } else out.ungraded = `no stock close at the current benchmark endpoint ${latest.date}`;
  for (const n of CHECKPOINTS) {
    const at = common[start + n];
    const stock = at ? byDate.get(at.date) : undefined;
    const benchmark = at ? benchmarkByDate.get(at.date) : undefined;
    if (at && stock && benchmark) out.checkpoints[`${n}d`] = signed(stock.close, benchmark.close);
  }
  const horizon = horizonDate ? common.slice(start).find((x) => x.date >= horizonDate)
    : opts.recordHorizon ? common[start + 20] : undefined;
  const horizonStock = horizon ? byDate.get(horizon.date) : undefined;
  const horizonBenchmark = horizon ? benchmarkByDate.get(horizon.date) : undefined;
  if (horizon && horizonStock && horizonBenchmark) out.plan!.horizon = { date: horizon.date, ...signed(horizonStock.close, horizonBenchmark.close) };
  // Dollar drivers cannot grade local-currency moves without matching FX evidence.
  const reading = nonUSHistory(b) || config().drivers?.nonDollarTwins?.includes(idea.symbol.toUpperCase())
    ? undefined : riskMix?.reading(idea.symbol, entryBar.date);
  if (riskMix && reading) {
    const vsMix = (date: string, close: number) => {
      const mix = mixReturn(reading.sensitivities, riskMix.series, entryBar.date, date);
      // "|| 0" turns a rounded -0 into 0, so a call that only matched its mix never reads "-0".
      return mix === undefined ? undefined : r1(sign * (close / entry - 1 - mix) * 100) || 0;
    };
    const adj: NonNullable<Graded["riskAdj"]> = { sensitivities: roundSensitivities(reading.sensitivities), explainedPct: reading.explainedPct,
      fitDays: reading.days, ...(reading.twin ? { twin: true } : {}), checkpoints: {} };
    const now = latestStock && out.nowVsBenchPct !== undefined ? vsMix(latest.date, latestStock.close) : undefined;
    if (now !== undefined) adj.nowPct = now;
    for (const n of CHECKPOINTS) {
      const at = common[start + n], stock = at ? byDate.get(at.date) : undefined;
      const v = at && stock && out.checkpoints[`${n}d`] ? vsMix(at.date, stock.close) : undefined;
      if (v !== undefined) adj.checkpoints[`${n}d`] = v;
    }
    const h = out.plan!.horizon && horizonStock ? vsMix(out.plan!.horizon.date, horizonStock.close) : undefined;
    if (h !== undefined) adj.horizonPct = h;
    out.riskAdj = adj;
  }
  if (idea.exitPrice !== undefined) {
    out.plan!.exitStatus = "not_observed";
    const exitThrough = horizon?.date ?? horizonDate;
    for (const session of common.slice(start + 1)) {
      if (exitThrough && session.date > exitThrough || idea.exitUntil && session.date > idea.exitUntil) break;
      const exit = byDate.get(session.date);
      if (!exit) { out.plan!.exitStatus = "unknown"; break; }
      const extreme = idea.exitBasis === "close" ? exit.close : sign > 0 ? exit.low : exit.high;
      if (extreme === undefined) { out.plan!.exitStatus = "unknown"; break; }
      if (idea.exitBasis === "close" ? (sign > 0 ? extreme >= idea.exitPrice : extreme <= idea.exitPrice) : (sign > 0 ? extreme > idea.exitPrice : extreme < idea.exitPrice)) continue;
      out.plan!.exitStatus = "observed";
      out.plan!.exitObservation = {
        date: exit.date, levelPct: r1(sign * (idea.exitPrice / entry - 1) * 100),
        ...(exit.open !== undefined ? { openPct: r1(sign * (exit.open / entry - 1) * 100),
          gapBeyond: sign > 0 ? exit.open < idea.exitPrice : exit.open > idea.exitPrice } : {}),
        note: "Daily-bar evidence only; no executed exit or intraday sequence inferred. Returns remain hold-to-close diagnostics.",
      };
      break;
    }
  }
  return out;
}

/** A freshly priced option amendment represents its pending proposal in averages once. */
export function resolvePendingEntries(gs: Graded[]): Graded[] {
  return gs.map((g) => {
    if (!g.pendingEntry) return g;
    const priced = gs.find((a) => ((a.rootId ?? a.amends) === g.id || a.amends === g.id) && a.kind === "option" && !a.pendingEntry);
    return priced ? { ...g, ...(g.entryGate ? { entryGate: { ...g.entryGate, status: "entered" as const, enteredOn: priced.entryGate?.enteredOn } } : {}), pendingEntry: { ...g.pendingEntry, ...(g.entryGate ? { condition: "traded" as const, conditionDate: priced.entryGate?.enteredOn ?? g.pendingEntry.conditionDate } : {}), pricedAmendment: priced.id } } : g;
  });
}

/** avgVsMixPct and beatMixPct grade the same calls against each one's own three-driver mix;
 * mixN counts the calls that have that reading (a year of history before entry). */
type Stat = { n: number; avgPct: number; avgVsBenchPct: number; beatBenchPct: number; mixN?: number; avgVsMixPct?: number; beatMixPct?: number };
export type ScoreRow = {
  ideas: number;
  now?: Stat;
  d5?: Stat;
  d21?: Stat;
  d63?: Stat;
  options?: { settled: number; open: number; modelPricedExcluded?: number; avgReturnOnRiskPct?: number; winRatePct?: number };
  intents?: number;
  linkedCalls?: number;
  notFilled?: number;
  pendingFill?: number;
  unknownFill?: number;
  /** Shown but not graded (e.g. an option without legs, or an entry that predates the idea). */
  ungraded?: number;
};

function stat(xs: { pct: number; vsBenchPct: number; vsMixPct?: number }[]): Stat | undefined {
  if (!xs.length) return undefined;
  const mix = xs.flatMap(x => x.vsMixPct !== undefined ? [x.vsMixPct] : []);
  return {
    n: xs.length,
    avgPct: r1(xs.reduce((a, x) => a + x.pct, 0) / xs.length),
    avgVsBenchPct: r1(xs.reduce((a, x) => a + x.vsBenchPct, 0) / xs.length),
    beatBenchPct: Math.round((xs.filter((x) => x.vsBenchPct > 0).length / xs.length) * 100),
    ...(mix.length ? { mixN: mix.length, avgVsMixPct: r1(mix.reduce((a, x) => a + x, 0) / mix.length),
      beatMixPct: Math.round(mix.filter(x => x > 0).length / mix.length * 100) } : {}),
  };
}

const isIndependent = (g: Graded, activations: Set<string>) => !g.amends || activations.has(g.id);
const isFilledShare = (g: Graded) => g.kind === "stock" && g.fill !== "pending" && g.fill !== "not_filled" && g.fill !== "unknown";
/** The calls a row's `now` record averages; byOrigin's market split reads the same ones. */
const isGradedNow = (g: Graded) => isFilledShare(g) && g.sessions > 0 && g.nowPct !== undefined && g.nowVsBenchPct !== undefined;

function row(gs: Graded[], activations: Set<string>, resolved: Set<string>): ScoreRow {
  const independent = gs.filter((g) => isIndependent(g, activations));
  const shares = independent.filter(isFilledShare);
  const linked = gs.filter((g) => g.amends).length;
  const out: ScoreRow = { ideas: gs.length, ...(linked ? { linkedCalls: linked } : {}) };
  const now = stat(shares.filter(isGradedNow).map((g) => ({ pct: g.nowPct!, vsBenchPct: g.nowVsBenchPct!, vsMixPct: g.riskAdj?.nowPct })));
  if (now) out.now = now;
  for (const n of CHECKPOINTS) {
    const s = stat(shares.flatMap((g) => (g.checkpoints[`${n}d`] ? [{ ...g.checkpoints[`${n}d`]!, vsMixPct: g.riskAdj?.checkpoints[`${n}d`] }] : [])));
    if (s) out[`d${n}` as "d5" | "d21" | "d63"] = s;
  }
  const opts = independent.filter((g) => g.kind === "option" && g.option && !g.ungraded);
  const settledAll = opts.filter((g) => g.option!.status === "settled");
  const settled = settledAll.filter((g) => !g.option!.modelPriced).map((g) => g.option!.returnOnRiskPct!);
  if (opts.length) {
    out.options = {
      settled: settled.length,
      open: opts.length - settledAll.length,
      ...(settledAll.length > settled.length ? { modelPricedExcluded: settledAll.length - settled.length } : {}),
      ...(settled.length ? { avgReturnOnRiskPct: r1(settled.reduce((a, x) => a + x, 0) / settled.length), winRatePct: Math.round((settled.filter((x) => x > 0).length / settled.length) * 100) } : {}),
    };
  }
  const intents = gs.filter((g) => g.kind === "intent").length;
  if (intents) out.intents = intents;
  const notFilled = gs.filter((g) => g.fill === "not_filled").length;
  const pending = gs.filter((g) => g.fill === "pending" && !resolved.has(g.id)).length;
  if (notFilled) out.notFilled = notFilled;
  if (pending) out.pendingFill = pending;
  const unknown = gs.filter((g) => g.fill === "unknown").length;
  if (unknown) out.unknownFill = unknown;
  const ungraded = gs.filter((g) => g.ungraded).length;
  if (ungraded) out.ungraded = ungraded;
  return out;
}

function groups(gs: Graded[], key: (g: Graded) => string | undefined): [string, Graded[]][] {
  const m = new Map<string, Graded[]>();
  for (const g of gs) {
    const k = key(g);
    if (k) m.set(k, [...(m.get(k) ?? []), g]);
  }
  return [...m].sort((a, b) => b[1].length - a[1].length);
}

function groupBy(gs: Graded[], key: (g: Graded) => string | undefined, activations: Set<string>, resolved: Set<string>): Record<string, ScoreRow> {
  return Object.fromEntries(groups(gs, key).map(([k, v]) => [k, row(v, activations, resolved)]));
}

export type OriginMarket = {
  calls: { from: string; to: string };
  benchmark: { symbol: string; from: string; to: string; pct: number } | { symbol: string; unavailable: string };
  lean: { long: number; short: number; net: "long" | "short" | "even" };
  graded: { n: number; marketUp: number; marketDown: number; marketFlat: number };
  oneMarketDirection?: "rising" | "falling";
  mostlyMarketDirection?: "rising" | "falling";
  label?: "one market direction only" | `mostly one market direction (${number} of ${number})`;
};
export type OriginRow = ScoreRow & { market?: OriginMarket };

/** The market a poster's record was earned in: a record built only while the benchmark fell
 * cannot tell a good bear from a falling tape. At 90% or more one way (a desk record built almost
 * entirely in a falling market reads the same) the softer "mostly" label applies, so the desk's
 * and the owner's rows carry the same caveat as a poster's. */
function originMarket(gs: Graded[], activations: Set<string>, benchmark: () => { symbol: string; bars: Bar[] }): OriginMarket | undefined {
  const calls = gs.filter(g => isIndependent(g, activations) && g.kind !== "intent" && g.direction);
  const dates = calls.map(g => nyDate(g.createdAt)).sort();
  if (!dates.length) return undefined;
  const from = dates[0]!, to = dates.at(-1)!;
  const { symbol, bars: rows } = benchmark();
  const start = closeAt(rows, addDays(from, -1)), end = closeAt(rows, to);
  const long = calls.filter(g => g.direction === "long").length, short = calls.length - long;
  const graded = gs.filter(g => isIndependent(g, activations) && isGradedNow(g));
  const marketUp = graded.filter(g => g.benchNowPct! > 0).length, marketDown = graded.filter(g => g.benchNowPct! < 0).length;
  const n = graded.length, [way, k] = marketUp >= marketDown ? ["rising" as const, marketUp] : ["falling" as const, marketDown];
  // Integer test for k / n >= 90%, so no float rounding decides a label.
  const direction = !n ? {} : k === n ? { oneMarketDirection: way, label: "one market direction only" as const }
    : k * 10 >= n * 9 ? { mostlyMarketDirection: way, label: `mostly one market direction (${k} of ${n})` as const } : {};
  return {
    calls: { from, to },
    benchmark: !start ? { symbol, unavailable: `no ${symbol} close before ${from}` }
      : !end ? { symbol, unavailable: `no ${symbol} close on or before ${to}` }
      : { symbol, from: rows[start.i]!.date, to: rows[end.i]!.date, pct: r1((end.close / start.close - 1) * 100) },
    lean: { long, short, net: long > short ? "long" : short > long ? "short" : "even" },
    graded: { n: graded.length, marketUp, marketDown, marketFlat: graded.length - marketUp - marketDown },
    ...direction,
  };
}

/** Inclusive New York call-date window, the same one byTape and the trading mirror use. */
const inPeriod = (day: string, period: "30d" | "90d" | "all", today: string) =>
  day <= today && (period === "all" || day >= addDays(today, period === "30d" ? -29 : -89));

/** The desk's call categories, shared by refusals and reversals. A desk view of skip or
 * wait on a buy-like call is the refusal it reads as, whatever the logged action says. */
export type CallKind = "dont_buy" | "buy_when" | "hold" | "withdrawn" | "buy" | "add" | "options_long" | "sell" | "trim" | "sell_when" | "options_bear" | "other";
const BUY_LIKE = new Set(["buy", "add", "long_call", "call_debit_spread", "short_put", "put_credit_spread", "risk_reversal", "buy-when"]);
const SELL_LIKE = new Set(["sell", "trim", "short", "long_put", "put_debit_spread", "bear_call_spread", "call_credit_spread", "covered_call"]);
export function callKind(i: Pick<Idea, "action" | "deskView" | "entryCondition">): CallKind {
  const a = i.action.trim().toLowerCase(), view = i.deskView;
  if (/^(?:don'?t[ _-]buy|skip|avoid|withdraw)\b/.test(a)) return "dont_buy";
  if (/^(?:wait|watch|buy-when)\b/.test(a)) return "buy_when";
  if (a.startsWith("hold")) return "hold";
  if (["withdrawn", "proposal_withdrawn", "decision_superseded"].includes(a)) return "withdrawn";
  if (BUY_LIKE.has(a)) {
    if (view === "skip") return "dont_buy";
    if (view === "wait" || a === "buy" && i.entryCondition) return "buy_when";
    return a === "add" ? "add" : a === "buy" ? "buy" : "options_long";
  }
  if (SELL_LIKE.has(a)) {
    if (view === "skip") return "hold";
    if (view === "wait") return "sell_when";
    return a === "sell" || a === "trim" ? a : "options_bear";
  }
  return "other";
}
/** The desk's own call: its research, a persona, or no recorded origin. Never the owner's or a poster's. */
export const isDeskCall = (i: Pick<Idea, "origin">) => ["desk", "persona"].includes(originOf(i).replace(/:.*/, ""));

export const RECORD_KINDS = ["buy_add", "sell_trim", "keep", "dont_buy", "buy_when", "hedge", "deploy"] as const;
export type RecordKind = typeof RECORD_KINDS[number];
export type HorizonBand = "weeks" | "months" | "years" | "none";
export const horizonBand = (days?: number): HorizonBand => !Number.isFinite(days) || days! <= 0 ? "none"
  : days! <= 45 ? "weeks" : days! <= 365 ? "months" : "years";

// Fund identities, not portfolio holdings. Additional broad-fund instruments come
// from the private standing-plan reader at run time.
const RECORD_FUNDS = {
  deploy: ["SPY", "VOO", "IVV", "QQQ", "QQQM", "VTI"],
  broad: ["DIA", "IWM", "RSP", "VT", "ACWI", "EFA", "EEM"],
  sector: ["XLB", "XLC", "XLE", "XLF", "XLI", "XLK", "XLP", "XLRE", "XLU", "XLV", "XLY", "SMH", "SOXX", "XBI", "IBB", "KRE", "KBE", "XRT", "XHB", "ITB", "IYR", "VNQ", "IGV"],
  inverse: ["SH", "SDS", "SPXU", "PSQ", "QID", "SQQQ", "RWM", "TWM", "TZA", "SRTY", "DOG", "DXD", "SDOW", "TECS", "SOXS", "FAZ", "LABD", "ERY"],
  volatility: ["VIX", "VXX", "VIXY", "UVXY", "UVIX", "TVIX"],
};
const deploymentFunds = () => new Set([...RECORD_FUNDS.deploy, ...RECORD_FUNDS.broad, ...standingPlanInstruments().map(i => i.symbol.toUpperCase())]);
/** Index and bitcoin funds the money can simply be put into, the installation's own euro twins and
 * standing-plan funds included. Saved positions and calls mark none of them as a fund. A background
 * run passes the live data folder, since its draft folder holds no standing plans. */
export const indexFund = (symbol: string, dataDir?: string) => {
  const s = symbol.trim().toUpperCase();
  return [...RECORD_FUNDS.deploy, ...RECORD_FUNDS.broad, "BTC", "IBIT"].includes(s) || !!config().drivers?.instrumentFactors?.[s]
    || standingPlanInstruments(dataDir).some(i => i.symbol.toUpperCase() === s);
};
/** Any known fund, so also the sector, inverse and volatility ones: no single company's results test it. */
export const knownFund = (symbol: string, dataDir?: string) =>
  Object.values(RECORD_FUNDS).some(list => list.includes(symbol.trim().toUpperCase())) || indexFund(symbol, dataDir);
const enteredCall = (g?: Graded) => g?.entryGate?.status === "entered" || g?.fill === "filled";

/** A category describes the desk's decision, not a poster's proposed position. Entry
 * evidence is optional for classification; summaries always supply the resolved observation. */
export function recordKind(i: Idea, observed?: Graded, deployFunds = deploymentFunds()): RecordKind | undefined {
  const desk = isDeskCall(i), owner = originOf(i) === "owner", kind = callKind(i), entered = enteredCall(observed);
  if ((!desk && !owner) || kind === "withdrawn" || isIntent(i) || i.marketWatch) return undefined;
  const symbol = i.symbol.toUpperCase(), action = i.action.trim().toLowerCase();
  const buyLike = BUY_LIKE.has(action), sellLike = SELL_LIKE.has(action);
  if (i.stageFraction !== undefined) return "deploy";
  const fund = deployFunds.has(symbol) || Object.values(RECORD_FUNDS).some(list => list.includes(symbol));
  const acts = entered || i.deskView !== "skip" && i.deskView !== "wait";
  const activeKind = entered ? callKind({ ...i, deskView: "act", entryCondition: undefined }) : kind;
  const longFund = activeKind === "buy" || activeKind === "add" || activeKind === "options_long";
  const bearish = action === "short" || activeKind === "options_bear" && action !== "covered_call";
  if (acts && fund && (bearish || longFund && (RECORD_FUNDS.inverse.includes(symbol) || RECORD_FUNDS.volatility.includes(symbol)))) return "hedge";
  if (deployFunds.has(symbol) && (buyLike || kind === "buy_when" || action === "sell" || action === "trim")) return "deploy";
  // An entry changes a conditional refusal into the directional call actually observed.
  if (entered && (["dont_buy", "buy_when", "sell_when"].includes(kind) || sellLike && kind === "hold"
    || i.entryCondition || i.entryNotBefore || i.entryMin !== undefined || i.entryMax !== undefined || i.pendingEntry)) return i.direction === "short" || sellLike ? "sell_trim" : "buy_add";
  if (owner && sellLike && (i.deskView === "skip" || i.deskView === "wait") || desk && kind === "hold") return "keep";
  // A no and a wait are different answers: counted together, the waits hid how often a plain no was right.
  if ((kind === "dont_buy" || kind === "buy_when") && !entered) return kind;
  if (desk && (kind === "buy" || kind === "add" || kind === "options_long")) return "buy_add";
  if (desk && !fund && (kind === "sell" || kind === "trim" || kind === "options_bear")) return "sell_trim";
  return undefined;
}

/** Splits the local bar cache still holds unadjusted. Post-split closes are scaled back to the
 * pre-split unit only while the cached series still shows the raw jump, so a later adjusted
 * refresh is left alone. */
export const UNADJUSTED_SPLITS: Record<string, { date: string; ratio: number }> = {
  SNDK: { date: "2026-11-20", ratio: 10 }, // SanDisk 10-for-1
};
function splitAdjusted(symbol: string, rows: Bar[]): Bar[] {
  const split = UNADJUSTED_SPLITS[symbol.toUpperCase()];
  const before = split && rows.findLast(b => b.date < split.date), after = split && rows.find(b => b.date >= split.date);
  if (!split || !before || !after || before.close / after.close < split.ratio / 2) return rows;
  return rows.map(b => b.date >= split.date ? { ...b, close: b.close * split.ratio } : b);
}

type RefusalScore = { count: number; right: number; hitRatePct: number | null; medianExcessPct: number | null; unpriced?: number };

/** What the record by kind and every "don't buy" are measured against, whatever the configured
 * benchmark: the Nasdaq 100 fund, the money's usual alternative. */
export const RECORD_INDEX = "QQQ";
type RefusalKind = Extract<RecordKind, "dont_buy" | "buy_when">;
const isRefusal = (kind?: RecordKind): kind is RefusalKind => kind === "dont_buy" || kind === "buy_when";

/** The desk's "don't buy" answers by call date, graded against the Nasdaq 100 fund: the fund's
 * return minus the name's own, from the common close on the call date to the latest common close,
 * or to the horizon when it has passed. Positive means the money was better left in the index.
 * recordKind picks the calls, so this and the record by kind count the same decisions: the desk's
 * own calls and its no to the owner's ideas, never an amendment or a poster's idea. Only the first
 * per name in each window counts. "Buy only when" calls that never entered are scored apart. */
export function refusalSummary(ideas: Idea[], graded: Graded[], today = nyDate(new Date().toISOString()), getBars: (symbol: string) => Bar[] = bars, index = RECORD_INDEX) {
  const byId = new Map(graded.map(g => [g.id, g])), deployFunds = deploymentFunds();
  const indexBars = getBars(index);
  const excess = (i: Idea): number | undefined => {
    const day = nyDate(i.createdAt);
    const stock = new Map(splitAdjusted(i.symbol, getBars(i.symbol)).map(b => [b.date, b.close]));
    const start = indexBars.findLast(b => b.date <= day);
    const horizon = Number.isFinite(i.horizonDays) && i.horizonDays > 0 ? addDays(day, i.horizonDays) : undefined;
    const end = indexBars.findLast(b => (!horizon || b.date <= horizon) && b.date > (start?.date ?? day) && stock.has(b.date));
    if (!start || !end || !stock.has(start.date)) return undefined;
    return r1(((end.close / start.close) - (stock.get(end.date)! / stock.get(start.date)!)) * 100);
  };
  const calls = ideas.filter(i => !i.amends && nyDate(i.createdAt) <= today).map(i => ({ i, kind: recordKind(i, byId.get(i.id), deployFunds) }))
    .sort((a, b) => a.i.createdAt.localeCompare(b.i.createdAt));
  const score = (kind: RefusalKind, period: "30d" | "90d" | "all"): RefusalScore => {
    const first = new Map<string, Idea>();
    for (const { i, kind: its } of calls) if (its === kind && inPeriod(nyDate(i.createdAt), period, today) && !first.has(i.symbol.toUpperCase())) first.set(i.symbol.toUpperCase(), i);
    const xs = [...first.values()].map(excess), priced = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    const right = priced.filter(x => x > 0).length, mid = (priced.length - 1) / 2;
    return { count: priced.length, right, hitRatePct: priced.length ? r1(100 * right / priced.length) : null,
      medianExcessPct: priced.length ? r1((priced[Math.floor(mid)]! + priced[Math.ceil(mid)]!) / 2) : null,
      ...(xs.length > priced.length ? { unpriced: xs.length - priced.length } : {}) };
  };
  const windows = (kind: RefusalKind) => ({ "30d": score(kind, "30d"), "90d": score(kind, "90d"), all: score(kind, "all") });
  return { index, ...windows("dont_buy"), buyWhen: windows("buy_when"),
    method: `Plain don't-buy and skip answers on the desk's own ideas and on the owner's, the first per name in each inclusive New York call-date window; amendments, poster ideas and entered calls are left out. buyWhen scores the buy-only-when calls that never entered, the same way and never added in. Excess is ${index}'s return minus the name's from the call date's close to the latest close, or to the horizon once it has passed; above zero means the refusal was right. These windows include calls still running, while the record by kind grades only finished ones, so the two rates differ. Unpriced refusals lack a common close.` };
}

type VoiceScore = { right: number; n: number; hitRatePct: number | null; sameModelAsWriter: number };
type Voice = "writer" | "reviewer" | "contrarian";

type OutcomeBasis = "benchmarkExcess" | "absoluteStockReturnFallback" | "optionReturnOnRisk";
/** One maturity test for voice and category records. Unavailable outcomes add no grade. */
function voiceOutcome(g: Graded): { open: true } | { pct: number; basis: OutcomeBasis } | undefined {
  let pct: number | undefined, basis: OutcomeBasis;
  if (g.kind === "intent") return undefined;
  if (g.kind === "stock") {
    if (["not_filled", "unknown"].includes(g.fill ?? "")) return undefined;
    if (g.fill === "pending" || (g.plan?.horizonDate
      ? !g.plan.horizon && (!g.observationEndDate || g.observationEndDate < g.plan.horizonDate) : g.sessions < 20)) return { open: true };
    if (g.sessions <= 0) return undefined;
    const result = g.plan?.horizon;
    if (!result && g.nowPct === undefined) return undefined;
    const excess = result?.vsBenchPct ?? g.nowVsBenchPct;
    pct = excess ?? result?.pct ?? g.nowPct;
    basis = excess !== undefined ? "benchmarkExcess" : "absoluteStockReturnFallback";
  } else {
    if (g.option?.status === "open" || g.pendingEntry) return { open: true };
    if (g.ungraded || g.option?.status !== "settled" || g.option.modelPriced) return undefined;
    pct = g.option.returnOnRiskPct; basis = "optionReturnOnRisk";
  }
  return pct !== undefined && Number.isFinite(pct) ? { pct, basis } : undefined;
}

export type KindRecord = {
  matured: number; names: number; right: number; hitRatePct: number | null; avgExcessPct: number | null; medianExcessPct: number | null;
  benchmarkCount: number; optionOnly: number; avgTimingPct?: number | null;
  open: number; coinFlip: boolean; reason?: "too few different companies" | "too few different days" | "right about half the time" | "behind the index on average"
    | "no measured index comparison" | "no measured timing return" | "timing calls lost on average" | "most calls from one month"; line: string;
};
const RECORD_LABELS: Record<RecordKind, string> = { buy_add: "Buy and add calls", sell_trim: "Sell and trim calls", keep: "Keep calls",
  dont_buy: "Don't buy calls", buy_when: "Buy only when calls that never bought", hedge: "Hedge calls", deploy: "Market timing (putting cash in or taking it out)" };

type RecordOutcome = { pct: number; basis: "benchmarkExcess" | "optionReturnOnRisk" | "fundReturn" };

/** A missing recorded endpoint stays open even when later diagnostics exist. Legacy
 * calls without a horizon use an explicit twentieth-session observation instead.
 * Share returns are set against RECORD_INDEX here, over the dates the grader observed,
 * so the configured benchmark never decides a record. */
function recordOutcome(g: Graded, today: string, indexByDate: Map<string, number>): { open: true } | RecordOutcome | undefined {
  if (g.kind !== "stock") return voiceOutcome(g) as { open: true } | RecordOutcome | undefined;
  if (["not_filled", "unknown"].includes(g.fill ?? "")) return undefined;
  const horizon = g.plan?.horizon;
  if (g.fill === "pending" || !horizon || horizon.date > today || !g.plan?.horizonDate && g.sessions < 20) return { open: true };
  const start = indexByDate.get(g.observationDate ?? ""), end = indexByDate.get(horizon.date);
  if (start === undefined || end === undefined || !Number.isFinite(horizon.pct)) return undefined;
  return { pct: r1(horizon.pct - (g.direction === "short" ? -1 : 1) * (end / start - 1) * 100), basis: "benchmarkExcess" };
}

/** The sample is the number of different companies, because repeated calls on one company are not
 * new evidence; a market timing call has no company, so its call days count instead. Calls made in
 * one month share one market, so no calendar month may supply more than half of them. Wilson's lower
 * 80% bound uses unrounded inputs; displayed rounding never earns a lean. Changing a condition here
 * needs its reason written down before anyone sees what it does to the results. */
function kindRecord(kind: RecordKind, band: HorizonBand | "all", outcomes: (RecordOutcome & { name: string; month: string })[], open: number): KindRecord {
  const n = outcomes.length, right = outcomes.filter(x => x.pct > 0).length, p = n ? right / n : 0, z = 1.2816;
  const names = new Set(outcomes.map(x => x.name)).size, timed = kind === "deploy";
  const lower = n ? (p + z * z / (2 * names) - z * Math.sqrt(p * (1 - p) / names + z * z / (4 * names * names))) / (1 + z * z / names) : 0;
  const xs = outcomes.filter(x => x.basis === "benchmarkExcess").map(x => x.pct), count = xs.length;
  const mean = count ? xs.reduce((sum, x) => sum + x, 0) / count : 0, sorted = xs.toSorted((a, b) => a - b), mid = (count - 1) / 2;
  const timing = outcomes.filter(x => x.basis === "fundReturn").map(x => x.pct);
  const timingMean = timing.length ? timing.reduce((sum, x) => sum + x, 0) / timing.length : null;
  const optionOnly = outcomes.filter(x => x.basis === "optionReturnOnRisk").length;
  const months = Map.groupBy(outcomes, x => x.month), busiest = Math.max(0, ...[...months.values()].map(rows => rows.length));
  const oneMonth = busiest > n / 2 ? "most calls from one month" : undefined;
  const reason = names < 20 ? timed ? "too few different days" : "too few different companies" : lower <= .5 ? "right about half the time"
    : timed ? timingMean === null ? "no measured timing return" : timingMean <= 0 ? "timing calls lost on average" : oneMonth
      : !count ? "no measured index comparison" : mean <= 0 ? "behind the index on average" : oneMonth;
  const index = "the Nasdaq 100 fund";
  const average = count ? `${Math.abs(r1(mean)).toFixed(1)} points ${mean < 0 ? "behind" : "ahead of"} ${index} on average` : `no measured comparison with ${index}`;
  const own = timingMean === null ? average : `${Math.abs(r1(timingMean)).toFixed(1)}% ${timingMean < 0 ? "against" : "in favour of"} the market timing call on average`;
  const line = `${RECORD_LABELS[kind]}, ${band === "all" ? "all horizons" : band === "none" ? "no recorded horizon" : band}: ${n} graded${names < n ? ` on ${names} ${timed ? names === 1 ? "day" : "different days" : names === 1 ? "company" : "companies"}` : ""}, `
    + (n ? `right ${Math.round(100 * p)}% of the time, ${timed ? own : average}.` : "no measured outcome yet.")
    + (optionOnly ? ` ${optionOnly} option ${optionOnly === 1 ? "call counted" : "calls counted"} for right or wrong only.` : "")
    + (!reason ? " Lean earned." : reason === oneMonth ? ` Coin flip: ${busiest} of the ${n} were made in one month.` : ` Coin flip: ${reason}.`);
  return { matured: n, names, right, hitRatePct: n ? r1(100 * p) : null, benchmarkCount: count, optionOnly, avgExcessPct: count ? r1(mean) : null,
    medianExcessPct: count ? r1((sorted[Math.floor(mid)]! + sorted[Math.ceil(mid)]!) / 2) : null,
    ...(timed ? { avgTimingPct: timingMean === null ? null : r1(timingMean) } : {}), open, coinFlip: !!reason, ...(reason ? { reason } : {}), line };
}

/** Independent calls only. Counterfactual keep/deploy decisions observe the fund or name,
 * rather than pretending that a rejected sale or a cash wait entered its proposed position. */
export function recordByKind(ideas: Idea[], graded: Graded[], today = nyDate(new Date().toISOString()), getBars: (symbol: string) => Bar[] = bars,
  observeHolding: (idea: Idea) => Graded = i => grade(i, s => getBars(s).filter(b => b.date <= today), undefined, { recordHorizon: true })) {
  graded = resolvePendingEntries(graded);
  const byId = new Map(graded.map(g => [g.id, g]));
  const activations = new Set(graded.flatMap(g => !g.amends && g.pendingEntry?.pricedAmendment ? [g.pendingEntry.pricedAmendment] : []));
  const resolved = new Set(graded.filter(g => g.pendingEntry?.pricedAmendment).map(g => g.id));
  const deployFunds = deploymentFunds(), values: { kind: RecordKind; band: HorizonBand; outcome?: RecordOutcome & { name: string; month: string }; open?: boolean }[] = [];
  const indexBars = getBars(RECORD_INDEX).filter(b => b.date <= today), indexByDate = new Map(indexBars.map(b => [b.date, b.close]));
  const runsUntil = new Map<string, string>();
  for (const i of ideas.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const g = byId.get(i.id), kind = recordKind(i, g, deployFunds);
    if (!kind || !g || !isIndependent(g, activations) || resolved.has(g.id) || nyDate(i.createdAt) > today) continue;
    const band = horizonBand(i.horizonDays);
    let outcome: ReturnType<typeof recordOutcome>;
    if (isRefusal(kind)) {
      // Repeating a no while the first one is still running is one decision, not new evidence.
      // Twenty sessions, the grade for a call without a horizon, span about 28 days.
      const called = nyDate(i.createdAt), key = [kind, i.symbol.toUpperCase(), band].join("|"), until = runsUntil.get(key);
      if (until && called <= until) continue;
      runsUntil.set(key, addDays(called, i.horizonDays > 0 ? i.horizonDays : 28));
      // Same call-date close and split adjustment as the refusal windows.
      const observed = observeHolding({ ...i, action: "buy", direction: "long", legs: undefined, expiry: undefined, entryMin: undefined, entryMax: undefined,
        entryCondition: undefined, entryNotBefore: undefined, pendingEntry: undefined });
      const maturity = recordOutcome(observed, today, indexByDate);
      if (!maturity) continue;
      if ("open" in maturity) { values.push({ kind, band, open: true }); continue; }
      const day = nyDate(i.createdAt), stock = new Map(splitAdjusted(i.symbol, getBars(i.symbol)).map(b => [b.date, b.close]));
      const start = indexBars.findLast(b => b.date <= day);
      if (!start || !stock.has(start.date)) continue;
      const end = indexBars.find(b => b.date === observed.plan?.horizon?.date);
      if (end && stock.has(end.date)) outcome = { pct: r1((end.close / start.close - stock.get(end.date)! / stock.get(start.date)!) * 100), basis: "benchmarkExcess" };
    } else {
      let observed = g;
      if (kind === "keep" || kind === "deploy" && g.kind === "stock") {
        observed = observeHolding({ ...i, action: "buy", direction: "long", legs: undefined, expiry: undefined, entryMin: undefined, entryMax: undefined,
          entryCondition: undefined, entryNotBefore: undefined, pendingEntry: undefined });
      } else if (band === "none" && g.kind === "stock" && !g.plan?.horizon && g.sessions >= 20) observed = observeHolding(i);
      outcome = recordOutcome(observed, today, indexByDate);
      if (outcome && !("open" in outcome) && observed.kind === "stock") {
        if (kind === "deploy") {
          const own = observed.plan?.horizon?.pct;
          if (own === undefined) continue;
          const wait = !enteredCall(g) && (i.deskView === "wait" || i.deskView === "skip" || ["buy_when", "dont_buy"].includes(callKind(i)));
          const sell = SELL_LIKE.has(i.action.trim().toLowerCase()) || i.direction === "short";
          outcome = { pct: own * (sell ? -1 : 1) * (wait ? -1 : 1), basis: "fundReturn" };
        }
      }
    }
    if (outcome) values.push({ kind, band, ...("open" in outcome ? { open: true }
      : { outcome: { ...outcome, name: kind === "deploy" ? nyDate(i.createdAt) : i.symbol.toUpperCase(), month: nyDate(i.createdAt).slice(0, 7) } }) });
  }
  return Object.fromEntries(RECORD_KINDS.map(kind => [kind, Object.fromEntries((["all", "weeks", "months", "years", "none"] as const).map(band => {
    const rows = values.filter(v => v.kind === kind && (band === "all" || v.band === band));
    return [band, kindRecord(kind, band, rows.flatMap(v => v.outcome ? [v.outcome] : []), rows.filter(v => v.open).length)];
  }))])) as Record<RecordKind, Record<HorizonBand | "all", KindRecord>>;
}

export const RECORD_BY_KIND_METHOD = "Independent desk decisions by call kind and recorded calendar-day horizon: weeks through 45 days, months through 365, years above 365, or none; all combines bands. Only recorded horizon outcomes count; no-horizon share calls use the twentieth-session observation, never latest returns. Withdrawals, poster calls and evidence-only amendments add no outcome; pending-option activations count once. Keep means holding the name. Don't buy means a plain no on a desk, persona, unattributed or owner idea; buy only when calls that never entered are their own kind and never added in. Every share comparison uses the Nasdaq 100 fund, whatever the configured benchmark. Both kinds of no use the fund's return minus the name from the call-date close, and a repeat on the same name and horizon band counts only once the earlier counted call has run its course; entered conditionals follow their direction. Market timing uses signed fund return (a sale or buy wait wins when it falls), not benchmark excess. Other shares use the direction-adjusted excess over the fund between their own entry and horizon closes. Settled options use existing return on risk for right or wrong only; option returns never enter index averages. Zero is not a win. Missing horizon observations stay open. Lean requires matured calls on at least 20 different companies (for market timing, on 20 different days), an 80% Wilson lower hit-rate bound (z 1.2816, with the companies or days as the sample) above 50%, a positive average (signed fund return for market timing, otherwise rows measured against the fund), and no calendar month of New York call dates supplying more than half of the matured calls. The first failed condition explains the coin flip.";

/** These are the scoreboard's existing independent return observations, not a
 * second price model. Review and opposition can be added by evidence amendments;
 * those amendments must not create another outcome. Missing voices add no N. */
function voiceSummary(graded: Graded[], decisions: Graded[], activations: Set<string>, resolved: Set<string>, findNote: FindCheckNote, today: string) {
  const entries: Record<Voice, { model: string; right: boolean; same: boolean; day: string }[]> = { writer: [], reviewer: [], contrarian: [] };
  const outcomeBasis = { benchmarkExcess: 0, absoluteStockReturnFallback: 0, optionReturnOnRisk: 0 };
  let open = 0;
  const modelName = (s?: string) => s?.trim() || "unknown";
  for (const g of graded) {
    if (g.amends && !activations.has(g.id) || resolved.has(g.id) || g.kind === "intent") continue;
    const outcome = voiceOutcome(g);
    if (!outcome) continue;
    if ("open" in outcome) { open++; continue; }
    const { pct, basis } = outcome;
    outcomeBasis[basis]++;
    const family = decisions.filter(i => (i.rootId ?? i.id) === (g.rootId ?? g.id) && i.symbol === g.symbol);
    const review = family.filter(i => i.check !== undefined || i.review !== undefined || i.verdict !== undefined).at(-1);
    const contrarian = family.filter(i => i.contrarian !== undefined).at(-1)?.contrarian;
    const checkNote = review?.check ? findNote(review.check) : undefined;
    const writerModel = modelName(checkNote?.model?.trim() || g.model), win = pct > 0;
    const add = (voice: Voice, model: string, backs: boolean) => entries[voice].push({ model, right: backs === win,
      same: model !== "unknown" && writerModel !== "unknown" && model.toLowerCase() === writerModel.toLowerCase(), day: nyDate(g.createdAt) });
    add("writer", writerModel, true);
    const reviewNote = review?.review ? findNote(review.review) : undefined;
    if (reviewNote?.symbols.includes(g.symbol) && (review?.verdict === "agree" || review?.verdict === "disagree"))
      add("reviewer", modelName(reviewNote.model), review.verdict === "agree");
    const opposingNote = contrarian?.note ? findNote(contrarian.note) : undefined;
    if (opposingNote?.symbols.includes(g.symbol) && (contrarian?.stance === "keep" || contrarian?.stance === "flip"))
      add("contrarian", modelName(opposingNote.model), contrarian.stance === "keep");
  }
  const score = (rows: typeof entries.writer): VoiceScore => ({ right: rows.filter(r => r.right).length, n: rows.length,
    hitRatePct: rows.length ? r1(100 * rows.filter(r => r.right).length / rows.length) : null, sameModelAsWriter: rows.filter(r => r.same).length });
  const voices = Object.fromEntries(Object.entries(entries).map(([voice, rows]) => [voice, { ...score(rows),
    byModel: Object.fromEntries([...new Set(rows.map(r => r.model))].sort().map(model => [model, score(rows.filter(r => r.model === model))])) }])) as Record<Voice, VoiceScore & { byModel: Record<string, VoiceScore> }>;
  // The contrarian keeps only its all-time grade: the standing contrarian is retired per call, and arguing the other side is the reviewer's job.
  const byPeriod = Object.fromEntries((["30d", "90d"] as const).map(period => [period, Object.fromEntries((["writer", "reviewer"] as const)
    .map(voice => [voice, score(entries[voice].filter(r => inPeriod(r.day, period, today)))]))])) as Record<"30d" | "90d", Record<"writer" | "reviewer", VoiceScore>>;
  return { ...voices, byPeriod, open, outcomeBasis,
    method: "byPeriod splits the writer and the reviewer by inclusive 30 and 90 New York call-date windows, with the same maturity rules. Independent calls only, after the recorded horizon is observed (existing horizon return where available); no-horizon calls wait 20 sessions. Before then calls are open. Stock wins require direction-adjusted excess over the configured benchmark above zero; absent excess uses the existing absolute stock return, counted explicitly as fallback. Settled options use their existing return on risk, with no benchmark subtraction invented. Zero is not a win. Writer model comes from the check note, falling back to idea.model; reviewer/contrarian models come only from their own notes. Missing model is unknown; unknown never establishes a shared model. sameModelAsWriter counts matching stored model labels, not independent opinions. Evidence-only amendments add no outcome." };
}

/** benchmarkBars defaults to the local bar store (no network) and is read at most once per call. */
export function summarize(graded: Graded[], decisions: Graded[] = graded, findNote: FindCheckNote = () => undefined, today = nyDate(new Date().toISOString()),
  benchmarkBars: () => Bar[] = () => bars(config().benchmark)) {
  graded = resolvePendingEntries(graded);
  decisions = resolvePendingEntries(decisions);
  const activations = new Set(decisions.flatMap((g) => !g.amends && g.pendingEntry?.pricedAmendment ? [g.pendingEntry.pricedAmendment] : []));
  const resolved = new Set(decisions.filter((g) => g.pendingEntry?.pricedAmendment).map((g) => g.id));
  let benchmark: { symbol: string; bars: Bar[] } | undefined;
  const readBenchmark = () => benchmark ??= { symbol: config().benchmark, bars: benchmarkBars() };
  return {
    all: row(graded, activations, resolved),
    voices: voiceSummary(graded, decisions, activations, resolved, findNote, today),
    byOrigin: Object.fromEntries(groups(graded, (g) => g.origin).map(([k, v]) => {
      const market = originMarket(v, activations, readBenchmark);
      return [k, { ...row(v, activations, resolved), ...(market ? { market } : {}) }];
    })) as Record<string, OriginRow>,
    byModel: groupBy(graded, (g) => g.model ?? "unknown", activations, resolved),
    // Calendar windows match the trading mirror (inclusive NY dates). Keep the
    // label on the original call: a later tape amendment cannot relabel a win.
    byTape: Object.fromEntries((["30d", "90d", "all"] as const).map(period => {
      const since = period === "all" ? "" : addDays(today, period === "30d" ? -29 : -89);
      const shares = graded.filter(g => g.kind === "stock" && nyDate(g.createdAt) >= since && nyDate(g.createdAt) <= today);
      const groups = groupBy(shares, g => g.tape?.flow ?? "none", activations, resolved);
      return [period, Object.fromEntries(["with", "against", "mixed", "none"].map(flow => [flow, groups[flow] ?? row([], activations, resolved)]))];
    })) as Record<"30d" | "90d" | "all", Record<NonNullable<Idea["tape"]>["flow"] | "none", ScoreRow>>,
    tapeMethod: "Share ideas only, grouped by the tape label recorded on each call; missing is none. 30/90 inclusive New York calendar days by call date, and all history. Uses the same independent-call exclusions, direction-adjusted returns, benchmark excess, checkpoints and graded N as byOrigin/byModel. Evidence-only amendments add no return and do not relabel earlier calls. This is an observational breakdown, not a causal test.",
    byOriginMarketMethod: "Call dates are New York dates, and the benchmark return runs from the close before the first call to the close on the last call date. The lean counts each call's own direction (a VIX call or an inverse fund counts as long), a graded call's market direction is the benchmark's own move over that call's current grading window, and \"one market direction only\" means the record cannot separate skill from the market's direction; \"mostly one market direction (k of n)\" marks 90% or more of graded calls one way, for every origin including the desk and the owner.",
    byBucket: groupBy(graded, (g) => g.bucket, activations, resolved),
    byRun: groupBy(graded, (g) => g.source, activations, resolved),
    // Someone else's ideas split by what the desk said: a "skip" group that lost money is the filter working.
    deskFilter: groupBy(graded, (g) => (g.origin !== "desk" && g.deskView ? `desk said ${g.deskView}` : undefined), activations, resolved),
    // The desk's own ideas split the same way: "act" is the record of calls it made; its
    // "skip" and "wait" ideas are graded as if taken, so a losing skip group is the filter working.
    deskViews: groupBy(graded, (g) => (g.origin === "desk" ? `desk said ${g.deskView ?? "act"}` : undefined), activations, resolved),
    ownerTraded: groupBy(graded, (g) => (g.acted === "candidate_match" ? "candidate match (timing and causality unverified)" : g.acted === "no" ? "not traded" : undefined), activations, resolved),
  };
}

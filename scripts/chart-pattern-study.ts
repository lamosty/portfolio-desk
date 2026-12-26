import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeChartStudySummary } from "../src/data/chart-study";
import { allSymbols, historyBars } from "../src/data/bars";
import { chartPatterns, PATTERNS, type Pattern, type TradeLevels } from "../src/calc/chart-patterns";
import { levelReactions, type LevelReaction } from "../src/calc/level-reactions";
import { eventWindows, statistics, eventCohorts } from "../src/calc/event-study";

const HORIZONS = [5, 20, 60] as const;
const REPETITIONS = 1000;
const SEED = 20261019;
const outputDir = join(homedir(), ".local/share/oml-desk-proof/2026-10-19-chart-patterns");
// Explicit warm-ups keep random dates from drawing earlier histories than the signal
// could use. Pools also match symbol and calendar year, not future returns or volatility.
const WARMUP: Record<Pattern, number> = {
  double_bottom: 20, double_top: 20, inverse_head_shoulders: 30, head_shoulders: 30,
  fibonacci_bull: 20, fibonacci_bear: 20, ichimoku_bull: 78, ichimoku_bear: 78,
  macd_bull: 33, macd_bear: 33, bollinger_bull: 144, bollinger_bear: 144,
  golden_cross: 200, death_cross: 200, anchored_vwap_bull: 30, anchored_vwap_bear: 30, rsi_recovery: 15,
};
type Outcome = { rawPct: number; spyExcessPct: number; qqqExcessPct: number };
type Day = { symbol: string; date: string; year: string; index: number; ownIndex: number; outcomes: Outcome[] };
type Case = Day & { pattern: Pattern; direction: 1 | -1; evidence: Record<string, number | string>; levels: TradeLevels };
const round = (v: number) => Math.round(v * 10000) / 10000;
function random(seed: number) { let state = seed >>> 0; return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; }; }
const rng = random(SEED);
const spy = historyBars("SPY"), qqq = historyBars("QQQ"), qqqWindows = eventWindows(qqq, spy);
if (!spy.length || !qqq.length) throw new Error("Local SPY and QQQ history required.");
const calendar = qqqWindows.calendar;
type Reaction = Omit<LevelReaction, "status"> & { symbol: string; status: LevelReaction["status"] | "calendar_gap" };
const reactions: Reaction[] = [];
const pools = new Map<string, Day[]>(), cases: Case[] = [], coverage: Record<string, unknown>[] = [];
const skipped: Record<string, number> = {};
const symbols = allSymbols();
for (const symbol of symbols) {
  const bars = historyBars(symbol), windows = eventWindows(bars, spy), ownIndex = new Map(bars.map((b, i) => [b.date, i]));
  for (const r of levelReactions(bars)) {
    const reaction: Reaction = { ...r, symbol };
    if (["turn", "break", "unresolved"].includes(r.status)) {
      const index = windows.baseIndex(r.touchDate!);
      const forward = windows.outcome(index, 5);
      if (calendar[index] !== r.touchDate || forward.unavailable || forward.through !== bars[r.touchIndex! + 5]?.date) reaction.status = "calendar_gap";
    }
    reactions.push(reaction);
  }
  const signals = chartPatterns(bars), days = new Map<string, Day>();
  for (let i = 0; i + 60 < calendar.length; i++) {
    const date = calendar[i]!, offset = ownIndex.get(date);
    if (offset === undefined) continue;
    const own = HORIZONS.map(n => windows.outcome(i, n)), bench = HORIZONS.map(n => qqqWindows.outcome(i, n));
    // One common 60-session-complete sample for all three horizons and both benchmarks.
    if (own.some(o => o.unavailable) || bench.some(o => o.unavailable)) continue;
    const day: Day = { symbol, date, year: date.slice(0, 4), index: i, ownIndex: offset, outcomes: own.map((o, j) => ({ rawPct: o.rawPct!, spyExcessPct: o.relativePct!, qqqExcessPct: o.rawPct! - bench[j]!.rawPct! })) };
    days.set(date, day);
    const key = `${symbol}:${day.year}`, pool = pools.get(key) ?? []; pool.push(day); pools.set(key, pool);
  }
  let eligible = 0;
  for (const signal of signals) {
    const day = days.get(signal.date);
    if (!day) { skipped[signal.pattern] = (skipped[signal.pattern] ?? 0) + 1; continue; }
    cases.push({ ...day, pattern: signal.pattern, direction: signal.direction, evidence: signal.evidence, levels: signal.levels }); eligible++;
  }
  coverage.push({ symbol, sessions: bars.length, from: bars[0]?.date ?? null, through: bars.at(-1)?.date ?? null, detected: signals.length, eligible });
}
cases.sort((a, b) => a.index - b.index || a.symbol.localeCompare(b.symbol));
const poolCache = new Map<string, Day[]>();
function poolFor(c: Case) {
  const key = `${c.pattern}:${c.symbol}:${c.year}`;
  if (!poolCache.has(key)) poolCache.set(key, (pools.get(`${c.symbol}:${c.year}`) ?? []).filter(d => d.ownIndex >= WARMUP[c.pattern]));
  const pool = poolCache.get(key)!;
  if (!pool.length) throw new Error(`No matched random-date pool for ${c.pattern} ${c.symbol} ${c.year}`);
  return pool;
}
function overlap(sample: Case[], sessions: number) {
  const active = new Map<string, Case[]>(), involved = new Set<Case>(); let pairs = 0;
  for (const c of sample) {
    const prior = (active.get(c.symbol) ?? []).filter(p => p.index + sessions > c.index);
    pairs += prior.length; if (prior.length) { involved.add(c); prior.forEach(p => involved.add(p)); }
    active.set(c.symbol, [...prior, c]);
  }
  return { overlappingCases: involved.size, overlappingPairs: pairs };
}
function distributions(sample: Case[], h: number, directionAdjusted: boolean) {
  const values = (key: keyof Outcome) => sample.map(c => c.outcomes[h]![key] * (directionAdjusted ? c.direction : 1));
  return { raw: statistics(values("rawPct")), spyExcess: statistics(values("spyExcessPct")), qqqExcess: statistics(values("qqqExcessPct")) };
}
const numericPoolCache = new Map<string, { values: Float64Array; median: number }>();
function randomBaseline(sample: Case[], h: number) {
  // Resample within each symbol/year, preserving each signal's symbol weights. Repeats
  // give a descriptive stock/year comparator only. Independent date draws do not
  // preserve observed cross-stock clustering or serial overlap, so no p-value is valid.
  // Numeric pools avoid repeated object traversal inside billions of seeded draws.
  const poolStats = sample.map(c => {
    const key = `${WARMUP[c.pattern]}:${c.symbol}:${c.year}:${h}:${c.direction}`;
    if (!numericPoolCache.has(key)) {
      const values = Float64Array.from(poolFor(c), d => c.direction * d.outcomes[h]!.rawPct);
      numericPoolCache.set(key, { values, median: statistics(Array.from(values)).medianPct! });
    }
    return { c, ...numericPoolCache.get(key)! };
  });
  const numericPools = poolStats.map(p => p.values);
  const signedRaw = sample.map(c => c.direction * c.outcomes[h]!.rawPct);
  const observed = statistics(signedRaw).medianPct;
  const medians: number[] = [], means: number[] = [];
  const draw = new Float64Array(poolStats.length);
  for (let repeat = 0; repeat < REPETITIONS && draw.length; repeat++) {
    let total = 0;
    for (let i = 0; i < poolStats.length; i++) {
      const pool = numericPools[i]!;
      draw[i] = pool[Math.floor(rng() * pool.length)]!;
      total += draw[i]!;
    }
    // Native numeric typed-array sort avoids allocating and sorting JS objects a
    // thousand times. The two central entries give the same linear median as statistics.
    draw.sort();
    medians.push(round((draw[Math.floor((draw.length - 1) / 2)]! + draw[Math.floor(draw.length / 2)]!) / 2));
    means.push(round(total / draw.length));
  }
  const baseline = statistics(medians);
  return { repetitions: REPETITIONS, sampledMedianDistribution: baseline,
    medianExcessPct: observed === null || baseline.medianPct === null ? null : round(observed - baseline.medianPct),
    symbolYearMedianExcess: statistics(poolStats.map(({ c, median }) => c.direction * c.outcomes[h]!.rawPct - median)),
    sampledMeanDistribution: statistics(means) };
}
function clustering(sample: Case[], sessions: number) {
  const dated = new Map<string, number>(); for (const c of sample) dated.set(c.date, (dated.get(c.date) ?? 0) + 1);
  let lastCalendar = -Infinity, nonOverlappingCalendarWindows = 0;
  for (const c of sample) if (c.index >= lastCalendar + sessions) { nonOverlappingCalendarWindows++; lastCalendar = c.index; }
  return { distinctDates: dated.size, maxSameDateCases: Math.max(0, ...dated.values()), nonOverlappingCalendarWindows };
}
function summarize(sample: Case[], retainedByHorizon: Case[][]) {
  return HORIZONS.map((sessions, h) => {
    const thinned = retainedByHorizon[h]!;
    return { sessions, ...clustering(sample, sessions), cases: sample.length, symbols: new Set(sample.map(c => c.symbol)).size, ...overlap(sample, sessions),
      long: distributions(sample, h, false), directionAdjusted: distributions(sample, h, true), random: randomBaseline(sample, h),
      nonOverlapping: { cases: thinned.length, symbols: new Set(thinned.map(c => c.symbol)).size, ...clustering(thinned, sessions),
        long: distributions(thinned, h, false), directionAdjusted: distributions(thinned, h, true), random: randomBaseline(thinned, h) } };
  });
}
const summaries = PATTERNS.map(pattern => {
  const sample = cases.filter(c => c.pattern === pattern), cohorts = HORIZONS.map(n => eventCohorts(sample, n));
  const horizons = summarize(sample, cohorts.map(c => c.retained));
  const years = [...new Set(sample.map(c => c.year))].sort().map(year => ({ year, horizons: summarize(sample.filter(c => c.year === year), cohorts.map(c => c.byYear.get(year) ?? [])) }));
  const twenty = horizons[1]!.nonOverlapping, n = twenty.cases, symbolCount = twenty.symbols;
  const yearTests = years.map(y => y.horizons[1]!.nonOverlapping).filter(y => y.cases >= 30);
  const thin = n < 100 || symbolCount < 30 || yearTests.length < 2;
  // Inference is deliberately disabled: independent random dates do not preserve
  // the observed dependence structure. A large sample or multiplicity correction
  // cannot turn that descriptive comparator into a justified significance test.
  console.error(`Finished ${pattern}: ${sample.length} full-window cases.`);
  return { pattern, direction: sample[0]?.direction ?? (pattern.endsWith("bear") || ["double_top", "head_shoulders", "death_cross"].includes(pattern) ? -1 : 1), detected: sample.length + (skipped[pattern] ?? 0), excludedWithoutFullWindow: skipped[pattern] ?? 0, horizons, years, edgeInferenceEnabled: false, verdictReason: thin ? "insufficient coverage" : "statistical edge inference disabled; random dates do not preserve clustering", verdict: thin ? "too thin" : "no edge" };
});
function reactionSummary(sample: Reaction[]) {
  const completed = sample.filter(r => ["turn", "break", "unresolved"].includes(r.status));
  const statusCounts = Object.fromEntries([...new Set(sample.map(r => r.status))].map(status => [status, sample.filter(r => r.status === status).length]));
  const turns = completed.filter(r => r.status === "turn").length, breaks = completed.filter(r => r.status === "break").length;
  return { candidates: sample.length, completedTouches: completed.length, symbols: new Set(completed.map(r => r.symbol)).size, swings: new Set(completed.map(r => `${r.symbol}:${r.swing}`)).size,
    turns, breaks, unresolved: completed.length - turns - breaks, turnRatePct: completed.length ? round(100 * turns / completed.length) : null, breakRatePct: completed.length ? round(100 * breaks / completed.length) : null, statusCounts };
}
const reactionKeys = [...new Set(reactions.map(r => `${r.family}|${r.kind}|${r.label}`))].sort();
const levelGroups = reactionKeys.map(key => {
  const [family, kind, label] = key.split("|"), sample = reactions.filter(r => `${r.family}|${r.kind}|${r.label}` === key);
  return { family, kind, label, ...reactionSummary(sample), years: [...new Set(sample.map(r => (r.touchDate ?? r.knownDate).slice(0, 4)))].sort().map(year => ({ year, ...reactionSummary(sample.filter(r => (r.touchDate ?? r.knownDate).startsWith(year))) })) };
});
const pairedComparisons = (["fibonacci", "support", "resistance"] as const).flatMap(family => {
  const realLabels = family === "fibonacci" ? ["38.2%", "50%", "61.8%"] : ["prior pivot"];
  const placeboLabels = family === "fibonacci" ? ["30%", "45%", "55%", "70%"] : ["-1 ATR", "+1 ATR"];
  return realLabels.flatMap(real => placeboLabels.map(placebo => {
    const selected = reactions.filter(r => r.family === family && [real, placebo].includes(r.label) && ["turn", "break", "unresolved"].includes(r.status));
    const pairs = new Map<string, { real?: Reaction; placebo?: Reaction }>();
    for (const r of selected) { const key = `${r.symbol}:${r.swing}`, pair = pairs.get(key) ?? {}; pair[r.label === real ? "real" : "placebo"] = r; pairs.set(key, pair); }
    const full = [...pairs.values()].filter(p => p.real && p.placebo);
    const realTurns = full.filter(p => p.real!.status === "turn").length, placeboTurns = full.filter(p => p.placebo!.status === "turn").length;
    return { family, real, placebo, pairedSwings: full.length, symbols: new Set(full.map(p => p.real!.symbol)).size, realTurns, placeboTurns,
      realTurnRatePct: full.length ? round(realTurns / full.length * 100) : null, placeboTurnRatePct: full.length ? round(placeboTurns / full.length * 100) : null,
      differencePp: full.length ? round((realTurns - placeboTurns) / full.length * 100) : null };
  }));
});
const levelReactionResults = { method: "Levels are known only after a 2-ATR close reversal. Major legs span 5+ sessions and 4+ ATR. First touches after knowledge only, maximum 60-session wait. Fibonacci levels touched during confirmation delay are left-censored. Support/resistance use confirmed closing-price pivots, with +/-1 confirmation-day ATR placebos. Turn/break is the first close at least one pre-touch ATR away, on touch day or in the next 5 sessions. Unresolved touches remain in the turn-rate denominator. An opening through the level is a gap-through even when the candle retests it; missing opens are excluded. All five forward SPY sessions required. Paired comparisons retain only swings where both levels have complete first touches; this conditions on future touches and cannot distinguish a level effect from retracement depth, confirmation censoring or future-touch selection. Retained for raw description only; not a matched counterfactual or evidence for or against reflexivity.", groups: levelGroups, pairedComparisons, cases: reactions };
const results = { generatedAt: new Date().toISOString(), source: "local daily bars only; no network or paid requests", seed: SEED,
  universe: { symbols: symbols.length, basis: "Today's local symbol list, including ETFs and non-US instruments; not historical membership", survivorshipBias: true, coverage },
  calendar: { benchmark: "SPY", sessions: calendar.length, from: calendar[0], through: calendar.at(-1) },
  method: { horizons: HORIZONS, fullWindow: "Every reported case has all symbol, SPY and QQQ closes through 60 SPY sessions. Returns enter at signal-date close. No next-open execution assumption.",
    returns: "Stored price returns; no dividends, FX conversion, spread, fees, slippage or short borrow. Adjustment basis not independently verified. Non-US dates are forced onto SPY's observed calendar and gaps are excluded.",
    sign: "Long returns and literal benchmark excesses are retained. Direction-adjusted metrics multiply them by +1 for bullish signals and -1 for bearish signals. Bearish metrics are predictive direction tests, not executable short P&L.",
    random: "1000 seeded resamples with replacement from the same symbol and calendar year, after signal-specific warm-up, with the same complete forward-window requirement. Same sample symbol weights. Pool can include event dates. Baseline excess is observed median minus median random-sample median; stock/year median excess uses each symbol/year pool median. These independent random dates are descriptive only and do not preserve observed dependence.",
    warmup: WARMUP, overlap: "All cases and pair counts retained. Primary table and verdict use earliest eligible entry per symbol, then discard later entries before the previous 20-session window ends. Each other horizon thinned separately. Distinct signal dates, maximum same-date concentration and non-overlapping calendar-window counts show market clustering; cross-symbol market correlation remains.",
    edgeInferenceEnabled: false,
    verdict: "Statistically established edge verdicts are disabled. No edge means no established edge, not proof of absence. Too thin means fewer than 100 retained 20-session cases, 30 symbols or two years with 30 cases each. Random-date comparisons are descriptive and have no p-values: independent draws destroy observed cross-stock date clustering and serial overlap.",
    yearSplit: "Thin once over the entire sample for each horizon, then partition the retained entries by year; each year's retained count sums exactly to the main retained count.",
    statistics: "Linear percentiles at (n-1)*p; hit is strictly positive directional return. Random resampling dispersion is not a confidence interval or calibrated null. No out-of-sample test. Short histories miss many regimes." },
  summaries, cases, levelReactions: levelReactionResults };
mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, "results.json"), JSON.stringify(results, null, 2) + "\n");
const LABELS: Record<Pattern, string> = {
  double_bottom: "Double bottom (close pivots)", double_top: "Double top (close pivots)",
  inverse_head_shoulders: "Inverse head and shoulders (close pivots)", head_shoulders: "Head and shoulders (close pivots)",
  fibonacci_bull: "Fibonacci zone reclaim, bullish", fibonacci_bear: "Fibonacci zone reclaim, bearish",
  ichimoku_bull: "Cloud close cross, bullish", ichimoku_bear: "Cloud close cross, bearish",
  macd_bull: "MACD bullish cross below zero", macd_bear: "MACD bearish cross above zero",
  bollinger_bull: "Squeeze close breakout, bullish", bollinger_bear: "Squeeze close breakout, bearish",
  golden_cross: "SMA50/200 golden cross", death_cross: "SMA50/200 death cross",
  anchored_vwap_bull: "Daily anchored VWAP reclaim, bullish", anchored_vwap_bear: "Daily anchored VWAP reclaim, bearish", rsi_recovery: "RSI14 recovery above 30",
};
const fmt = (n: number | null, unit = "%") => n === null ? "n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}${unit}`;
const rows = summaries.map(s => {
  const h = s.horizons[1]!.nonOverlapping;
  return `| ${LABELS[s.pattern]} | ${h.cases} / ${h.symbols} | ${h.distinctDates} / ${h.maxSameDateCases} / ${h.nonOverlappingCalendarWindows} | ${fmt(h.directionAdjusted.spyExcess.medianPct, " pp")} | ${fmt(h.random.medianExcessPct, " pp")} | ${h.directionAdjusted.raw.hitRatePct?.toFixed(1) ?? "n/a"}% | ${fmt(h.directionAdjusted.raw.p10Pct)} | ${s.verdict} |`;
});
const ranked = [...summaries].filter(s => s.horizons[1]!.nonOverlapping.cases >= 100).sort((a, b) => (b.horizons[1]!.nonOverlapping.random.medianExcessPct ?? -Infinity) - (a.horizons[1]!.nonOverlapping.random.medianExcessPct ?? -Infinity));
const strongest = ranked[0], weakest = ranked.at(-1);
const comparisons = strongest && weakest ? `The strongest descriptive random-date comparison was ${LABELS[strongest.pattern]} at ${fmt(strongest.horizons[1]!.nonOverlapping.random.medianExcessPct, " pp")}; ${LABELS[weakest.pattern]} was weakest at ${fmt(weakest.horizons[1]!.nonOverlapping.random.medianExcessPct, " pp")}. These are comparisons, not significance findings.` : "The retained samples were too small for a useful ranking.";
const yearRead = ranked.slice(0, 3).map(s => `${LABELS[s.pattern]}: ${s.years.map(y => `${y.year} ${fmt(y.horizons[1]!.nonOverlapping.random.medianExcessPct, " pp")} (${y.horizons[1]!.nonOverlapping.cases} cases)`).join("; ")}. Year counts sum to ${s.years.reduce((n, y) => n + y.horizons[1]!.nonOverlapping.cases, 0)}, matching the main sample.`).join("\n\n");
const levelRead = (["fibonacci", "support", "resistance"] as const).map(family => levelGroups.filter(g => g.family === family).map(g => `${g.family} ${g.label} (${g.kind}): ${g.turnRatePct?.toFixed(1) ?? "n/a"}% turns out of ${g.completedTouches} completed touches across ${g.symbols} symbols`).join("; ") + ".").join("\n\n");
const rsiSample = summaries.find(s => s.pattern === "rsi_recovery")!.horizons[1]!;
const report = `# Chart patterns: descriptive local base rates

This study does not establish a statistical edge for any tested variant. Its random-date baseline is descriptive because it does not preserve stocks signalling together or overlapping periods. The level-reaction design cannot identify whether watched levels cause turns. The measured returns and counts remain useful; broad claims about textbook charting or crowd reflexivity do not follow.

## Tested definitions and coverage

These are deterministic daily, close-pivot variants. Swing points require a close reversal of two ATR14; no preceding-trend or breakout-volume confirmation is required. They cover the rules below, not every textbook implementation. Price returns omit dividends, costs and currency conversion.

| Family | Exact variant tested | Limits and omitted confirmations |
|---|---|---|
| Double bottom/top | Three confirmed close pivots; outer turns within 3%; 5–120 sessions apart; 2 ATR depth; neckline close break within 40 sessions | No preceding-trend or breakout-volume check; daily wick extremes are not pivots |
| Head and shoulders, both directions | Five close pivots; shoulders within 3%; head at least 1 ATR beyond shoulders; sloped neckline close break | No preceding-trend or volume confirmation; 5-session sides, 150-session formation and 40-session break deadline |
| Fibonacci reclaim | Major leg of at least 5 sessions and 4 ATR; broad 38.2–61.8% close zone, then reclaim of 38.2% after a zone close in the prior 5 sessions, at most 20 after the extreme | Tests a broad-zone reclaim, not each Fibonacci ratio separately or intraday rejection |
| Ichimoku | Close crosses the visible 9/26/52 cloud displaced forward 26 sessions | No conversion/base-line or lagging-span confirmation |
| MACD | SMA-seeded EMA12 minus EMA26 crosses EMA9 of that line, bullish below zero or bearish above zero | Excludes crosses on the other side of zero; no price-trend or volume filter |
| Bollinger squeeze | 20-close population bands, two standard deviations; width at a 126-observation low, then outside close within 5 sessions | No breakout-volume or subsequent follow-through requirement |
| Golden/death cross | Fresh SMA50 crossing SMA200, confirmed at the close | No volume or price-location filter |
| Anchored daily VWAP | Typical price times volume from the latest confirmed major low/high; close reclaims/crosses VWAP from the opposite side | Approximate daily VWAP, not trade or intraday VWAP; all anchor-window volume required |
| RSI recovery | Wilder RSI14 goes from strictly below 30 to strictly above 30 | No divergence, trend or volume filter |

Every signal includes its then-known trigger, structural invalidation reference and any defined target. A usable invalidation must be strictly on the protective side of its confirmation close; otherwise it is null with a reason. Historical VWAP anchors remain evidence. These references have not been tested as trading stops or targets.

## Results

The table uses globally retained non-overlapping 20-session cases per symbol. The clustering column gives distinct dates / largest same-date count / disjoint 20-session calendar windows across stocks. Those windows are not a count of independent market regimes. All return statistics are direction adjusted: bearish rows reverse the sign of long returns and benchmark excess. Hit rate and worst tenth refer to directional stock returns; excesses are percentage points.

| Tested variant | Cases / symbols | Dates / peak per date / blocks | Median excess vs SPY | Excess vs random dates | Hit rate | Worst tenth | Verdict |
|---|---:|---:|---:|---:|---:|---:|---|
${rows.join("\n")}

## What the comparisons mean

${comparisons}

**Statistical edge verdicts are disabled.** “No edge” means no statistically established edge, not evidence that a method never works. “Too thin” flags fewer than 100 retained cases, 30 symbols or two years with 30 cases each. There are no p-values or significance gates. The independent random draws cannot supply a valid null for the observed clustering; a correction for testing many signals would not fix that mismatch.

Before same-stock thinning, RSI recovery has ${rsiSample.maxSameDateCases} cases on one date and ${rsiSample.nonOverlappingCalendarWindows} disjoint 20-session calendar windows. The table shows the remaining clustering after thinning. Thousands of stocks and entries do not imply thousands of independent opportunities. The JSON retains 5-, 20- and 60-session distributions, both benchmarks, random comparisons, overlaps and all year partitions.

## First-touch level reactions

This design cannot distinguish a level effect from retracement depth, confirmation censoring and future-touch selection. It provides neither evidence of an absent crowd effect nor evidence of a promising reflexive effect. The following raw rates describe different touch populations.

${levelRead}

The JSON also retains same-swing pairs for auditing. Requiring both a shallower and a deeper level to be touched selects paths that penetrated the shallower level; those paired differences are not a matched counterfactual and are not used to judge reflexivity.

A turn is the first close at least one pre-touch ATR back in the expected direction, on the touch day or within five subsequent sessions. A one-ATR close through the level first is a break; unresolved touches remain in the denominator. Levels become observable only after swing confirmation. Fibonacci levels touched before confirmation are excluded; open-through/retest gaps, missing opens and incomplete windows are separate. Each level expires after 60 sessions. Support/resistance use closing-price pivots. Several levels from one swing share a path and are not independent bets.

## Year partitions

For each horizon, the cooldown is applied once over the entire history, then retained entries are partitioned by year. A December entry therefore still excludes an overlapping January entry. The counts below reconcile exactly to the main 20-session sample; random comparators are recalculated within each partition.

${yearRead}

Every variant and horizon has a reconciled year partition in the JSON.

## Sample and limits

The universe contains ${symbols.length} symbols in today's local list. **Survivorship bias applies:** missing failed or delisted names are not recovered. The SPY observed calendar runs from ${calendar[0]} through ${calendar.at(-1)}; most names have much shorter histories. Only windows with every symbol and both benchmark closes through 60 sessions are included at all horizons.

The baseline uses ${REPETITIONS} seeded resamples from the same symbol and year, with the same warm-up and complete-window eligibility. It preserves stock weights but not observed event-date clustering, serial overlap, volatility, sector regime or month. The displayed excess is the observed median minus the median random-sample median. The random spread is not a confidence interval.

Stored price returns use the confirmation close, which is not a guaranteed live fill, and omit dividends, spread, fees, short borrow and FX. Non-US dates are forced onto SPY's calendar and gaps are excluded. A later study needs dependence-aware inference, better matched level controls and held-out data before any edge or reflexivity claim.

STUDY COMPLETE
`;
writeFileSync(join(outputDir, "report.md"), report);
writeChartStudySummary(results);
console.log(JSON.stringify({ outputDir, symbols: symbols.length, cases: cases.length, table: rows }, null, 2));

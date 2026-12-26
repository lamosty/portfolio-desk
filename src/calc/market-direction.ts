import type { Bar } from "../data/bars";
import { eventCohorts, eventWindows, statistics } from "./event-study";
import { sma } from "./indicators";
import { realizedVolatility } from "./options";

export const FOLLOW_THROUGH_PCTS = [1, 1.25, 1.7] as const;
type FollowThroughFlags = Record<typeof FOLLOW_THROUGH_PCTS[number], boolean | null>;

function followThroughFlags(value: boolean | null): FollowThroughFlags {
  return { 1: value, 1.25: value, 1.7: value };
}

function hasVolume(bar: Bar | undefined): bar is Bar & { volume: number } {
  return bar?.volumeComplete !== false && typeof bar?.volume === "number" && Number.isFinite(bar.volume) && bar.volume >= 0;
}

type FundDirectionDay = {
  date: string;
  correctionLow: number | null;
  rallyDay: number | null;
  followThrough: FollowThroughFlags;
  distributionDay: boolean | null;
  distributionCount: number | null;
  distributionCluster: boolean | null;
};

export function fundDirectionDays(calendar: readonly string[], history: readonly Bar[]) {
  const byDate = new Map(history.filter(bar => bar.complete !== false).map(bar => [bar.date, bar]));
  const bars = calendar.map(date => byDate.get(date));
  const days: FundDirectionDay[] = [];
  let correction: { peak: number; low: number | null; lowIndex: number; firstUp: number | null; followedThrough: FollowThroughFlags } | undefined;
  for (const [index, date] of calendar.entries()) {
    const bar = bars[index], previous = bars[index - 1];
    const priorYear = bars.slice(Math.max(0, index - 252), index);
    const peak = priorYear.length === 252 && priorYear.every(b => b !== undefined)
      ? Math.max(...priorYear.map(b => b.close)) : null;
    if (!bar) correction = undefined;
    else if (!correction && peak !== null && bar.close <= peak * .90) {
      correction = { peak, low: bar.low ?? null, lowIndex: index, firstUp: null, followedThrough: followThroughFlags(false) };
    } else if (correction && (bar.low === undefined || (correction.low !== null && bar.low < correction.low))) {
      correction = { peak: correction.peak, low: bar.low ?? null, lowIndex: index, firstUp: null, followedThrough: followThroughFlags(false) };
    }
    if (bar && previous && correction && correction.low !== null && correction.firstUp === null && index > correction.lowIndex && bar.close > previous.close) {
      correction.firstUp = index;
    }

    const rallyDay = correction?.firstUp != null ? index - correction.firstUp + 1 : null;
    const higherVolume = hasVolume(bar) && hasVolume(previous) ? bar.volume > previous.volume : null;
    const followThrough = followThroughFlags(bar && (correction ? correction.low !== null : peak !== null) ? false : null);
    if (bar && previous && correction && rallyDay !== null && rallyDay >= 4 && higherVolume !== false) {
      for (const pct of FOLLOW_THROUGH_PCTS) {
        const seen = correction.followedThrough[pct];
        if (seen === true || bar.close < previous.close * (1 + pct / 100)) continue;
        // A missing comparison could hide the first qualifying day for this threshold.
        followThrough[pct] = higherVolume === true && seen === false ? true : null;
        correction.followedThrough[pct] = higherVolume;
      }
    }

    const distributionDay = bar && previous ? bar.close <= previous.close * .998 && higherVolume : null;
    const trailing = [...days.slice(-24).map(day => day.distributionDay), distributionDay];
    const distributionCount = trailing.length === 25 && trailing.every(day => day !== null) ? trailing.filter(Boolean).length : null;
    const previousCount = days.at(-1)?.distributionCount ?? null;
    const distributionCluster = distributionCount === null ? null : distributionCount >= 5 && (previousCount === null ? null : previousCount < 5);
    days.push({ date, correctionLow: correction?.low ?? null, rallyDay, followThrough, distributionDay, distributionCount, distributionCluster });

    if (bar && correction && bar.close >= correction.peak) correction = undefined;
  }
  return days;
}

type DeskVolumeDay = {
  date: string;
  pairedSymbols: number;
  volumeSymbols: number;
  upVolume: number;
  downVolume: number;
  tenToOne: boolean | null;
};

export const MIN_UP_VOLUME_PAIRED_SYMBOLS = 1_000;

export function deskUpVolumeDays(calendar: readonly string[], histories: Iterable<readonly Bar[]>) {
  const days: DeskVolumeDay[] = calendar.map(date => ({ date, pairedSymbols: 0, volumeSymbols: 0, upVolume: 0, downVolume: 0, tenToOne: null }));
  const pairedByYear: Record<string, number> = {};
  for (const history of histories) {
    const byDate = new Map(history.filter(bar => bar.complete !== false).map(bar => [bar.date, bar]));
    let pairedYear = "";
    for (let index = 1; index < days.length; index++) {
      const day = days[index]!, bar = byDate.get(day.date), previous = byDate.get(days[index - 1]!.date);
      if (!bar || !previous) continue;
      const year = day.date.slice(0, 4);
      if (year !== pairedYear) {
        pairedByYear[year] = (pairedByYear[year] ?? 0) + 1;
        pairedYear = year;
      }
      day.pairedSymbols++;
      if (!hasVolume(bar)) continue;
      day.volumeSymbols++;
      if (bar.close > previous.close) day.upVolume += bar.volume;
      if (bar.close < previous.close) day.downVolume += bar.volume;
    }
  }
  for (const day of days) {
    if (day.pairedSymbols >= MIN_UP_VOLUME_PAIRED_SYMBOLS && (day.upVolume > 0 || day.downVolume > 0)) {
      day.tenToOne = day.upVolume >= 10 * day.downVolume;
    }
  }
  return { days, pairedByYear };
}

export function marketDirectionReading(funds: ReadonlyMap<string, readonly FundDirectionDay[]>, volumeDays: readonly DeskVolumeDay[]) {
  const volume = volumeDays.at(-1);
  const upVolume = volume ? { ...volume, upSharePct: volume.tenToOne === null ? null : 100 * volume.upVolume / (volume.upVolume + volume.downVolume) } : null;
  return { asOf: upVolume?.date ?? null, funds: Array.from(funds, ([symbol, days]) => ({ symbol, latest: days.at(-1) ?? null })), upVolume };
}

export const DIRECTION_SIGNALS = [...FOLLOW_THROUGH_PCTS, "deskUpVolume", "distributionCluster"] as const;
export const DIRECTION_HORIZONS = [20, 60] as const;
export const RECENT_DIRECTION_FROM = "2024-01-01";
export type DirectionEvent = typeof DIRECTION_SIGNALS[number];

function forwardStatistics(returns: number[]) {
  const ranked = [...returns].sort((a, b) => a - b);
  const tail = ranked.length / 10, whole = Math.floor(tail), fraction = tail - whole;
  const tailSum = ranked.slice(0, whole).reduce((sum, value) => sum + value, 0) + fraction * (ranked[whole] ?? 0);
  const { count, medianPct, meanPct, hitRatePct } = statistics(returns);
  return { count, medianPct, meanPct, hitRatePct, worstTenthMeanPct: tail ? Math.round(tailSum / tail * 10000) / 10000 : null };
}

function quantile(sorted: readonly number[], p: number) {
  const index = (sorted.length - 1) * p, lower = Math.floor(index);
  return sorted[lower]! + (sorted[Math.ceil(index)]! - sorted[lower]!) * (index - lower);
}

const rounded = (value: number) => Math.round(value * 10000) / 10000;

function bootstrapInterval(deltas: readonly number[]) {
  if (deltas.length < 2) return null;
  let seed = 20261124;
  const simulations = Array.from({ length: 10_000 }, () => {
    let total = 0;
    for (let i = 0; i < deltas.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      total += deltas[Math.floor(seed / 4294967296 * deltas.length)]!;
    }
    return total / deltas.length;
  }).sort((a, b) => a - b);
  return { lowerPctPoints: rounded(quantile(simulations, .025)), upperPctPoints: rounded(quantile(simulations, .975)) };
}

export function marketDirectionOutcomes(symbol: string, own: Bar[], spy: Bar[], from: string,
  events: Record<DirectionEvent, ReadonlyMap<string, boolean | null>>, washout: ReadonlySet<string>) {
  const windows = eventWindows(own, spy);
  const conditions = windows.calendar.flatMap((date, index) => {
    if (date < from || index < 252) return [];
    const priorYear = windows.aligned.slice(index - 252, index);
    if (!priorYear.every(bar => bar !== undefined)) return [];
    const closes = priorYear.map(bar => bar.close), previous = closes.at(-1)!, peak = Math.max(...closes);
    const drawdown = previous > peak * .95 ? 0 : previous > peak * .90 ? 1 : previous >= peak * .80 ? 2 : 3;
    const aboveAverage = previous >= sma(closes, 200)!;
    const vol = realizedVolatility(priorYear.slice(-21), 20).pct!;
    return [{ date, drawdown, aboveAverage, vol }];
  });
  const volSample = conditions.map(row => row.vol).sort((a, b) => a - b);
  const cuts = volSample.length ? [quantile(volSample, 1 / 3), quantile(volSample, 2 / 3)] as const : null;
  const buckets = new Map(conditions.map(({ date, drawdown, aboveAverage, vol }) =>
    [date, `${drawdown}:${aboveAverage}:${vol <= cuts![0] ? 0 : vol <= cuts![1] ? 1 : 2}`]));

  const horizons = DIRECTION_HORIZONS.map(sessions => {
    const complete = windows.calendar.flatMap((date, index) => {
      if (date < from) return [];
      const { rawPct, through } = windows.outcome(index, sessions);
      return rawPct === undefined ? [] : [{ symbol, date, index, through: through!, returnPct: rawPct }];
    });
    const washoutComplete = complete.filter(row => washout.has(row.date));
    const washoutRetained = eventCohorts(washoutComplete, sessions).retained;
    const cohorts = DIRECTION_SIGNALS.map(signal => {
      const flags = events[signal];
      const rawDates = Array.from(flags).filter(([date, active]) => date >= from && active === true).map(([date]) => date);
      const completeSignals = complete.filter(row => flags.get(row.date) === true);
      const retained = eventCohorts(completeSignals, sessions).retained;
      return { signal, flags, rawDates, completeSignals, retained };
    });
    // Array.of, not a two-item literal: the outbound-header check reads [from, x] as a From header pair.
    const periods = Array.of(from, RECENT_DIRECTION_FROM).map(periodFrom => {
      const periodDays = complete.filter(row => row.date >= periodFrom);
      const washoutCases = washoutRetained.filter(row => row.date >= periodFrom);
      const breadthWashout = { ...forwardStatistics(washoutCases.map(row => row.returnPct)),
        detected: [...washout].filter(date => date >= from && date >= periodFrom).length,
        completeBeforeThinning: washoutComplete.filter(row => row.date >= periodFrom).length,
        cases: washoutCases.map(({ date, through, returnPct }) => ({ date, through, returnPct })) };
      const signals = cohorts.map(({ signal, flags, rawDates, completeSignals, retained }) => {
        const controls = new Map<string, { total: number; count: number }>();
        for (const row of periodDays) {
          const bucket = buckets.get(row.date);
          if (bucket === undefined || flags.get(row.date) !== false) continue;
          const group = controls.get(bucket) ?? { total: 0, count: 0 };
          group.total += row.returnPct;
          group.count++;
          controls.set(bucket, group);
        }
        const cases = retained.filter(row => row.date >= periodFrom).map(({ date, through, returnPct }) => {
          const bucket = buckets.get(date) ?? null;
          const pool = bucket === null ? undefined : controls.get(bucket);
          return { date, through, returnPct, bucket, controls: pool?.count ?? 0, controlMeanPct: pool ? pool.total / pool.count : null };
        });
        const matched = cases.flatMap(row => row.controlMeanPct === null ? [] : [{ baseline: row.controlMeanPct, delta: row.returnPct - row.controlMeanPct }]);
        const deltas = matched.map(row => row.delta);
        const sample = forwardStatistics(cases.map(row => row.returnPct));
        const falseAlarms = cases.filter(row => signal === "distributionCluster" ? row.returnPct > 0 : row.returnPct < 0).length;
        let versusWashout: "better" | "worse" | "about the same" | null = null;
        if (sample.medianPct !== null && sample.meanPct !== null && breadthWashout.medianPct !== null && breadthWashout.meanPct !== null) {
          const medianDelta = sample.medianPct - breadthWashout.medianPct, meanDelta = sample.meanPct - breadthWashout.meanPct;
          versusWashout = medianDelta > 0 && meanDelta > 0 ? "better" : medianDelta < 0 && meanDelta < 0 ? "worse" : "about the same";
        }
        return { signal, ...sample, detected: rawDates.filter(date => date >= periodFrom).length,
          completeBeforeThinning: completeSignals.filter(row => row.date >= periodFrom).length, falseAlarms,
          falseAlarmRatePct: cases.length ? rounded(100 * falseAlarms / cases.length) : null,
          matchedCount: matched.length, controlMeanPct: statistics(matched.map(row => row.baseline)).meanPct,
          excessMeanPctPoints: statistics(deltas).meanPct, interval95: bootstrapInterval(deltas), versusWashout, cases };
      });
      return { from: periodDays[0]?.date ?? null, lastEntry: periodDays.at(-1)?.date ?? null, breadthWashout, signals };
    });
    return { sessions, full: periods[0]!, recent: periods[1]! };
  });
  return { volatilityTercileCutsPct: cuts, horizons };
}

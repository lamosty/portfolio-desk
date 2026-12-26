import { FOLLOW_THROUGH_PCTS, MIN_UP_VOLUME_PAIRED_SYMBOLS, RECENT_DIRECTION_FROM, deskUpVolumeDays, fundDirectionDays, marketDirectionOutcomes, marketDirectionReading } from "../src/calc/market-direction";
import { deskBreadthSource } from "../src/calc/breadth";
import { eventWindows } from "../src/calc/event-study";
import { breadthRegimeEvents } from "../src/calc/regime-study";
import { config } from "../src/config";
import { withCachedData } from "../src/data/access";
import { allSymbols, historyBars } from "../src/data/bars";
import { settledUSSessionDate } from "../src/data/volume";

const REQUESTED_FROM = "2021-07-01";

export function runMarketDirectionStudy() {
  return withCachedData(() => {
    const settledThrough = settledUSSessionDate();
    const symbols = allSymbols();
    const spy = historyBars("SPY").filter(bar => bar.date <= settledThrough);
    const qqq = historyBars("QQQ").filter(bar => bar.date <= settledThrough);
    if (!spy.length || !qqq.length) throw new Error("Local SPY and QQQ daily history is required.");
    const { calendar } = eventWindows(spy, spy);
    const firstDate = [REQUESTED_FROM, spy[0]!.date, qqq[0]!.date].sort().at(-1)!;
    const firstIndex = calendar.findIndex(date => date >= firstDate);
    if (firstIndex < 0) throw new Error("No SPY sessions in the common study period.");
    const from = calendar[firstIndex]!, through = calendar.at(-1)!;
    const fundBars = new Map([["SPY", spy], ["QQQ", qqq]]);
    const fundDays = new Map(Array.from(fundBars, ([symbol, bars]) => [symbol, fundDirectionDays(calendar, bars)]));

    function* universeHistories() {
      for (const symbol of symbols) yield fundBars.get(symbol) ?? historyBars(symbol);
    }
    const { days: volumeDays, pairedByYear } = deskUpVolumeDays(calendar.slice(Math.max(0, firstIndex - 1)), universeHistories());
    const yearlyVolume = new Map<string, typeof volumeDays>();
    for (const day of volumeDays) {
      if (day.date < from) continue;
      const year = day.date.slice(0, 4), rows = yearlyVolume.get(year) ?? [];
      rows.push(day);
      yearlyVolume.set(year, rows);
    }
    const upVolume = {
      basis: "desk-universe up-volume day",
      directionalVolumeThresholdPct: 100 * 10 / 11,
      listedSymbols: symbols.length,
      minimumPairedSymbols: MIN_UP_VOLUME_PAIRED_SYMBOLS,
      firstEvaluableSession: volumeDays.find(day => day.date >= from && day.tenToOne !== null)?.date ?? null,
      byYear: Array.from(yearlyVolume, ([year, days]) => ({
        year, distinctPairedSymbols: pairedByYear[year] ?? 0,
        minDailyPairedSymbols: Math.min(...days.map(day => day.pairedSymbols)),
        maxDailyPairedSymbols: Math.max(...days.map(day => day.pairedSymbols)),
        minDailyVolumeSymbols: Math.min(...days.map(day => day.volumeSymbols)),
        maxDailyVolumeSymbols: Math.max(...days.map(day => day.volumeSymbols)),
        sessions: days.length, evaluableSessions: days.filter(day => day.tenToOne !== null).length,
      })),
    };

    const regimeBenchmark = config().benchmark;
    const regimeBars = fundBars.get(regimeBenchmark) ?? historyBars(regimeBenchmark).filter(bar => bar.date <= settledThrough);
    const regimeCalendar = eventWindows(regimeBars, regimeBars).calendar;
    const regime = breadthRegimeEvents(deskBreadthSource().members, regimeCalendar, { from, to: through });
    const breadthWashout = new Set(regime.events.map(row => row.date));
    const funds = Array.from(fundBars, ([symbol, bars]) => {
      const days = fundDays.get(symbol)!;
      const flags = (read: (day: (typeof days)[number]) => boolean | null) => new Map(days.map(day => [day.date, read(day)]));
      const events = {
        1: flags(day => day.followThrough[1]),
        1.25: flags(day => day.followThrough[1.25]),
        1.7: flags(day => day.followThrough[1.7]),
        distributionCluster: flags(day => day.distributionCluster),
        deskUpVolume: new Map(volumeDays.map(day => [day.date, day.tenToOne])),
      };
      return {
        symbol, historyFrom: bars[0]!.date, historyThrough: bars.at(-1)!.date,
        firstEvaluableFollowThrough: days.find(day => day.date >= from && FOLLOW_THROUGH_PCTS.some(pct => day.followThrough[pct] !== null))?.date ?? null,
        firstEvaluableDistributionCluster: days.find(day => day.date >= from && day.distributionCluster !== null)?.date ?? null,
        ...marketDirectionOutcomes(symbol, bars, spy, from, events, breadthWashout),
      };
    });
    const latest = marketDirectionReading(fundDays, volumeDays);
    return { version: 2, descriptiveOnly: true, requestedFrom: REQUESTED_FROM, from, recentFrom: RECENT_DIRECTION_FROM, through,
      calendar: "SPY stored daily sessions", settledThrough, followThroughThresholdsPct: FOLLOW_THROUGH_PCTS,
      correctionFilter: "house filter: close at least 10% below the prior 252-session closing high",
      fundVolumeBasis: "each fund's own volume stands in for exchange volume",
      distributionBasis: "simplified house variant of the distribution count", upVolume,
      washout: { benchmark: regimeBenchmark, parameters: regime.parameters, coverage: regime.coverage, detected: breadthWashout.size },
      latest, funds };
  });
}

if (import.meta.main) console.log(JSON.stringify(runMarketDirectionStudy(), null, 2));

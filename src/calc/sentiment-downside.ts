import { MORNING_RED_LEVELS, type MorningWarningRow } from "../morning-warning";
import type { Series } from "../data/fred";
import type { Bar } from "../data/bars";
const dayMs = 864e5;
const round = (n: number) => Math.round(n * 1000) / 1000;
/** Numeric distance does not replace the switch's event count or sustained-oil condition. */
export function downsideWarningRows(rows: MorningWarningRow[], got: ReadonlyMap<string, Series>) {
  return rows.map(row => {
    const obs = got.get(row.id)?.obs ?? [];
    const level = MORNING_RED_LEVELS[row.id];
    const isRate = row.id === "DFF", count = row.qualifyingRises?.length;
    const target = row.date ? new Date(Date.parse(row.date) - 28 * dayMs).toISOString().slice(0, 10) : null;
    const baseline = target ? obs.findLast(o => o.date <= target) : undefined;
    const usable = baseline && target && Date.parse(target) - Date.parse(baseline.date) <= 14 * dayMs;
    const units = ["DFF", "DGS10", "BAMLH0A0HYM2", "SAHMREALTIME"].includes(row.id) ? "percentage points" : row.units;
    const trend = usable && row.value !== null && row.date ? { from: baseline.date, through: row.date, fromValue: baseline.value, value: row.value,
      change: round(row.value - baseline.value), units, calendarDays: Math.round((Date.parse(row.date) - Date.parse(baseline.date)) / dayMs) }
      : { unavailable: "No comparable reading about four weeks before the current observation." };
    return { id: row.id, label: row.label, value: row.value, units: row.units, date: row.date, source: row.source, state: row.state,
      ...(row.unavailable ? { unavailable: row.unavailable } : {}),
      redLine: isRate ? { threshold: 1, operator: ">=", units: "qualifying rises", condition: "At least one discrete effective-rate rise of 0.20 percentage points or more in the last 90 calendar days, including the rise day; not a rate-level threshold." }
        : { ...level, ...(row.id === "DCOILWTICO" ? { condition: "All five latest published official spot readings must be strictly above 100 USD/barrel." } : {}) },
      distanceToRed: { value: isRate ? count === undefined ? null : 1 - count : row.value === null || !level ? null : round(level.threshold - row.value),
        units: isRate ? "qualifying rises" : level?.units ?? row.units, basis: "Threshold minus current level/count; negative means beyond the numeric line. Strictness and any sustained-observation condition still apply." },
      ...(isRate ? { qualifyingRiseCount: count ?? null, qualifyingRises: row.qualifyingRises ?? null, windowStart: row.windowStart ?? null } : {}),
      ...(row.id === "DCOILWTICO" ? { lastFiveAboveLine: row.evidence?.filter(o => o.value > MORNING_RED_LEVELS.DCOILWTICO!.threshold).length ?? null } : {}), trend };
  });
}
/** All dates come from the cap-weight fund's calendar: missing equal-weight sessions never shorten a window. */
export function carrierPair(equalSymbol: string, capSymbol: string, equalInput: Bar[], capInput: Bar[]) {
  const valid = (rows: Bar[]) => [...new Map(rows.filter(b => b.complete !== false && b.close > 0 && Number.isFinite(b.close)).map(b => [b.date, b])).values()].sort((a, b) => a.date.localeCompare(b.date));
  const cap = valid(capInput), equal = new Map(valid(equalInput).map(b => [b.date, b])), latest = cap.at(-1);
  return { equalWeight: equalSymbol, capWeight: capSymbol, asOf: latest?.date ?? null,
    windows: [20, 60].map(sessions => {
      const calendar = cap.slice(-sessions - 1), from = calendar[0]?.date ?? null;
      if (calendar.length !== sessions + 1 || !latest) return { sessions, from, through: latest?.date ?? null, unavailable: "Cap-weight history is too short." };
      const missingDates = calendar.filter(b => !equal.has(b.date)).map(b => b.date);
      if (missingDates.length) return { sessions, from, through: latest.date, unavailable: "Equal-weight bars missing on required cap-weight sessions; no shorter or older window substituted.", missingDates };
      const firstCap = calendar[0]!, firstEqual = equal.get(firstCap.date)!, lastEqual = equal.get(latest.date)!;
      const capReturn = (latest.close / firstCap.close - 1) * 100, equalReturn = (lastEqual.close / firstEqual.close - 1) * 100;
      return { sessions, from, through: latest.date, equalReturnPct: round(equalReturn), capReturnPct: round(capReturn),
        equalMinusCapPp: round(equalReturn - capReturn), ratioChangePct: round((lastEqual.close / latest.close) / (firstEqual.close / firstCap.close) * 100 - 100),
        sources: { equal: [...new Set(calendar.map(b => equal.get(b.date)!.provenance?.source ?? "unknown"))], cap: [...new Set(calendar.map(b => b.provenance?.source ?? "unknown"))] },
        adjustmentBases: { equal: [...new Set(calendar.map(b => equal.get(b.date)!.provenance?.adjustment ?? "unknown"))], cap: [...new Set(calendar.map(b => b.provenance?.adjustment ?? "unknown"))] } };
    }), method: "20/60 stored cap-fund sessions with every equal-fund date required. Both price returns, equal minus cap in percentage points, and change in the equal/cap price ratio. Relative leadership is not a causal index-contribution or flow attribution." };
}

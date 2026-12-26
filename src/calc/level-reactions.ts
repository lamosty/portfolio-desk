import type { Bar } from "../data/bars";
import { zigzag, atrSeries } from "./chart-patterns";

export type LevelReaction = {
  swing: string; knownDate: string; family: "fibonacci" | "support" | "resistance";
  label: string; kind: "real" | "placebo"; level: number; direction: 1 | -1;
  status: "turn" | "break" | "unresolved" | "untouched" | "left_censored" | "incomplete" | "missing_ohlc" | "gap_through" | "right_censored";
  touchDate?: string; touchIndex?: number; atrAtTouch?: number; resolvedDate?: string;
};

/** Causal first-touch study, callable on one symbol. A major leg is >=5 sessions and
 * >=4 Wilder ATR(14) at its endpoint, using the same confirmed, close-based zigzag.
 * Fib retracements (38.2/50/61.8%, with 30/45/55/70% placebos) become observable only
 * on endpoint confirmation. A level already touched/crossed during the confirmation
 * delay is left-censored, never relabelled as a fresh first touch later.
 *
 * A confirmed major high/low is watched as resistance/support after confirmation;
 * placebos are +/-1 confirmation-day ATR from that closing-price pivot. Initial
 * departure from the pivot is not a retest. All levels expire after 60 sessions.
 *
 * First touch requires candle range to include the level, approached from its expected
 * side at the prior close and not opening through it. Open-through/retest candles are
 * gap-throughs, even if their range later contains the level. Missing opens exclude
 * the observation rather than certifying an approach.
 * Freeze ATR at the close BEFORE touch. Look at touch-day close and the next 5 closes:
 * the first close >=1 ATR back in the expected direction is a turn; >=1 ATR through
 * the level is a break. First resolution wins; no resolution is a separate outcome.
 * A full 5-session forward window is required even if a turn/break happens sooner.
 */
export function levelReactions(input: Bar[]): LevelReaction[] {
  const bars = input.filter(b => b.complete !== false), volatility = atrSeries(bars), points = zigzag(bars, volatility), results: LevelReaction[] = [];
  const observe = (base: Omit<LevelReaction, "status">, known: number, pivot: number, fib: boolean) => {
    const record: LevelReaction = { ...base, status: "untouched" }, side = base.direction, level = base.level;
    const valid = (i: number) => bars[i]!.high !== undefined && bars[i]!.low !== undefined && bars[i]!.open !== undefined && Number.isFinite(bars[i]!.open) && bars[i]!.open! > 0;
    const touches = (i: number) => bars[i]!.low! <= level && bars[i]!.high! >= level;
    if (fib) for (let i = pivot + 1; i <= known; i++) {
      if (!valid(i)) { record.status = "missing_ohlc"; results.push(record); return; }
      if (touches(i) || side * (bars[i]!.close - level) <= 0) { record.status = "left_censored"; results.push(record); return; }
    }
    for (let i = known + 1; i < bars.length && i <= known + 60; i++) {
      if (!valid(i)) { record.status = "missing_ohlc"; break; }
      if (side * (bars[i - 1]!.close - level) <= 0 || side * (bars[i]!.open! - level) < 0 || (!touches(i) && side * (bars[i]!.close - level) < 0)) { record.status = "gap_through"; break; }
      if (!touches(i)) continue;
      record.touchDate = bars[i]!.date; record.touchIndex = i;
      const a = volatility[i - 1];
      if (!(a && a > 0)) { record.status = "missing_ohlc"; break; }
      record.atrAtTouch = a;
      if (i + 5 >= bars.length) { record.status = "incomplete"; break; }
      record.status = "unresolved";
      for (let j = i; j <= i + 5; j++) {
        const distance = side * (bars[j]!.close - level);
        if (distance >= a) { record.status = "turn"; record.resolvedDate = bars[j]!.date; break; }
        if (distance <= -a) { record.status = "break"; record.resolvedDate = bars[j]!.date; break; }
      }
      break;
    }
    if (record.status === "untouched" && bars.length <= known + 60) record.status = "right_censored";
    results.push(record);
  };
  for (let j = 1; j < points.length; j++) {
    const start = points[j - 1]!, end = points[j]!, size = Math.abs(end.price - start.price), a = volatility[end.index], atConfirmation = volatility[end.confirmed];
    if (end.index - start.index < 5 || !a || size < 4 * a || !atConfirmation) continue;
    const direction = start.kind === "low" ? 1 : -1, swing = `${bars[start.index]!.date}/${bars[end.index]!.date}`, knownDate = bars[end.confirmed]!.date;
    for (const ratio of [.382, .5, .618, .3, .45, .55, .7]) {
      observe({ swing, knownDate, family: "fibonacci", label: `${Math.round(ratio * 1000) / 10}%`, kind: [.382, .5, .618].includes(ratio) ? "real" : "placebo", level: end.price - direction * ratio * size, direction }, end.confirmed, end.index, true);
    }
    const family = end.kind === "low" ? "support" : "resistance", turn = end.kind === "low" ? 1 : -1;
    for (const offset of [0, -1, 1]) observe({ swing, knownDate, family, label: offset === 0 ? "prior pivot" : `${offset > 0 ? "+" : ""}${offset} ATR`, kind: offset === 0 ? "real" : "placebo", level: end.price + offset * atConfirmation, direction: turn }, end.confirmed, end.index, false);
  }
  return results;
}

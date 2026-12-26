import type { Bar } from "../data/bars";
import { atr, ema, rsi, sma } from "./indicators";

export const PATTERNS = ["double_bottom", "double_top", "inverse_head_shoulders", "head_shoulders", "fibonacci_bull", "fibonacci_bear", "ichimoku_bull", "ichimoku_bear", "macd_bull", "macd_bear", "bollinger_bull", "bollinger_bear", "golden_cross", "death_cross", "anchored_vwap_bull", "anchored_vwap_bear", "rsi_recovery"] as const;
export type Pattern = typeof PATTERNS[number];
export type TradeLevels = { structuralInvalidation: number | null; structuralInvalidationBasis: string; trigger: number; invalidation: number | null; target: number | null; triggerBasis: string; invalidationBasis: string; targetBasis: string | null };
export type ChartSignal = { pattern: Pattern; direction: 1 | -1; date: string; index: number; evidence: Record<string, number | string>; levels: TradeLevels };
export type Swing = { kind: "low" | "high"; index: number; price: number; confirmed: number };

function emaSeries(values: number[], n: number): (number | undefined)[] {
  const out: (number | undefined)[] = Array(values.length).fill(undefined);
  if (values.length >= n) out[n - 1] = ema(values.slice(0, n), n);
  for (let i = n; i < values.length; i++) out[i] = values[i]! * (2 / (n + 1)) + out[i - 1]! * (1 - 2 / (n + 1));
  return out;
}
export function atrSeries(bars: Bar[]): (number | undefined)[] {
  const out: (number | undefined)[] = Array(bars.length).fill(undefined);
  if (bars.length > 14) out[14] = atr(bars.slice(0, 15));
  for (let i = 15; i < bars.length; i++) {
    const b = bars[i]!;
    if (out[i - 1] !== undefined && b.high !== undefined && b.low !== undefined) out[i] = (out[i - 1]! * 13 + Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1]!.close), Math.abs(b.low - bars[i - 1]!.close))) / 14;
  }
  return out;
}

/** Close-based zigzag avoids guessing the order of a daily candle's high and low. A pivot
 * becomes known only after a CLOSE reverses by 2 Wilder ATR(14), using the previous day's
 * ATR. Equal extremes keep the first date. No unfinished endpoint is returned. */
export function zigzag(bars: Bar[], volatility = atrSeries(bars)): Swing[] {
  const swings: Swing[] = [];
  let direction = 0, extreme = 14, low = 14, high = 14;
  for (let i = 15; i < bars.length; i++) {
    const threshold = 2 * (volatility[i - 1] ?? NaN), c = bars[i]!.close;
    if (!(threshold > 0)) continue;
    if (!direction) {
      if (c < bars[low]!.close) low = i;
      if (c > bars[high]!.close) high = i;
      if (i > low && c - bars[low]!.close >= threshold) { swings.push({ kind: "low", index: low, price: bars[low]!.close, confirmed: i }); direction = 1; extreme = i; }
      else if (i > high && bars[high]!.close - c >= threshold) { swings.push({ kind: "high", index: high, price: bars[high]!.close, confirmed: i }); direction = -1; extreme = i; }
    } else {
      if (direction * (c - bars[extreme]!.close) > 0) extreme = i;
      if (i > extreme && direction * (bars[extreme]!.close - c) >= threshold) {
        swings.push({ kind: direction === 1 ? "high" : "low", index: extreme, price: bars[extreme]!.close, confirmed: i });
        direction *= -1; extreme = i;
      }
    }
  }
  return swings;
}

/** Visible 9/26/52 cloud on a daily bar, from spans calculated 26 sessions earlier. */
export function ichimokuCloud(bars: Bar[], index = bars.length - 1) {
  const source = index - 26;
  const midpoint = (n: number) => {
    if (source < n - 1) return undefined;
    const w = bars.slice(source - n + 1, source + 1);
    if (w.some(b => b.high === undefined || b.low === undefined)) return undefined;
    return (Math.max(...w.map(b => b.high!)) + Math.min(...w.map(b => b.low!))) / 2;
  };
  const tenkan = midpoint(9), kijun = midpoint(26), spanB = midpoint(52);
  if (tenkan === undefined || kijun === undefined || spanB === undefined) return undefined;
  const spanA = (tenkan + kijun) / 2;
  return { top: Math.max(spanA, spanB), bottom: Math.min(spanA, spanB) };
}

/** Population bands used by both the event detector and the current chart context. */
export function bollingerBands(closes: number[]) {
  const w = closes.slice(-20), mean = sma(w, 20);
  if (mean === undefined) return undefined;
  const sd = Math.sqrt(w.reduce((s, x) => s + (x - mean) ** 2, 0) / 20);
  return { mean, sd, upper: mean + 2 * sd, lower: mean - 2 * sd, width: 4 * sd / mean };
}

/** Major swing uses exactly the 5-session / 4-ATR endpoint test used by the detectors. */
export function majorSwingLegs(bars: Bar[]) {
  const volatility = atrSeries(bars), pivots = zigzag(bars, volatility);
  return pivots.flatMap((end, i) => {
    const start = pivots[i - 1];
    return start && end.index - start.index >= 5 && Math.abs(end.price - start.price) >= 4 * (volatility[end.index] ?? Infinity) ? [{ start, end }] : [];
  });
}

/** Input is ascending, settled daily bars. Missing OHLC disables OHLC-dependent features;
 * missing volume disables VWAP for the entire anchor window. Partial bars never participate. */
export function chartPatterns(input: Bar[]): ChartSignal[] {
  const bars = input.filter(b => b.complete !== false);
  if (bars.some((b, i) => !Number.isFinite(b.close) || b.close <= 0 || (i > 0 && b.date <= bars[i - 1]!.date))) throw new Error("Patterns require positive closes and strictly ascending unique dates.");
  const closes = bars.map(b => b.close), volatility = atrSeries(bars), swings = zigzag(bars, volatility), known: Swing[] = [], signals: ChartSignal[] = [], used = new Set<string>();
  const fast = emaSeries(closes, 12), slow = emaSeries(closes, 26), macd = closes.map((_, i) => fast[i] === undefined || slow[i] === undefined ? undefined : fast[i]! - slow[i]!);
  const macdSignal = emaSeries(macd.slice(25) as number[], 9);
  const widths: (number | undefined)[] = [], cloud: ({ top: number; bottom: number } | undefined)[] = [];
  const pv = [0], volume = [0], badVolume = [0];
  for (const b of bars) {
    const valid = b.high !== undefined && b.low !== undefined && b.volume !== undefined && Number.isFinite(b.volume) && b.volume >= 0 && b.volumeComplete !== false;
    pv.push(pv.at(-1)! + (valid ? (b.high! + b.low! + b.close) / 3 * b.volume! : 0)); volume.push(volume.at(-1)! + (valid ? b.volume! : 0)); badVolume.push(badVolume.at(-1)! + (valid ? 0 : 1));
  }
  const add = (pattern: Pattern, direction: 1 | -1, index: number, evidence: ChartSignal["evidence"] = {}, key = `${pattern}:${index}`, references: Partial<TradeLevels> = {}) => {
    // Oscillators and average crosses have no fixed price trigger or measured move.
    // For them expose the confirmation close, plus a causal swing/candle invalidation
    // reference, explicitly labelled. These references are not backtested trading stops.
    const close = bars[index]!.close, pivot = known.findLast(p => p.kind === (direction === 1 ? "low" : "high") && direction * (close - p.price) > 0);
    const candle = direction === 1 ? bars[index]!.low : bars[index]!.high;
    const fallback = candle ?? (volatility[index] ? close - direction * volatility[index]! : null);
    const levels: TradeLevels = { structuralInvalidation: null, structuralInvalidationBasis: "", trigger: close, invalidation: pivot?.price ?? fallback, target: null, triggerBasis: "confirmation close; indicator crossing has no fixed price trigger", invalidationBasis: pivot ? "last confirmed swing on the opposite side of price" : "signal candle extreme, or one ATR if OHLC unavailable", targetBasis: null, ...references };
    // Preserve the chart reference, but never present an already breached/equal level
    // as usable trade risk. Flat cloud boundaries can equal each other; protection is
    // judged against the confirmation close, not against the trigger boundary.
    const reference = levels.invalidation;
    levels.structuralInvalidation = reference;
    levels.structuralInvalidationBasis = levels.invalidationBasis;
    if (reference === null) levels.invalidationBasis = "Unavailable: no confirmed protective swing, candle extreme or ATR.";
    else if (!Number.isFinite(reference) || direction * (close - reference) <= 0) {
      levels.invalidation = null;
      levels.invalidationBasis = `Unavailable: ${levels.structuralInvalidationBasis} is not strictly ${direction === 1 ? "below" : "above"} the confirmation close.`;
    }
    if (!used.has(key)) { used.add(key); signals.push({ pattern, direction, date: bars[index]!.date, index, evidence, levels }); }
  };
  let cursor = 0, squeeze = -Infinity, previousRsi: number | undefined;
  for (let i = 0; i < bars.length; i++) {
    while (swings[cursor]?.confirmed === i) known.push(swings[cursor++]!);
    const c = closes[i]!, prev = closes[i - 1];
    // Double turns: three alternating confirmed pivots, matching outer closes within 3%,
    // at least 5 sessions between bottoms/tops, 120-session maximum formation, 40-session
    // break deadline. The intervening peak/trough must be at least 2 ATR from both turns.
    const three = known.slice(-3);
    if (three.length === 3) {
      const [l, m, r] = three as [Swing, Swing, Swing], sign = l.kind === "low" ? 1 : -1;
      const valid = r.index - l.index >= 5 && r.index - l.index <= 120 && i - r.index <= 40 && Math.abs(l.price / r.price - 1) <= .03 && Math.min(sign * (m.price - l.price), sign * (m.price - r.price)) >= 2 * (volatility[m.index] ?? Infinity);
      const intact = closes.slice(r.index, i + 1).every(x => sign * (x - (sign === 1 ? Math.min(l.price, r.price) * .97 : Math.max(l.price, r.price) * 1.03)) >= 0);
      if (valid && intact && prev !== undefined && sign * (prev - m.price) <= 0 && sign * (c - m.price) > 0) add(sign === 1 ? "double_bottom" : "double_top", sign, i, { neckline: m.price, firstPivot: bars[l.index]!.date, lastPivot: bars[r.index]!.date }, `double:${l.index}:${r.index}`, { trigger: m.price, invalidation: sign === 1 ? Math.min(l.price, r.price) : Math.max(l.price, r.price), target: m.price + sign * Math.abs(m.price - (sign === 1 ? Math.min(l.price, r.price) : Math.max(l.price, r.price))), triggerBasis: "middle pivot neckline", invalidationBasis: "outermost of the two turns", targetBasis: "neckline plus pattern height in the break direction" });
    }
    // Head and shoulders: five alternating confirmed pivots; shoulders within 3%, head
    // at least 1 ATR beyond both shoulders, each side >=5 sessions, total <=150 sessions.
    // Neckline joins the two intervening pivots and is extrapolated to each break date;
    // its two prices must be within 10%. Confirm only a fresh close through that line.
    const five = known.slice(-5);
    if (five.length === 5) {
      const [l, n1, h, n2, r] = five as [Swing, Swing, Swing, Swing, Swing], sign = l.kind === "low" ? 1 : -1;
      const line = (day: number) => n1.price + (n2.price - n1.price) * (day - n1.index) / (n2.index - n1.index);
      const valid = Math.abs(l.price / r.price - 1) <= .03 && Math.abs(n1.price / n2.price - 1) <= .1 && sign * (Math.min(sign * l.price, sign * r.price) * sign - h.price) >= (volatility[h.index] ?? Infinity) && h.index - l.index >= 5 && r.index - h.index >= 5 && r.index - l.index <= 150 && i - r.index <= 40;
      const intact = closes.slice(r.index, i + 1).every(x => sign * (x - h.price) >= 0);
      if (valid && intact && prev !== undefined && sign * (prev - line(i - 1)) <= 0 && sign * (c - line(i)) > 0) add(sign === 1 ? "inverse_head_shoulders" : "head_shoulders", sign, i, { neckline: line(i), head: h.price }, `head:${l.index}:${r.index}`, { trigger: line(i), invalidation: r.price, target: line(i) + sign * Math.abs(line(h.index) - h.price), triggerBasis: "neckline projected to confirmation day", invalidationBasis: "right shoulder", targetBasis: "neckline plus head-to-neckline height in the break direction" });
    }
    // Fibonacci hold: most recent completed leg spans >=5 sessions and >=4 ATR at
    // its endpoint. Within 20 sessions of that endpoint, a close enters the inclusive
    // 38.2–61.8% retracement zone, then crosses out of 38.2% within 5 sessions. A close
    // beyond 61.8% invalidates the hold. Each completed leg can confirm once.
    for (const kind of ["high", "low"] as const) {
      const endIndex = known.findLastIndex((p, j) => p.kind === kind && j > 0);
      if (endIndex < 1) continue;
      const start = known[endIndex - 1]!, end = known[endIndex]!, sign = start.kind === "low" ? 1 : -1, length = Math.abs(end.price - start.price), near = end.price - sign * .382 * length, far = end.price - sign * .618 * length;
      const since = Math.max(end.index + 1, i - 5), touched = closes.slice(since, i).some(x => sign * (x - near) <= 0 && sign * (x - far) >= 0);
      if (end.index - start.index >= 5 && length >= 4 * (volatility[end.index] ?? Infinity) && i - end.index <= 20 && touched && closes.slice(end.index + 1, i + 1).every(x => sign * (x - far) >= 0) && prev !== undefined && sign * (prev - near) <= 0 && sign * (c - near) > 0) add(sign === 1 ? "fibonacci_bull" : "fibonacci_bear", sign, i, { level382: near, level618: far }, `fib:${start.index}:${end.index}`, { trigger: near, invalidation: far, target: end.price, triggerBasis: "38.2% retracement", invalidationBasis: "61.8% retracement", targetBasis: "prior swing extreme; not a measured-move projection" });
    }
    // Standard 9/26/52 Ichimoku. Today's visible spans were computed 26 sessions ago,
    // including that day's candle. Cross requires yesterday inside/beyond the opposite
    // side of the appropriate boundary and today's close strictly outside today's cloud.
    cloud[i] = ichimokuCloud(bars, i);
    if (cloud[i]) {
      if (cloud[i - 1] && prev !== undefined) {
        if (prev <= cloud[i - 1]!.top && c > cloud[i]!.top) add("ichimoku_bull", 1, i, {}, undefined, { trigger: cloud[i]!.top, invalidation: cloud[i]!.bottom, triggerBasis: "visible cloud top", invalidationBasis: "visible cloud bottom" });
        if (prev >= cloud[i - 1]!.bottom && c < cloud[i]!.bottom) add("ichimoku_bear", -1, i, {}, undefined, { trigger: cloud[i]!.bottom, invalidation: cloud[i]!.top, triggerBasis: "visible cloud bottom", invalidationBasis: "visible cloud top" });
      }
    }
    // MACD uses SMA-seeded EMA(12)-EMA(26), with EMA(9) of that line. Both today's
    // MACD and signal line must be below zero for bulls, above zero for bears.
    // Ignore line differences smaller than 1e-10 of price to suppress rounding crosses.
    const ms = macdSignal[i - 25], ps = macdSignal[i - 26], m = macd[i], pm = macd[i - 1];
    if (ms !== undefined && ps !== undefined && m !== undefined && pm !== undefined) {
      if (m - ms > c * 1e-10 && pm - ps <= c * 1e-10 && m < 0 && ms < 0) add("macd_bull", 1, i, { macd: m, signalLine: ms });
      if (ms - m > c * 1e-10 && ps - pm <= c * 1e-10 && m > 0 && ms > 0) add("macd_bear", -1, i, { macd: m, signalLine: ms });
    }
    // Bollinger: 20 closes, population standard deviation, +/-2 SD. Arm when relative
    // width is the minimum of 126 FULL width observations (ties included); a close
    // outside its current band in the NEXT 1–5 sessions confirms and consumes the arm.
    if (i >= 19) {
      const { mean, sd, width } = bollingerBands(closes.slice(i - 19, i + 1))!;
      widths[i] = width;
      if (i > squeeze && i - squeeze <= 5 && (c > mean + 2 * sd || c < mean - 2 * sd)) { const sign = c > mean ? 1 : -1; add(sign === 1 ? "bollinger_bull" : "bollinger_bear", sign, i, { squeezeDate: bars[squeeze]!.date }, undefined, { trigger: mean + sign * 2 * sd, invalidation: mean, triggerBasis: "20-session band at confirmation", invalidationBasis: "20-session middle band" }); squeeze = -Infinity; }
      if (i >= 144 && widths[i]! <= Math.min(...widths.slice(i - 125, i + 1) as number[])) squeeze = i;
    }
    // Golden/death cross: fresh strict crossing of SMA50 against SMA200, requiring
    // both averages on the previous session (earliest confirmation is session 201).
    if (i >= 200) {
      const difference = sma(closes.slice(0, i + 1), 50)! - sma(closes.slice(0, i + 1), 200)!, prior = sma(closes.slice(0, i), 50)! - sma(closes.slice(0, i), 200)!;
      if (difference > 0 && prior <= 0) add("golden_cross", 1, i, { sma50: sma(closes.slice(0, i + 1), 50)!, sma200: sma(closes.slice(0, i + 1), 200)! });
      if (difference < 0 && prior >= 0) add("death_cross", -1, i, { sma50: sma(closes.slice(0, i + 1), 50)!, sma200: sma(closes.slice(0, i + 1), 200)! });
    }
    // Anchored VWAP: latest confirmed low/high whose preceding leg is >=4 ATR and
    // >=5 sessions. Daily typical price * observed volume from pivot through today.
    // The anchor must already be known yesterday: changing anchors cannot itself make
    // a cross. Require yesterday STRICTLY below/above its VWAP, then strictly reclaim.
    for (const kind of ["low", "high"] as const) {
      const anchorIndex = known.findLastIndex((p, j) => p.kind === kind && j > 0 && p.index - known[j - 1]!.index >= 5 && Math.abs(p.price - known[j - 1]!.price) >= 4 * (volatility[p.index] ?? Infinity));
      const p = known[anchorIndex];
      if (!p || p.confirmed >= i || badVolume[i + 1]! !== badVolume[p.index]!) continue;
      const value = (day: number) => (pv[day + 1]! - pv[p.index]!) / (volume[day + 1]! - volume[p.index]!);
      const now = value(i), before = value(i - 1), sign = kind === "low" ? 1 : -1;
      if (prev !== undefined && sign * (prev - before) < 0 && sign * (c - now) > 0) add(sign === 1 ? "anchored_vwap_bull" : "anchored_vwap_bear", sign, i, { anchorDate: bars[p.index]!.date, anchorPrice: p.price, vwap: now }, undefined, { trigger: now, invalidation: p.price, triggerBasis: "daily anchored VWAP", invalidationBasis: "confirmed anchor swing extreme" });
    }
    // Wilder RSI(14): yesterday strictly below 30, today strictly above 30.
    const currentRsi = rsi(closes.slice(0, i + 1));
    if (currentRsi !== undefined && previousRsi !== undefined && previousRsi < 30 && currentRsi > 30) add("rsi_recovery", 1, i, { rsi: currentRsi });
    previousRsi = currentRsi;
  }
  return signals;
}

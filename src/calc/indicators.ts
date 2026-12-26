import type { Bar } from "../data/bars";

// Plain, textbook indicators. Every function works on a date-ascending bar array and returns
// undefined when there is not enough history, so callers can show "n/a" instead of guessing.

export const round = (x: number | undefined, d = 2) => (x === undefined || !Number.isFinite(x) ? undefined : Math.round(x * 10 ** d) / 10 ** d);

export function sma(values: number[], n: number): number | undefined {
  if (values.length < n) return undefined;
  let s = 0;
  for (let i = values.length - n; i < values.length; i++) s += values[i]!;
  return s / n;
}

export function ema(values: number[], n: number): number | undefined {
  if (values.length < n) return undefined;
  const k = 2 / (n + 1);
  let e = sma(values.slice(0, n), n)!;
  for (let i = n; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

/** Wilder RSI. */
export function rsi(values: number[], n = 14): number | undefined {
  if (values.length < n + 1) return undefined;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Wilder ATR. */
export function atr(b: Bar[], n = 14): number | undefined {
  if (b.length < n + 1) return undefined;
  if (b.slice(1).some((x) => x.high === undefined || x.low === undefined)) return undefined;
  const tr = (i: number) => Math.max(b[i]!.high! - b[i]!.low!, Math.abs(b[i]!.high! - b[i - 1]!.close), Math.abs(b[i]!.low! - b[i - 1]!.close));
  let a = 0;
  for (let i = 1; i <= n; i++) a += tr(i);
  a /= n;
  for (let i = n + 1; i < b.length; i++) a = (a * (n - 1) + tr(i)) / n;
  return a;
}

/** Percent change over the last n sessions. */
export function ret(values: number[], n: number): number | undefined {
  if (values.length < n + 1) return undefined;
  return (values.at(-1)! / values.at(-1 - n)! - 1) * 100;
}

/** Percent change since the last close of the prior calendar year. */
export function ytd(b: Bar[]): number | undefined {
  const last = b.at(-1);
  if (!last) return undefined;
  const year = last.date.slice(0, 4);
  const prior = [...b].reverse().find((x) => x.date.slice(0, 4) < year);
  return prior ? (last.close / prior.close - 1) * 100 : undefined;
}

export type Level = { price: number; kind: "support" | "resistance"; touches: number; lastTouch: string; distancePct: number };

/**
 * Support/resistance from swing pivots: a pivot high/low is the extreme of a 5-bar-each-side window
 * over the last year; pivots within half an ATR are merged. Returns the nearest levels on each side.
 */
export function levels(b: Bar[], maxEach = 3): Level[] | undefined {
  const recent = b.slice(-260);
  if (recent.some((x) => x.high === undefined || x.low === undefined)) return undefined;
  const a = atr(b);
  if (b.length >= 15 && a === undefined) return undefined;
  const last = recent.at(-1)?.close;
  if (!last || recent.length < 30 || !a) return [];
  const w = 5;
  const pivots: { price: number; date: string }[] = [];
  for (let i = w; i < recent.length - w; i++) {
    const win = recent.slice(i - w, i + w + 1);
    const x = recent[i]!;
    if (x.high === Math.max(...win.map((y) => y.high!))) pivots.push({ price: x.high!, date: x.date });
    if (x.low === Math.min(...win.map((y) => y.low!))) pivots.push({ price: x.low!, date: x.date });
  }
  const clusters: { price: number; touches: number; lastTouch: string }[] = [];
  for (const p of pivots.sort((x, y) => x.price - y.price)) {
    const c = clusters.at(-1);
    if (c && p.price - c.price <= a * 0.5) {
      c.price = (c.price * c.touches + p.price) / (c.touches + 1);
      c.touches += 1;
      if (p.date > c.lastTouch) c.lastTouch = p.date;
    } else clusters.push({ price: p.price, touches: 1, lastTouch: p.date });
  }
  const toLevel = (c: (typeof clusters)[number], kind: Level["kind"]): Level => ({
    price: round(c.price)!,
    kind,
    touches: c.touches,
    lastTouch: c.lastTouch,
    distancePct: round((c.price / last - 1) * 100)!,
  });
  const below = clusters.filter((c) => c.price < last).sort((x, y) => y.price - x.price).slice(0, maxEach).map((c) => toLevel(c, "support"));
  const above = clusters.filter((c) => c.price > last).sort((x, y) => x.price - y.price).slice(0, maxEach).map((c) => toLevel(c, "resistance"));
  return [...above.reverse(), ...below];
}

export type Snapshot = {
  asOf: string;
  close: number;
  chg1d?: number;
  chg5d?: number;
  chg20d?: number;
  chg60d?: number;
  ytd?: number;
  vsSma20?: number;
  vsSma50?: number;
  vsSma200?: number;
  trend: "up" | "down" | "mixed" | "n/a";
  rsi14?: number;
  atrPct?: number;
  rvol20?: number;
  from52wHigh?: number;
  from52wLow?: number;
  /** The 52-week high and the deepest low since it: the numbers to quote for "it fell X% from the high". */
  pullbackFromHigh?: { high: number; highDate: string; low: number; lowDate: string; deepestPct: number };
};

/** One-line technical state of a symbol. Trend "up" = EMA8 > EMA21 > EMA50 > EMA200. */
export function snapshot(b: Bar[]): Snapshot | undefined {
  const last = b.at(-1);
  if (!last) return undefined;
  const c = b.map((x) => x.close);
  const pct = (ref: number | undefined) => (ref ? round((last.close / ref - 1) * 100) : undefined);
  const e = [ema(c, 8), ema(c, 21), ema(c, 50), ema(c, 200)];
  let trend: Snapshot["trend"] = "n/a";
  if (e.every((x) => x !== undefined)) {
    const [a, b1, c1, d] = e as number[];
    trend = a! > b1! && b1! > c1! && c1! > d! ? "up" : a! < b1! && b1! < c1! && c1! < d! ? "down" : "mixed";
  }
  const year = b.slice(-252);
  const highs = year.every((x) => x.high !== undefined);
  const lows = year.every((x) => x.low !== undefined);
  const peak = highs ? year.reduce((best, x) => (x.high! > best.high! ? x : best), year[0]!) : undefined;
  const sincePeak = peak ? year.slice(year.indexOf(peak)) : [];
  const trough = peak && sincePeak.every((x) => x.low !== undefined)
    ? sincePeak.reduce((low, x) => (x.low! < low.low! ? x : low), peak) : undefined;
  const volumeWindow = b.slice(-21);
  const avgVol = volumeWindow.length === 21 && volumeWindow.every((x) => x.volume !== undefined)
    ? sma(volumeWindow.slice(0, -1).map((x) => x.volume!), 20) : undefined;
  const a14 = atr(b);
  return {
    asOf: last.date,
    close: round(last.close)!,
    chg1d: round(ret(c, 1)),
    chg5d: round(ret(c, 5)),
    chg20d: round(ret(c, 20)),
    chg60d: round(ret(c, 60)),
    ytd: round(ytd(b)),
    vsSma20: pct(sma(c, 20)),
    vsSma50: pct(sma(c, 50)),
    vsSma200: pct(sma(c, 200)),
    trend,
    rsi14: round(rsi(c), 1),
    atrPct: a14 ? round((a14 / last.close) * 100) : undefined,
    rvol20: avgVol ? round(last.volume! / avgVol) : undefined,
    from52wHigh: pct(peak?.high),
    from52wLow: lows ? pct(Math.min(...year.map((x) => x.low!))) : undefined,
    pullbackFromHigh: peak && trough ? { high: round(peak.high)!, highDate: peak.date, low: round(trough.low)!, lowDate: trough.date, deepestPct: round((trough.low! / peak.high! - 1) * 100)! } : undefined,
  };
}

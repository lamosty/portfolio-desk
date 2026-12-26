import type { Bar } from "../data/bars";
import { bollingerBands, chartPatterns, ichimokuCloud, majorSwingLegs } from "./chart-patterns";
import { round, rsi } from "./indicators";

/** Chart references only. Daily VWAP uses typical price times observed volume; the
 * entire anchor window must be valid. No missing-volume repair or intraday inference. */
function dailyVwap(bars: Bar[], anchor: number) {
  let weighted = 0, volume = 0;
  for (const b of bars.slice(anchor)) {
    if (b.high === undefined || b.low === undefined || b.volume === undefined || b.volumeComplete === false || !Number.isFinite(b.volume) || b.volume < 0) return null;
    weighted += (b.high + b.low + b.close) / 3 * b.volume; volume += b.volume;
  }
  return volume > 0 ? weighted / volume : null;
}

/** All dates are observed, completed local sessions. Signal levels retain their
 * confirmation-date meaning; current references use only the latest completed bar. */
export function chartContext(input: Bar[]) {
  const bars = input.filter(b => b.complete !== false), last = bars.at(-1);
  const signals = chartPatterns(bars).filter(s => s.index >= bars.length - 20);
  if (!last) return { asOf: null, close: null, sessions: 0, signals, current: null };
  const closes = bars.map(b => b.close), legs = majorSwingLegs(bars), leg = legs.at(-1), cloud = ichimokuCloud(bars);
  const anchor = (kind: "low" | "high") => {
    const pivot = legs.findLast(l => l.end.kind === kind)?.end;
    if (!pivot) return { unavailable: `No confirmed major swing ${kind}.` };
    const value = dailyVwap(bars, pivot.index);
    return { anchorDate: bars[pivot.index]!.date, confirmedDate: bars[pivot.confirmed]!.date, value,
      ...(value === null ? { unavailable: "Anchor window has missing OHLC/volume or zero total volume." } : {}) };
  };
  const widths = closes.slice(19).map((_, j) => bollingerBands(closes.slice(j, j + 20))!.width).slice(-126);
  const band = bollingerBands(closes), currentWidth = widths.at(-1);
  // Midrank among 126 complete width observations including today; ties receive half
  // weight, so a perfectly flat, identical-width history is the 50th percentile.
  const percentile = widths.length === 126 && currentWidth !== undefined ? 100 * (widths.filter(w => w < currentWidth).length + widths.filter(w => w === currentWidth).length / 2) / widths.length : null;
  return { asOf: last.date, close: last.close, sessions: bars.length, signals,
    current: {
      fibonacci: leg ? { direction: leg.end.kind === "high" ? "up" : "down", from: { date: bars[leg.start.index]!.date, price: leg.start.price }, to: { date: bars[leg.end.index]!.date, price: leg.end.price }, confirmedDate: bars[leg.end.confirmed]!.date,
        levels: Object.fromEntries([.382, .5, .618].map(ratio => [String(Math.round(ratio * 1000) / 10), leg.end.price - (leg.end.price - leg.start.price) * ratio])) } : { unavailable: "No confirmed major swing." },
      anchoredVwap: { method: "daily typical-price volume approximation", low: anchor("low"), high: anchor("high") },
      ichimoku: cloud ? { ...cloud, position: last.close > cloud.top ? "above" : last.close < cloud.bottom ? "below" : "inside" } : { unavailable: "Need 78 sessions with complete OHLC for the displaced cloud." },
      bollinger: band ? { lower: band.lower, upper: band.upper, widthPct: round(band.width * 100, 3), widthPercentile126: round(percentile ?? undefined, 1) ?? null, observations: widths.length,
        ...(percentile === null ? { unavailable: "Need 145 closes for 126 complete band widths." } : {}) } : { unavailable: "Need 20 closes for Bollinger bands." },
      rsi14: round(rsi(closes), 1) ?? null,
    } };
}

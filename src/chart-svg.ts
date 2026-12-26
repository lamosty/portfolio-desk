import type { BookLevel } from "./agreement-types";
import type { Candle, ChartRange } from "./calc/chart-range";
import type { FloorMap } from "./calc/floor-map";

export const CHART_NOTE = "No tested pattern beat random dates by more than about a point over 20 sessions in the desk study; treat these as the levels other traders watch, not forecasts.";
export type ChartInput = { symbol: string; name?: string; timeframe: "weekly" | "monthly"; candles: Candle[]; range?: ChartRange; levels?: BookLevel[]; floorMap?: FloorMap; floorRecord?: string; extended?: boolean };
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s;
const price = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: n < 100 ? 1 : 0, maximumFractionDigits: n < 100 ? 1 : 0 });
const monthYear = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const until = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function priceTicks(low: number, high: number, log: boolean): number[] {
  if (log) {
    const collect = (multipliers: number[]) => {
      const ticks: number[] = [];
      for (let exponent = Math.floor(Math.log10(low)); exponent <= Math.ceil(Math.log10(high)); exponent++) {
        for (const multiplier of multipliers) {
          const tick = multiplier * 10 ** exponent;
          if (tick >= low && tick <= high) ticks.push(tick);
        }
      }
      return ticks;
    };
    const ticks = collect([1, 2, 5]);
    // A narrow log window can contain just one major tick. Round intermediates
    // (60, 150, 300) preserve a readable axis without arbitrary decimal ticks.
    return ticks.length >= 4 ? ticks : collect([1, 1.5, 2, 3, 5, 6]);
  }
  const raw = (high - low) / 6, power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find(n => n * power >= raw) ?? 10) * power;
  return Array.from({ length: Math.max(0, Math.floor(high / step) - Math.ceil(low / step) + 1) }, (_, i) => (Math.ceil(low / step) + i) * step);
}

export function renderChartSvg(input: ChartInput): string {
  const { candles, range } = input, first = candles[0], last = candles.at(-1);
  if (!first || !last) throw new Error("No complete saved daily bars to draw.");
  const lows = candles.map(b => b.low ?? b.close), highs = candles.map(b => b.high ?? b.close);
  const low = Math.min(...lows), high = Math.max(...highs), log = high / low > 3;
  const transform = (n: number) => log ? Math.log(n) : n, base = transform(low), span = transform(high) - base || .1;
  const min = base - span * .08, max = base + span * 1.10;
  const levels = (input.levels ?? []).filter(l => l.symbol === input.symbol && (!l.until || l.until >= last.date)).map(l => {
    const relative = l.op === "dropPct" || l.op === "risePct";
    const label = `${relative ? `${l.op === "dropPct" ? "drop" : "rise"} ${price(l.level)}%` : `$${price(l.level)}`} ${l.basis === "close" ? "close" : "intraday"} line · ${clip(l.note, 40)}${l.until ? ` · until ${until(l.until)}` : ""}`;
    return { ...l, label, legend: relative || l.level < low || l.level > high };
  });
  const legend = levels.filter(l => l.legend), rows = Math.ceil(legend.length / 2), legendSize = rows ? Math.min(13, 66 / rows) : 13;
  const left = 58, right = 1040, top = 105, bottom = 578 - (input.floorRecord ? 22 : 0) - (rows ? rows * (legendSize + 3) + 6 : 0);
  const x = (date: string) => left + 8 + (Date.parse(date) - Date.parse(first.date)) / (Date.parse(last.date) - Date.parse(first.date) || 1) * (right - left - 16);
  const y = (n: number) => bottom - (transform(n) - min) / (max - min) * (bottom - top);
  const text = (xx: number, yy: number, value: string, attrs = "") => `<text x="${xx}" y="${yy}" ${attrs}>${escape(value)}</text>`;
  const line = (x1: number, y1: number, x2: number, y2: number, attrs = "") => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${attrs}/>`;
  const labels: { kind: string; anchor: number; desired: number; text: string; color: string; inside?: boolean }[] = [];
  const pieces = [`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675"><rect width="1200" height="675" fill="#101923"/><g font-family="Arial, sans-serif" font-size="14" fill="#dce6ed">`,
    text(58, 39, clip(`${input.name ? input.name + " · " : ""}${input.symbol} · ${input.timeframe}`, 85), 'font-size="26" font-weight="700"'),
    text(58, 68, `${input.extended ? "available history from" : "Saved history"} ${first.date} to ${last.date}${last.partial ? ` · this ${input.timeframe === "weekly" ? "week" : "month"}'s candle is still open` : ""}${candles.some(c => c.approximated) ? " · early months approximated from weekly" : ""} · ${log ? "log" : "linear"} price scale`, 'fill="#9eafbd" font-size="13"'),
    `<defs><clipPath id="plot"><rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}"/></clipPath></defs>`];
  for (const tick of priceTicks(log ? Math.exp(min) : min, log ? Math.exp(max) : max, log)) {
    const yy = y(tick);
    pieces.push(line(left, yy, right, yy, 'stroke="#293744"'));
    labels.push({ kind: "tick", anchor: yy, desired: yy + 5, text: price(tick), color: "#9eafbd" });
  }
  const years = candles.filter((c, i) => c.date.slice(0, 4) !== candles[i - 1]?.date.slice(0, 4));
  for (let i = 0; i < years.length; i++) {
    const candle = years[i]!, year = candle.date.slice(0, 4), next = years[i + 1];
    if (next && x(next.date) - x(candle.date) < 40) continue;
    pieces.push(line(x(candle.date), top, x(candle.date), bottom, 'stroke="#24323e"'), text(x(candle.date), bottom + 26, year, 'text-anchor="middle" fill="#9eafbd"'));
  }
  const zones = (["floor", "nextFloor", "ceiling"] as const).flatMap(kind => {
    const zone = input.floorMap?.[kind]; return zone ? [{ kind: kind as string, zone }] : [];
  });
  for (const zone of input.floorMap?.rangeZones ?? []) if (!zones.some(z => z.zone.price === zone.price && z.zone.role === zone.role)) zones.push({ kind: zone.role, zone });
  if (range) {
    pieces.push(`<rect data-range="band" x="${x(range.start)}" y="${y(range.top)}" width="${Math.max(2, x(range.end) - x(range.start))}" height="${Math.max(1, y(range.bottom) - y(range.top))}" fill="#8db6e3" opacity="0.06"/>`);
    for (const [edge, value] of [["top", range.top], ["bottom", range.bottom]] as const) {
      if (zones.some(({ zone }) => zone.price >= low && zone.price <= high && Math.abs(value / zone.price - 1) * 100 <= (input.floorMap?.tolerancePct ?? 3))) continue;
      pieces.push(line(x(range.start), y(value), x(range.end), y(value), `data-range-edge="${edge}" stroke="#8db6e3" opacity="0.35" stroke-dasharray="6 4"`));
      labels.push({ kind: "range", anchor: y(value), desired: y(value) - 6, text: `Range ${edge} ${price(value)}${!range.break && edge === "top" ? " · still inside" : ""}`, color: "#b9d4f2", inside: true });
    }
    if (range.break) {
      const bx = x(range.break.date);
      pieces.push(line(bx, top, bx, bottom, 'data-break="marker" stroke="#e6bf72" stroke-dasharray="4 4"'), text(Math.min(right - 180, Math.max(left, bx + 6)), top - 12, `broke ${range.break.direction === "up" ? "out" : "down"} ${monthYear(range.break.date)}`, 'fill="#e6bf72"'));
    }
  }
  const width = Math.min(10, (right - left - 16) / candles.length * .65);
  pieces.push('<g clip-path="url(#plot)">');
  for (const c of candles) {
    const xx = x(c.date), color = c.close >= (c.open ?? c.close) ? "#62d6b1" : "#f08088";
    pieces.push(line(xx, y(c.high ?? c.close), xx, y(c.low ?? c.close), `stroke="${color}"`));
    if (c.open !== undefined) pieces.push(`<rect x="${xx - width / 2}" y="${Math.min(y(c.open), y(c.close))}" width="${width}" height="${Math.max(1.2, Math.abs(y(c.open) - y(c.close)))}" fill="${color}"/>`);
    else pieces.push(line(xx - width / 2, y(c.close), xx + width / 2, y(c.close), `stroke="${color}"`));
  }
  pieces.push('</g>');
  if (input.floorMap) {
    for (const { kind, zone } of zones) {
      if (!zone || zone.price < low || zone.price > high) continue;
      const yy = y(zone.price), start = Math.max(left, x(zone.firstTouch)), color = kind === "ceiling" ? "#ca9cda" : "#74beb5";
      pieces.push(`<rect data-floor-zone="${kind}" x="${start}" y="${yy - 2}" width="${right - start}" height="4" fill="${color}" opacity="0.25"/>`, line(start, yy, right, yy, `stroke="${color}" stroke-width="0.8"`));
      if (zone.brokenAt) pieces.push(line(x(zone.brokenAt), yy - 5, x(zone.brokenAt), yy + 5, `data-zone-break="${zone.brokenAt}" stroke="${color}" stroke-width="2"`));
      const inside = range && !range.break && Math.abs(range.top / zone.price - 1) * 100 <= input.floorMap.tolerancePct;
      labels.push({ kind, anchor: yy, desired: yy - 6, text: `$${price(zone.price)} ${zone.label ?? (kind === "nextFloor" ? "next floor" : kind)} · ${zone.touches} touches${zone.brokenAt ? ` · broke ${monthYear(zone.brokenAt)}` : ""}${zone.dailySide ? ` · ${zone.dailySide} this week` : ""}${inside ? " · range top, still inside" : ""}`, color, inside: true });
    }
    input.floorMap.averages.forEach((average, index) => {
      const n = average.periods, color = index ? "#dfaa77" : "#85aee0", points: string[] = [];
      const completed = candles.filter(c => !c.partial);
      let sum = 0;
      for (let i = 0; i < completed.length; i++) {
        sum += completed[i]!.close;
        if (i >= n) sum -= completed[i - n]!.close;
        if (i >= n - 1) points.push(`${x(completed[i]!.date)},${y(sum / n)}`);
      }
      if (points.length) pieces.push(`<polyline data-average="${n}" clip-path="url(#plot)" points="${points.join(" ")}" fill="none" stroke="${color}" stroke-width="1"/>`);
      if (average.value !== null && average.value >= low && average.value <= high) labels.push({ kind: "average", anchor: y(average.value), desired: y(average.value) - 6, text: `${n}${input.timeframe === "weekly" ? "w" : "m"} SMA $${price(average.value)}`, color, inside: true });
    });
    const traded = input.floorMap.belowRange;
    if (traded) {
      const yy = y((traded.low + traded.high) / 2);
      pieces.push(line(x(traded.firstWeek), yy, right, yy, 'data-below-range="traded" stroke="#9eafbd" stroke-width="0.5"'));
      labels.push({ kind: "traded", anchor: yy, desired: yy - 6, text: `$${Math.round(traded.low)}–${Math.round(traded.high)} traded ${monthYear(traded.firstWeek)} · ${traded.weeks} weeks`, color: "#9eafbd", inside: true });
    }
  }
  for (const l of levels) {
    // Percentage alarms have no absolute price anchor; keep their actual meaning
    // in the legend instead of drawing a misleading currency-price line.
    if (l.legend) continue;
    pieces.push(line(left, y(l.level), right, y(l.level), 'data-book="level" stroke="#dcc08c" stroke-dasharray="8 5"'));
    labels.push({ kind: "book", anchor: y(l.level), desired: y(l.level) - 6, text: l.label, color: "#e8cc99", inside: true });
  }
  pieces.push(line(x(last.date) - 12, y(last.close), right + 5, y(last.close), 'stroke="#ffffff"'));
  labels.push({ kind: "last", anchor: y(last.close), desired: y(last.close) + 5, text: `Last ${price(last.close)}`, color: "#fff" });
  const sorted = labels.sort((a, b) => a.desired - b.desired).map(l => ({ ...l, yy: Math.max(top + 12, Math.min(bottom, l.desired)) }));
  // Resolve the whole axis together, including ticks, so labels at nearly equal
  // prices cannot collide across separately drawn annotation types.
  for (let i = 1; i < sorted.length; i++) sorted[i]!.yy = Math.max(sorted[i]!.yy, sorted[i - 1]!.yy + 14);
  if (sorted.length) sorted.at(-1)!.yy = Math.min(bottom, sorted.at(-1)!.yy);
  for (let i = sorted.length - 2; i >= 0; i--) sorted[i]!.yy = Math.min(sorted[i]!.yy, sorted[i + 1]!.yy - 14);
  for (const l of sorted) {
    const xx = l.inside ? right - 6 : right + 12;
    if (Math.abs(l.yy - l.desired) > 4) pieces.push(`<polyline data-axis-leader="${l.kind}" points="${right},${l.anchor} ${right + (l.inside ? -2 : 5)},${l.yy + (l.inside ? 4 : -4)} ${xx},${l.yy + (l.inside ? 4 : -4)}" fill="none" stroke="${l.color}"/>`);
    if (l.inside) pieces.push(`<rect x="${xx - l.text.length * 7.4 - 8}" y="${l.yy - 11}" width="${l.text.length * 7.4 + 8}" height="14" fill="#101923" opacity="0.9"/>`);
    pieces.push(text(xx, l.yy, l.text, `data-axis-label="${l.kind}" text-anchor="${l.inside ? "end" : "start"}" font-size="13" fill="${l.color}"${l.kind === "last" ? ' font-weight="700"' : ""}`));
  }
  if (legend.length) {
    legend.forEach((l, i) => pieces.push(text(58 + (i % 2) * 550, bottom + 47 + Math.floor(i / 2) * (legendSize + 3), l.label, `font-size="${Math.min(legendSize, 520 / (l.label.length * .56))}" fill="#e8cc99" data-book="legend"`)));
  }
  const split = CHART_NOTE.indexOf("; ") + 1;
  const captionY = input.floorRecord ? 610 : 632;
  pieces.push(text(58, captionY, CHART_NOTE.slice(0, split), 'font-size="13" fill="#9eafbd"'), text(58, captionY + 20, CHART_NOTE.slice(split).trim(), 'font-size="13" fill="#9eafbd"'));
  if (input.floorRecord) pieces.push(text(58, 652, input.floorRecord, `data-floor-record="study" font-size="${Math.min(12, 1080 / (input.floorRecord.length * .53))}" fill="#9eafbd"`));
  pieces.push('</g></svg>');
  return pieces.join("\n");
}

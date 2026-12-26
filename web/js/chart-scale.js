// Pure chart geometry, ported from the old OML web/lib/chart-scale.ts.

export function linearScale(domMin, domMax, rngMin, rngMax) {
  if (domMax === domMin) { const mid = (rngMin + rngMax) / 2; return () => mid; }
  const domSpan = domMax - domMin, rngSpan = rngMax - rngMin;
  return (v) => rngMin + ((v - domMin) / domSpan) * rngSpan;
}

function niceNum(range, round) {
  const exp = Math.floor(Math.log10(range));
  const frac = range / Math.pow(10, exp);
  let nice;
  if (round) nice = frac < 1.5 ? 1 : frac < 3 ? 2 : frac < 7 ? 5 : 10;
  else nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * Math.pow(10, exp);
}

export function niceTicks(min, max, count = 4) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  let lo = min, hi = max;
  if (lo > hi) [lo, hi] = [hi, lo];
  if (lo === hi) return [lo];
  const range = niceNum(hi - lo, false);
  const step = niceNum(range / Math.max(1, count - 1), true);
  const niceMin = Math.floor(lo / step) * step, niceMax = Math.ceil(hi / step) * step;
  const steps = Math.round((niceMax - niceMin) / step);
  const ticks = [];
  for (let k = 0; k <= steps; k++) ticks.push(Number((niceMin + k * step).toPrecision(12)));
  return ticks;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatAxisDate(date, granularity) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!m) return date;
  const word = MONTHS[Number(m[2]) - 1] ?? m[2];
  if (granularity === "year") return m[1];
  if (granularity === "month") return `${word} ${m[1].slice(2)}`;
  return `${Number(m[3])} ${word}`;
}

function evenlySpacedIndices(n, count) {
  const wanted = Math.max(2, Math.min(count, n)), out = [];
  for (let k = 0; k < wanted; k++) {
    const index = Math.round((k * (n - 1)) / (wanted - 1));
    if (out[out.length - 1] !== index) out.push(index);
  }
  return out;
}
const daysBetween = (a, b) => Math.abs(Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / 86_400_000;

/** Evenly spaced date ticks, with the coarsest granularity whose labels stay distinct. */
export function timeAxisTicks(dates, count = 5) {
  const n = dates.length;
  if (n === 0) return [];
  if (n === 1) return [{ index: 0, label: formatAxisDate(dates[0], "day") }];
  const anchors = evenlySpacedIndices(n, count);
  const span = daysBetween(dates[0], dates[n - 1]);
  const order = span <= 31 ? ["day"] : span <= 730 ? ["month", "day"] : ["year", "month", "day"];
  for (const g of order) {
    const labels = anchors.map((i) => formatAxisDate(dates[i], g));
    if (!labels.some((l, i) => i > 0 && l === labels[i - 1])) return anchors.map((index, k) => ({ index, label: labels[k] }));
  }
  return anchors.map((index) => ({ index, label: formatAxisDate(dates[index], "day") }));
}

/** Right-rail label placement: anchored labels never drop (they slide), others drop on collision. */
export function layoutRailLabels(items, { top, bottom, rowHeight, gap = 2 }) {
  const placed = [];
  const anchored = items.filter((i) => i.anchored && Number.isFinite(i.y)).sort((a, b) => a.y - b.y);
  let cursor = top;
  for (const item of anchored) {
    const y = Math.min(Math.max(item.y - rowHeight / 2, cursor), Math.max(top, bottom - rowHeight));
    cursor = y + rowHeight + gap;
    placed.push({ key: item.key, y, targetY: item.y });
  }
  // A second pass pushes anchored labels back up when the stack overflowed the bottom.
  for (let i = placed.length - 2; i >= 0; i--) {
    if (placed[i].y + rowHeight + gap > placed[i + 1].y) placed[i].y = Math.max(top, placed[i + 1].y - rowHeight - gap);
  }
  for (const item of items) {
    if (item.anchored || !Number.isFinite(item.y)) continue;
    const y = Math.min(Math.max(item.y - rowHeight / 2, top), Math.max(top, bottom - rowHeight));
    if (!placed.some((o) => Math.abs(o.y - y) < rowHeight)) placed.push({ key: item.key, y, targetY: item.y });
  }
  return placed;
}

/** Polyline point lists split at missing values, so gaps are never bridged. */
export function polylineSegments(values, xOf, yScale) {
  const segments = [];
  let current = [];
  const flush = () => { if (current.length) segments.push(current.join(" ")); current = []; };
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) { flush(); return; }
    current.push(`${xOf(i).toFixed(1)},${yScale(v).toFixed(1)}`);
  });
  flush();
  return segments;
}

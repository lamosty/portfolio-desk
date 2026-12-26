// Inline-SVG charts in the old OML chart grammar: ink close line, dashed SMA series, support and
// resistance on a right rail with leader lines, a last-price tag, a DOM crosshair tooltip.
// Charts render at the container's real pixel width (text never stretches) and re-render on resize.
import { arr, html, raw, esc, isNum, fmtPrice, fmtCompact, dayWord, debounce } from "./util.js";
import { linearScale, niceTicks, timeAxisTicks, layoutRailLabels, polylineSegments } from "./chart-scale.js";

const TEXT = 11;
const RAIL_ROW = 15;
const mounted = new Set();
window.addEventListener("resize", debounce(() => {
  for (const m of [...mounted]) {
    if (!document.body.contains(m.el)) { mounted.delete(m); continue; }
    if (m.el.clientWidth !== m.width) m.draw();
  }
}, 120));

/** Mount a chart: `render(width)` returns {svg, hover?}. */
export function mountChart(el, render) {
  if (typeof document !== "undefined") for (const old of mounted) if (!document.body.contains(old.el)) mounted.delete(old);
  const m = { el, width: 0 };
  m.draw = () => {
    m.width = el.clientWidth;
    if (!m.width) return;
    const out = render(m.width);
    el.innerHTML = String(out.svg);
    if (out.hover) attachHover(el, out.hover);
  };
  mounted.add(m);
  m.draw();
}

/* ── the shared crosshair / tooltip, ported from the old ChartHover ── */
export function attachHover(box, { count, plot, sample, compact = false, ariaLabel }) {
  const layer = document.createElement("div");
  layer.className = "chart-layer";
  layer.setAttribute("aria-hidden", "true");
  box.appendChild(layer);
  if (ariaLabel) {
    box.tabIndex = 0;
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", `${ariaLabel} Use Left and Right arrow keys to inspect values.`);
  }
  let current = null, touch = null;
  const indexAt = (clientX) => {
    const rect = box.getBoundingClientRect();
    if (!rect.width || count < 1) return null;
    const span = plot.right - plot.left || 1;
    const frac = Math.max(0, Math.min(1, ((clientX - rect.left) / rect.width - plot.left) / span));
    return count > 1 ? Math.round(frac * (count - 1)) : 0;
  };
  const show = (i, pxX, pxY, isTouch) => {
    current = { i, touch: isTouch };
    const s = sample(i);
    const W = box.clientWidth, H = box.clientHeight;
    const span = plot.right - plot.left || 1;
    const xFrac = plot.left + (count > 1 ? i / (count - 1) : 0) * span;
    layer.replaceChildren();
    const cross = document.createElement("span");
    cross.className = "crosshair";
    cross.style.left = `${(xFrac * 100).toFixed(3)}%`;
    cross.style.top = `${(plot.top * 100).toFixed(3)}%`;
    cross.style.height = `${((plot.bottom - plot.top) * 100).toFixed(3)}%`;
    layer.appendChild(cross);
    for (const row of s.rows) {
      if (!isNum(row.yFrac)) continue;
      const d = document.createElement("span");
      d.className = "cross-dot";
      d.style.background = row.color ?? "var(--color-ink)";
      d.style.left = `${(xFrac * 100).toFixed(3)}%`;
      d.style.top = `${(row.yFrac * 100).toFixed(3)}%`;
      layer.appendChild(d);
    }
    const tip = document.createElement("div");
    tip.className = `chart-tip${compact ? " compact" : ""}`;
    const title = document.createElement("div");
    title.className = "num-sm ink-dim";
    title.textContent = s.title;
    tip.appendChild(title);
    for (const row of s.rows) {
      const line = document.createElement("div");
      line.className = "tip-row";
      const key = document.createElement("span");
      key.className = "tip-key";
      const swatch = document.createElement("i");
      swatch.style.background = row.color ?? "var(--color-ink)";
      key.append(swatch, document.createTextNode(row.label));
      const val = document.createElement("span");
      val.className = "num-sm ink";
      val.textContent = row.value;
      line.append(key, val);
      tip.appendChild(line);
    }
    layer.appendChild(tip);
    if (!compact) {
      const estH = 30 + s.rows.length * 18, flip = pxX > W / 2;
      tip.style.left = `${flip ? pxX - 12 : pxX + 12}px`;
      if (flip) tip.style.transform = "translateX(-100%)";
      tip.style.top = `${isTouch ? Math.max(4, pxY - 12 - estH) : Math.max(4, Math.min(pxY + 12, H - estH))}px`;
    }
    layer.classList.add("on");
  };
  const clear = () => { current = null; touch = null; layer.classList.remove("on"); };
  const fromEvent = (e, isTouch) => {
    const i = indexAt(e.clientX);
    if (i == null) return;
    const rect = box.getBoundingClientRect();
    show(i, Math.max(0, Math.min(rect.width, e.clientX - rect.left)), Math.max(0, Math.min(rect.height, e.clientY - rect.top)), isTouch);
  };
  box.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "touch") { fromEvent(e, false); return; }
    if (!touch) return;
    const adx = Math.abs(e.clientX - touch.x), ady = Math.abs(e.clientY - touch.y);
    if (!touch.moved) { if (Math.max(adx, ady) < 8 || ady > adx) return; touch.moved = true; }
    fromEvent(e, true);
  });
  box.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") touch = { x: e.clientX, y: e.clientY, moved: false }; });
  box.addEventListener("pointerup", (e) => {
    if (e.pointerType !== "touch" || !touch) return;
    const moved = touch.moved;
    touch = null;
    if (moved) return;
    const i = indexAt(e.clientX);
    if (current?.touch && current.i === i) { clear(); return; }
    fromEvent(e, true);
  });
  box.addEventListener("pointercancel", clear);
  box.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch" && !box.matches(":focus-visible")) clear(); });
  box.addEventListener("blur", clear);
  box.addEventListener("focus", () => { if (ariaLabel && !current && box.matches(":focus-visible")) keyTo(count - 1); });
  const keyTo = (i) => {
    const n = Math.max(0, Math.min(count - 1, i));
    const span = plot.right - plot.left || 1;
    const xFrac = plot.left + (count > 1 ? n / (count - 1) : 0) * span;
    show(n, xFrac * box.clientWidth, ((plot.top + plot.bottom) / 2) * box.clientHeight, false);
  };
  box.addEventListener("keydown", (e) => {
    if (!ariaLabel) return;
    const at = current?.i ?? count - 1;
    const next = e.key === "ArrowLeft" ? at - 1 : e.key === "ArrowRight" ? at + 1 : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : e.key === "Escape" ? -2 : null;
    if (next == null) return;
    e.preventDefault();
    if (next === -2) clear(); else keyTo(next);
  });
}

/* ── sparkline (static), ported ── */
export function sparkline(points, { width = 112, height = 24, color = "var(--color-ink-mid)", label } = {}) {
  const clean = (arr(points)).filter(isNum);
  if (clean.length < 2) return html`<svg width="${width}" height="${height}" aria-hidden="true"><line x1="2" y1="${height / 2}" x2="${width - 2}" y2="${height / 2}" stroke="var(--color-ink-dim)" stroke-opacity="0.4" stroke-dasharray="2 3"></line></svg>`;
  const min = Math.min(...clean), max = Math.max(...clean), span = max - min || 1, px = 2;
  const x = (i) => px + (i / (clean.length - 1)) * (width - px * 2);
  const y = (v) => px + (1 - (v - min) / span) * (height - px * 2);
  const d = clean.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return html`<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label ?? ""}"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"></path><circle cx="${x(clean.length - 1).toFixed(1)}" cy="${y(clean.at(-1)).toFixed(1)}" r="1.5" fill="${color}"></circle></svg>`;
}

/** Mini columns (quarterly revenue): ≤24px, 2px gaps, values in <title>. */
export function miniBars(values, { width = 160, height = 32, labels = [], format = fmtCompact } = {}) {
  const v = values.map((x) => isNum(x) ? x : null);
  const max = Math.max(0, ...v.filter(isNum));
  if (!max) return html`<span class="text-meta">—</span>`;
  const n = v.length, slot = width / n, bw = Math.min(24, slot - 2);
  return html`<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Quarterly values">${v.map((x, i) => {
    if (x == null) return "";
    const h = Math.max(1, (Math.max(0, x) / max) * (height - 2));
    return html`<rect x="${(i * slot + (slot - bw) / 2).toFixed(1)}" y="${(height - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${i === n - 1 ? "var(--color-series-1)" : "color-mix(in srgb, var(--color-series-1) 55%, transparent)"}"><title>${labels[i] ?? ""} ${format(x)}</title></rect>`;
  })}</svg>`;
}

function railTag(x, y, text, { fill = "var(--color-overlay)", ink = "var(--color-ink)", stroke = "var(--color-line-strong)" } = {}) {
  const w = text.length * 6.6 + 10;
  return html`<rect x="${x}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${RAIL_ROW}" rx="3" fill="${fill}" stroke="${stroke}" stroke-width="1"></rect><text x="${x + 5}" y="${(y + RAIL_ROW - 4).toFixed(1)}" font-size="${TEXT}" class="num" fill="${ink}">${text}</text>`;
}
const leader = (from, to, targetY, labelY, color) => Math.abs(targetY - labelY) < 0.5
  ? html`<line x1="${from}" x2="${to}" y1="${targetY.toFixed(1)}" y2="${targetY.toFixed(1)}" stroke="${color}" stroke-width="1" opacity="0.5"></line>`
  : html`<path d="M${from},${targetY.toFixed(1)} L${to},${labelY.toFixed(1)}" fill="none" stroke="${color}" stroke-width="1" opacity="0.5"></path>`;

function timeAxis(dates, xOf, y, count) {
  const ticks = timeAxisTicks(dates, count);
  return ticks.map((t, k) => html`<text x="${xOf(t.index).toFixed(1)}" y="${y}" font-size="${TEXT}" class="num" fill="var(--color-ink-dim)" text-anchor="${k === 0 ? "start" : k === ticks.length - 1 ? "end" : "middle"}">${t.label}</text>`);
}

/**
 * Multi-series line chart on one axis. series: [{label, color, values[], width?, dash?}]
 * labels: x labels (dates or categories). refLines: [{y, label, color}].
 */
export function lineChart(el, { labels, dates, series, height = 240, format = (v) => String(v), railFormat, zero = false, refLines = [], ariaLabel, tickCount = 5 }) {
  mountChart(el, (W) => {
    const n = (dates ?? labels).length;
    const railW = W < 420 ? 64 : 92;
    const plot = { left: 4, right: W - railW, top: 8, bottom: height - 22 };
    const all = series.flatMap((s) => s.values.filter(isNum)).concat(refLines.map((r) => r.y).filter(isNum), zero ? [0] : []);
    let lo = Math.min(...all), hi = Math.max(...all);
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    const pad = (hi - lo || Math.abs(hi) || 1) * 0.08;
    const dLo = lo - pad, dHi = hi + pad;
    const ticks = niceTicks(dLo, dHi, 5).filter((t) => t >= dLo && t <= dHi);
    const y = linearScale(dLo, dHi, plot.bottom, plot.top);
    const xOf = (i) => n <= 1 ? (plot.left + plot.right) / 2 : plot.left + (i / (n - 1)) * (plot.right - plot.left);
    const rf = railFormat ?? format;
    const ends = series.map((s, k) => {
      let i = s.values.length - 1;
      while (i >= 0 && !isNum(s.values[i])) i--;
      return i < 0 ? null : { key: `s${k}`, i, v: s.values[i], y: y(s.values[i]), anchored: true, s };
    }).filter(Boolean);
    const rail = layoutRailLabels([
      ...ends,
      ...refLines.map((r, k) => ({ key: `r${k}`, y: y(r.y), anchored: true })),
      ...ticks.map((t) => ({ key: `t${t}`, y: y(t), anchored: false })),
    ], { top: plot.top - 4, bottom: plot.bottom + 4, rowHeight: RAIL_ROW });
    const at = new Map(rail.map((p) => [p.key, p]));
    const xAxis = dates ? timeAxis(dates, xOf, height - 5, W < 480 ? 3 : tickCount)
      : labels.map((l, i) => html`<text x="${xOf(i).toFixed(1)}" y="${height - 5}" font-size="${TEXT}" class="num" fill="var(--color-ink-dim)" text-anchor="${n === 1 ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle"}">${l}</text>`);
    const svg = html`<svg width="${W}" height="${height}" role="img" aria-label="${ariaLabel ?? ""}">
      ${ticks.map((t) => html`<line x1="${plot.left}" x2="${plot.right}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="${t === 0 && zero ? "var(--color-line-strong)" : "var(--chart-grid)"}" stroke-width="1"></line>`)}
      ${refLines.map((r) => html`<line x1="${plot.left}" x2="${plot.right}" y1="${y(r.y).toFixed(1)}" y2="${y(r.y).toFixed(1)}" stroke="${r.color}" stroke-width="1.25" stroke-dasharray="5 5" opacity="0.6"></line>`)}
      ${series.map((s) => polylineSegments(s.values, xOf, y).map((pts) => html`<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 1.75}" ${s.dash ? raw(`stroke-dasharray="${esc(s.dash)}"`) : ""} stroke-linejoin="round" stroke-linecap="round"></polyline>`))}
      ${series.map((s) => s.dots ? s.values.map((v, i) => isNum(v) ? html`<circle cx="${xOf(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3" fill="${s.color}" stroke="var(--color-canvas)" stroke-width="2"></circle>` : "") : "")}
      ${ends.map((e) => html`<circle cx="${xOf(e.i).toFixed(1)}" cy="${e.y.toFixed(1)}" r="3" fill="${e.s.color}" stroke="var(--color-canvas)" stroke-width="2"></circle>`)}
      ${ticks.map((t) => at.has(`t${t}`) ? html`<text x="${plot.right + 6}" y="${(at.get(`t${t}`).y + RAIL_ROW - 4).toFixed(1)}" font-size="${TEXT}" class="num" fill="var(--color-ink-dim)">${rf(t)}</text>` : "")}
      ${refLines.map((r, k) => { const p = at.get(`r${k}`); return p ? html`${leader(plot.right, plot.right + 4, p.targetY, p.y + RAIL_ROW / 2, r.color)}<text x="${plot.right + 6}" y="${(p.y + RAIL_ROW - 4).toFixed(1)}" font-size="${TEXT}" fill="var(--color-ink-mid)">${r.label}</text>` : ""; })}
      ${ends.map((e) => { const p = at.get(e.key); return p ? html`${leader(plot.right, plot.right + 4, p.targetY, p.y + RAIL_ROW / 2, e.s.color)}${railTag(plot.right + 6, p.y, rf(e.v), { stroke: e.s.color })}` : ""; })}
      ${xAxis}
    </svg>`;
    return {
      svg,
      hover: {
        count: n, ariaLabel,
        plot: { left: plot.left / W, right: plot.right / W, top: plot.top / height, bottom: plot.bottom / height },
        sample: (i) => ({
          title: dates ? dayWord(dates[i], { year: true }) : labels[i],
          rows: series.map((s) => ({ label: s.label, value: isNum(s.values[i]) ? format(s.values[i]) : "—", color: s.color, yFrac: isNum(s.values[i]) ? y(s.values[i]) / height : null })),
        }),
      },
    };
  });
}

const sma = (closes, period) => closes.map((_, i) => {
  if (i + 1 < period) return null;
  let sum = 0;
  for (let k = i + 1 - period; k <= i; k++) { if (!isNum(closes[k])) return null; sum += closes[k]; }
  return sum / period;
});

/**
 * Price chart: close + SMA50/200, support/resistance and agent entry/exit lines on the right rail,
 * last-price tag, a separate volume panel (its own scale, never a second axis on the price plot).
 * lines: [{price, kind: "support"|"resistance"|"entry"|"exit", label}]
 */
export function priceChart(el, { bars, lines = [], markers = [], symbol }) {
  const dates = bars.map((b) => b.date), closes = bars.map((b) => b.close);
  const s50 = sma(closes, 50), s200 = sma(closes, 200);
  const hasVol = bars.some((b) => isNum(b.volume));
  mountChart(el, (W) => {
    const priceH = Math.round(Math.max(220, Math.min(340, window.innerHeight * 0.32)));
    const volH = hasVol ? 44 : 0, gap = hasVol ? 10 : 0, axisH = 20;
    const height = priceH + gap + volH + axisH;
    const railW = W < 420 ? 70 : 84;
    const plot = { left: 4, right: W - railW, top: 8, bottom: priceH };
    const n = bars.length;
    const lows = bars.map((b) => isNum(b.low) ? b.low : b.close).filter(isNum), highs = bars.map((b) => isNum(b.high) ? b.high : b.close).filter(isNum);
    const last = closes.at(-1);
    const near = lines.filter((l) => isNum(l.price) && isNum(last) && Math.abs(l.price / last - 1) <= 0.25);
    let lo = Math.min(...lows, ...near.map((l) => l.price)), hi = Math.max(...highs, ...near.map((l) => l.price));
    const pad = (hi - lo) * 0.05 || hi * 0.02 || 1;
    lo -= pad; hi += pad;
    const ticks = niceTicks(lo, hi, 5).filter((t) => t >= lo && t <= hi);
    const y = linearScale(lo, hi, plot.bottom, plot.top);
    const xOf = (i) => n <= 1 ? plot.left : plot.left + (i / (n - 1)) * (plot.right - plot.left);
    const style = {
      support: { color: "var(--color-ok)", text: "var(--color-ok-text)", tag: "S", dash: "5 5" },
      resistance: { color: "var(--color-warn)", text: "var(--color-warn-text)", tag: "R", dash: "5 5" },
      entry: { color: "var(--color-accent)", text: "var(--color-accent)", tag: "Entry", dash: "" },
      exit: { color: "var(--color-bad)", text: "var(--color-bad-text)", tag: "Exit", dash: "3 3" },
    };
    const rail = layoutRailLabels([
      ...(isNum(last) ? [{ key: "last", y: y(last), anchored: true }] : []),
      ...near.map((l, k) => ({ key: `l${k}`, y: y(l.price), anchored: l.kind === "entry" || l.kind === "exit" })),
      ...ticks.map((t) => ({ key: `t${t}`, y: y(t), anchored: false })),
    ], { top: plot.top - 4, bottom: plot.bottom + 4, rowHeight: RAIL_ROW });
    const at = new Map(rail.map((p) => [p.key, p]));
    const vMax = Math.max(0, ...bars.map((b) => b.volume).filter(isNum));
    const vTop = priceH + gap, vy = (v) => vTop + volH - (v / (vMax || 1)) * volH;
    const bw = Math.max(1, (plot.right - plot.left) / Math.max(1, n) - 1);
    const markerX = markers.map((m) => ({ ...m, i: dates.indexOf(m.date) })).filter((m) => m.i >= 0);
    const svg = html`<svg width="${W}" height="${height}" role="img" aria-label="${symbol} daily closes, ${n} sessions through ${dates.at(-1)}; last close ${fmtPrice(last)}">
      ${ticks.map((t) => html`<line x1="${plot.left}" x2="${plot.right}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="var(--chart-grid)" stroke-width="1"></line>`)}
      ${near.map((l) => { const st = style[l.kind]; return html`<line x1="${plot.left}" x2="${plot.right}" y1="${y(l.price).toFixed(1)}" y2="${y(l.price).toFixed(1)}" stroke="${st.color}" stroke-width="1.25" ${st.dash ? raw(`stroke-dasharray="${st.dash}"`) : ""} opacity="${l.kind === "entry" || l.kind === "exit" ? 0.85 : 0.6}"></line>`; })}
      ${polylineSegments(s200, xOf, y).map((p) => html`<polyline points="${p}" fill="none" stroke="var(--color-series-2)" stroke-width="1.25" stroke-dasharray="2 3" opacity="0.9"></polyline>`)}
      ${polylineSegments(s50, xOf, y).map((p) => html`<polyline points="${p}" fill="none" stroke="var(--color-series-3)" stroke-width="1.25" stroke-dasharray="6 3" opacity="0.9"></polyline>`)}
      ${polylineSegments(closes, xOf, y).map((p) => html`<polyline points="${p}" fill="none" stroke="var(--color-ink)" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"></polyline>`)}
      ${isNum(last) ? html`<line x1="${plot.left}" x2="${plot.right}" y1="${y(last).toFixed(1)}" y2="${y(last).toFixed(1)}" stroke="var(--color-ink)" stroke-width="1" opacity="0.16"></line><circle cx="${xOf(n - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3" fill="var(--color-ink)" stroke="var(--color-canvas)" stroke-width="2"></circle>` : ""}
      ${markerX.map((m) => html`<g><title>${m.label}</title><line x1="${xOf(m.i).toFixed(1)}" x2="${xOf(m.i).toFixed(1)}" y1="${plot.bottom - 10}" y2="${plot.bottom}" stroke="var(--color-ink-dim)" stroke-width="1.5"></line><text x="${xOf(m.i).toFixed(1)}" y="${plot.bottom - 13}" font-size="10" text-anchor="middle" fill="var(--color-ink-dim)">E</text></g>`)}
      ${ticks.map((t) => at.has(`t${t}`) ? html`<text x="${plot.right + 6}" y="${(at.get(`t${t}`).y + RAIL_ROW - 4).toFixed(1)}" font-size="${TEXT}" class="num" fill="var(--color-ink-dim)">${fmtPrice(t)}</text>` : "")}
      ${near.map((l, k) => { const p = at.get(`l${k}`), st = style[l.kind]; return p ? html`<g><title>${l.label}</title>${leader(plot.right, plot.right + 4, p.targetY, p.y + RAIL_ROW / 2, st.color)}<text x="${plot.right + 6}" y="${(p.y + RAIL_ROW - 4).toFixed(1)}" font-size="${TEXT}" fill="${st.text}">${l.tag ?? st.tag}<tspan dx="3" class="num">${fmtPrice(l.price)}</tspan></text></g>` : ""; })}
      ${isNum(last) && at.has("last") ? railTag(plot.right + 6, at.get("last").y, fmtPrice(last)) : ""}
      ${hasVol ? html`<g aria-hidden="true">${bars.map((b, i) => isNum(b.volume) ? html`<rect x="${(xOf(i) - bw / 2).toFixed(1)}" y="${vy(b.volume).toFixed(1)}" width="${bw.toFixed(1)}" height="${(vTop + volH - vy(b.volume)).toFixed(1)}" fill="var(--color-ink-dim)" opacity="${i === n - 1 ? 0.9 : 0.4}"></rect>` : "")}
        <text x="${plot.right + 6}" y="${vTop + 10}" font-size="${TEXT}" class="num" fill="var(--color-ink-dim)">${fmtCompact(vMax)}</text><text x="${plot.right + 6}" y="${vTop + volH}" font-size="${TEXT}" fill="var(--color-ink-dim)">vol</text></g>` : ""}
      ${timeAxis(dates, xOf, height - 5, W < 480 ? 3 : 6)}
    </svg>`;
    return {
      svg,
      hover: {
        count: n, ariaLabel: `${symbol} price chart.`,
        plot: { left: plot.left / W, right: plot.right / W, top: plot.top / height, bottom: (hasVol ? vTop + volH : plot.bottom) / height },
        sample: (i) => {
          const b = bars[i];
          const rows = [{ label: "Close", value: fmtPrice(b.close), color: "var(--color-ink)", yFrac: isNum(b.close) ? y(b.close) / height : null }];
          if (isNum(b.open)) rows.push({ label: "Open", value: fmtPrice(b.open), color: "var(--color-ink-dim)" });
          if (isNum(b.high)) rows.push({ label: "High", value: fmtPrice(b.high), color: "var(--color-ink-dim)" });
          if (isNum(b.low)) rows.push({ label: "Low", value: fmtPrice(b.low), color: "var(--color-ink-dim)" });
          if (isNum(s50[i])) rows.push({ label: "SMA50", value: fmtPrice(s50[i]), color: "var(--color-series-3)", yFrac: y(s50[i]) / height });
          if (isNum(s200[i])) rows.push({ label: "SMA200", value: fmtPrice(s200[i]), color: "var(--color-series-2)", yFrac: y(s200[i]) / height });
          if (isNum(b.volume)) rows.push({ label: "Volume", value: fmtCompact(b.volume, 2), color: "var(--color-ink-dim)" });
          return { title: dayWord(b.date, { year: true }), rows };
        },
      },
    };
  });
}

/** Compact touch-scrub series for the private site's performance and breadth panels.
 * Gaps stay gaps; the existing hover layer supplies pointer and keyboard inspection. */
export function scrubChart(el, { rows, series, height = 170, format = v => String(v), label = 'History' }) {
  if (!rows.length || !rows.some(r => series.some(s => isNum(r[s.key])))) {
    el.textContent = 'No comparable observations yet.';
    return;
  }
  lineChart(el, { dates: rows.map(r => r.date), labels: rows.map(r => r.date),
    series: series.map(s => ({ label: s.label, color: s.color, values: rows.map(r => isNum(r[s.key]) ? r[s.key] : null) })),
    height, format, railFormat: format, zero: true, ariaLabel: label, tickCount: 4 });
}

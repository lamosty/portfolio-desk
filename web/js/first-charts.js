// Axis-free inline charts for the first page. The shared mount and hover in charts.js own resize,
// keyboard inspection and touch scrubbing; no separate chart lifecycle lives here.
import { mountChart } from './charts.js';
import { linearScale, polylineSegments } from './chart-scale.js';
import { arr, html, isNum, dayWord } from './util.js';

/**
 * Lines start at the first point and end in a dot on the latest value. Row sparklines pass
 * focusable: false so a long list does not add a tab stop per row; hover still names each date.
 */
export function inlineChart(el, { rows, series, height = 16, label, format = String, bands = [], domain, zero = false, focusable = true }) {
  rows = arr(rows);
  if (!rows.length || !rows.some(r => series.some(s => isNum(r[s.key])))) {
    el.textContent = '—';
    el.setAttribute('aria-label', `${label}: no saved history`);
    return;
  }
  mountChart(el, width => {
    const values = series.flatMap(s => rows.map(r => r[s.key]).filter(isNum));
    if (zero) values.push(0);
    const low = domain?.[0] ?? Math.min(...values), high = domain?.[1] ?? Math.max(...values);
    const y = linearScale(low, high === low ? low + 1 : high, height - 2, 2);
    const x = i => 2 + i / Math.max(1, rows.length - 1) * (width - 4);
    const rule = v => html`<line x1="2" x2="${width - 2}" y1="${y(v)}" y2="${y(v)}" stroke="var(--color-ink-dim)" stroke-opacity=".4" stroke-dasharray="2 3"/>`;
    return {
      svg: html`<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}">
        ${bands.filter(isNum).map(rule)}${zero && low < 0 && high > 0 ? rule(0) : ''}
        ${series.map(s => {
          const points = rows.map(r => isNum(r[s.key]) ? r[s.key] : null);
          const last = points.findLastIndex(isNum);
          return html`${polylineSegments(points, x, y).map(p => html`<polyline points="${p}" fill="none" stroke="${s.color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`)}${last < 0 ? '' : html`<circle cx="${x(last)}" cy="${y(points[last])}" r="1.8" fill="${s.color}"/>`}`;
        })}
      </svg>`,
      hover: {
        count: rows.length, compact: true, ariaLabel: focusable ? label : undefined,
        plot: { left: 2 / width, right: (width - 2) / width, top: 2 / height, bottom: (height - 2) / height },
        sample: i => ({ title: dayWord(rows[i].date, { year: true }), rows: series.map(s => ({
          label: s.label, color: s.color, value: isNum(rows[i][s.key]) ? format(rows[i][s.key]) : '—',
          yFrac: isNum(rows[i][s.key]) ? y(rows[i][s.key]) / height : null,
        })) }),
      },
    };
  });
}

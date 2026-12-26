// The component kit, ported from the old OML ui.tsx to string builders. Every interpolation goes
// through html``; payload text is untrusted.
import { html, raw, esc, isNum, fmtSignedPct, dirClass, humanize, reasonOf } from "./util.js";

export const dot = (tone = "neutral", cls = "") => html`<span aria-hidden="true" class="dot ${tone} ${cls}"></span>`;
export const chip = (tone, text, title) => html`<span class="chip ${tone ?? ""}"${title ? raw(` title="${esc(title)}"`) : ""}>${text}</span>`;
/** Quiet-ok: ok/neutral render as dot + muted text; warn/bad/accent/dark as a chip. */
export function status(tone, text, title) {
  if (tone === "ok" || tone === "neutral") return html`<span class="status"${title ? raw(` title="${esc(title)}"`) : ""}>${dot(tone)}${text}</span>`;
  return html`<span class="chip ${tone}"${title ? raw(` title="${esc(title)}"`) : ""}>${dot(tone)}${text}</span>`;
}
/** Always quiet: coloured dot + muted text, for categories that are not alarms (support/resistance). */
export const dotLabel = (tone, text, title) => html`<span class="status"${title ? raw(` title="${esc(title)}"`) : ""}>${dot(tone)}${text}</span>`;
export function delta(v, { text, cls = "num-sm", polarity = true } = {}) {
  const body = text ?? fmtSignedPct(v);
  return html`<span class="${cls} ${polarity ? dirClass(v) : "ink-mid"}">${body}</span>`;
}
export function section({ id, title, hint, slot, foot, body, cls = "" }) {
  return html`<section class="section ${cls}"${id ? raw(` id="${esc(id)}"`) : ""}>
    <div class="section-head"><h2 class="text-section">${title}</h2>${hint ? html`<span class="text-meta hint">${hint}</span>` : ""}${slot ? html`<span class="slot">${slot}</span>` : ""}</div>
    <div class="section-body">${body}</div>
    ${foot ? html`<p class="text-meta section-foot pretty">${foot}</p>` : ""}
  </section>`;
}
export function sub({ title, hint, slot, body, cls = "" }) {
  return html`<div class="sub ${cls}"><div class="sub-head"><h3>${title}</h3>${hint ? html`<span class="text-meta">· ${hint}</span>` : ""}${slot ? html`<span class="slot">${slot}</span>` : ""}</div><div class="sub-body">${body}</div></div>`;
}
export function fact({ label, value, valueCls = "num-xl", delta: d, shape, context, tone, title }) {
  return html`<div class="fact"${title ? raw(` title="${esc(title)}"`) : ""}>
    <div class="text-label fact-label">${tone ? dot(tone) : ""}<span>${label}</span></div>
    <div class="fact-value"><span class="${valueCls}">${value}</span>${d ?? ""}</div>
    ${shape ? html`<div class="fact-shape">${shape}</div>` : ""}
    ${context ? html`<div class="text-meta fact-context pretty">${context}</div>` : ""}
  </div>`;
}
export const facts = (items, cls = "") => html`<div class="facts ${cls}">${items}</div>`;
export const empty = (text) => html`<p class="text-meta empty pretty">${text}</p>`;
export function unavailable(reason, label = "unavailable") {
  return html`<div class="unavailable">${chip("dark", label)}<div class="text-body pretty">${reason}</div></div>`;
}
/** Renders an unavailable block when the payload part has no data; otherwise null. */
export function gate(x, label) {
  const r = reasonOf(x);
  return r ? unavailable(r, label) : null;
}
export function banner(tone, title, text) {
  return html`<div class="banner ${tone}"><div class="banner-title">${title}</div>${text ? html`<div class="text-body pretty">${text}</div>` : ""}</div>`;
}
/** Table v2: top hairline header, row hairlines, hover wash. `head` is [label, align?][] */
export function table({ caption, head, rows, cls = "", wrapCls = "", limit = 3 }) {
  if (Array.isArray(rows) && rows.length > limit) return html`
    ${table({ caption, head, rows: rows.slice(0, limit), cls, wrapCls, limit: Infinity })}
    <details class="disclose list-expand"><summary class="more-summary text-label">Show all (${rows.length}) <span class="chev">›</span></summary>
      ${table({ caption, head, rows: rows.slice(limit), cls, wrapCls, limit: Infinity })}
    </details>`;
  return html`<div class="table-wrap ${wrapCls}" role="region" aria-label="${caption}; scroll horizontally when needed" tabindex="0">
    <table class="tbl ${cls}"><caption>${caption}</caption>
      <thead><tr>${head.map(([label, align, extra]) => html`<th class="${align === "r" ? "r" : ""} ${extra ?? ""}">${label}</th>`)}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}
/** Keep list order and make every remaining record available without another request. */
export function firstPage(items, render, limit = 3) {
  return html`${items.slice(0, limit).map(render)}${items.length > limit ? html`
    <details class="disclose list-expand"><summary class="more-summary text-label">Show all (${items.length}) <span class="chev">›</span></summary>
      ${items.slice(limit).map(render)}</details>` : ""}`;
}
export const td = (content, cls = "", title) => html`<td class="${cls}"${title ? raw(` title="${esc(title)}"`) : ""}>${content}</td>`;
export function sourceLink(url, label = url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "http:") return html`<a class="link" href="${u.href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  } catch { /* Invalid or non-web sources remain plain text. */ }
  return html`${label ?? "—"}`;
}
export const tdNum = (content, cls = "", title) => td(content, `n ${cls}`, title);
export const symLink = (s) => html`<a href="#/symbol/${encodeURIComponent(s)}">${s}</a>`;
/** Measure vs range: value bar on a quiet track with optional reference ticks. */
export function bullet({ value, min = 0, max = 100, ticks = [], width = 96, tone, label }) {
  if (!isNum(value)) return html`<span class="text-meta">—</span>`;
  const H = 12, span = max - min || 1;
  const x = (v) => Math.max(0, Math.min(1, (v - min) / span)) * width;
  const fill = tone === "warn" ? "var(--color-warn)" : tone === "bad" ? "var(--color-bad)" : tone === "ok" ? "var(--color-ok)" : "var(--color-series-1)";
  return html`<span class="meter"><svg width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" role="img" aria-label="${label ?? value}">
    <rect x="0" y="4" width="${width}" height="4" rx="2" fill="var(--color-raised)"></rect>
    <rect x="0" y="4" width="${x(value).toFixed(1)}" height="4" rx="2" fill="${fill}"></rect>
    ${ticks.map((t) => html`<rect x="${(x(t) - 0.75).toFixed(1)}" y="2" width="1.5" height="${H - 4}" fill="var(--color-ink)" opacity="0.35"></rect>`)}
  </svg></span>`;
}
/** Position in a low–high range with the current value as a dot. */
export function rangeBar({ lo, hi, value, width = 120, label }) {
  if (![lo, hi, value].every(isNum)) return html`<span class="text-meta">—</span>`;
  const H = 14, PAD = 5, span = hi - lo || 1;
  const x = PAD + Math.max(0, Math.min(1, (value - lo) / span)) * (width - PAD * 2);
  return html`<svg width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" role="img" aria-label="${label ?? ""}">
    <rect x="${PAD}" y="6.5" width="${width - PAD * 2}" height="1.5" fill="var(--color-ink-dim)" opacity="0.4"></rect>
    <circle cx="${x.toFixed(1)}" cy="${H / 2}" r="3.5" fill="var(--color-ink)"></circle></svg>`;
}
export const trendTone = (t) => t === "up" ? "ok" : t === "down" ? "bad" : t ? "neutral" : "dark";
export const trendWord = (t) => t ? humanize(t) : "—";

/** Reveal a linked row even when it is behind a Show all disclosure. */
export function revealAnchor(id) {
  const target = document.getElementById(id) ?? (id.startsWith("idea-") ? document.getElementById("ideas") : null);
  for (let parent = target?.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === "DETAILS") parent.open = true;
  }
  target?.scrollIntoView();
}

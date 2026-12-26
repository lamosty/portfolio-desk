// A small, safe markdown renderer for agent notes: headings, paragraphs, bold/italic/strike,
// inline code, fenced code, links (http/https/mailto and in-page #/ routes only), lists (nested),
// blockquotes, rules and pipe tables. All text is escaped before any markup is added.
import { esc } from "./util.js";

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function safeUrl(url) {
  const u = String(url).trim();
  if (/^#\//.test(u)) return u;
  try {
    const parsed = new URL(u);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? parsed.href : null;
  } catch { return null; }
}
const linkTag = (href, label) => `<a href="${esc(href)}"${href.startsWith("#") ? "" : ' target="_blank" rel="noopener noreferrer"'}>${label}</a>`;

export function renderInline(text, symbols = []) {
  const tokens = [];
  const stash = (h) => `\u0000${tokens.push(h) - 1}\u0000`;
  let t = String(text ?? "");
  t = t.replace(/`([^`]+)`/g, (_, c) => stash(`<code>${esc(c)}</code>`));
  t = t.replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, label, url) => {
    const href = safeUrl(url);
    const inner = renderInline(label, []);
    return stash(href ? linkTag(href, inner) : inner);
  });
  t = t.replace(/<(https?:\/\/[^>\s]+)>/g, (_, u) => { const h = safeUrl(u); return h ? stash(linkTag(h, esc(u))) : esc(u); });
  t = t.replace(/\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]]/g, (u) => { const h = safeUrl(u); return h ? stash(linkTag(h, esc(u))) : u; });
  t = esc(t);
  t = t.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>").replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>");
  t = t.replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>");
  t = t.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  const syms = symbols.filter((s) => /^[A-Z][A-Z0-9.]{1,9}$/.test(s));
  if (syms.length) {
    const re = new RegExp(`(^|[^\\w$/.#&;-])\\$?(${syms.map(reEsc).join("|")})(?![\\w-])`, "g");
    t = t.replace(re, (_, pre, s) => `${pre}<a class="sym" href="#/symbol/${encodeURIComponent(s)}">${s}</a>`);
  }
  return t.replace(/\u0000(\d+)\u0000/g, (_, n) => tokens[Number(n)]);
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const NUMERIC = /^[+\-−]?[$€£]?\s?\d[\d,.]*\s*(%|pp|x|×|bp|k|m|b|bn)?$/i;

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (s[i] === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function buildList(items, inline) {
  let pos = 0;
  const base = Math.min(...items.map((i) => i.indent));
  function build(indent) {
    const first = items[pos];
    const tag = first.ordered ? "ol" : "ul";
    let out = `<${tag}${first.ordered && first.start !== 1 ? ` start="${first.start}"` : ""}>`;
    while (pos < items.length && items[pos].indent >= indent) {
      const it = items[pos];
      if (it.indent > indent) { out = out.replace(/<\/li>$/, "") + build(it.indent) + "</li>"; continue; }
      pos++;
      out += `<li>${inline(it.text)}</li>`;
    }
    return `${out}</${tag}>`;
  }
  let html = "";
  while (pos < items.length) html += build(Math.max(base, items[pos].indent));
  return html;
}

// Recording view, browser only: a mask applied to the rendered HTML, because a number and its unit can
// land in separate elements ("**12** shares") that a text-node mask sees one at a time. The server masks
// its whole finished page instead and never sets this.
let outputMask = null;
export function maskMarkdown(fn) { outputMask = typeof fn === "function" ? fn : null; }

/** Renders markdown to HTML. headingShift maps "#" to <h3> by default inside an article. */
export function renderMarkdown(src, { symbols = [], headingShift = 2, maxBlocks = Infinity } = {}) {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const inline = (t) => renderInline(t, symbols);
  const out = [];
  let i = 0;
  const isBlockStart = (l, next) => /^\s*(```|~~~)/.test(l) || /^\s{0,3}#{1,6}\s/.test(l) || /^\s{0,3}>/.test(l) || LIST_RE.test(l)
    || /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l) || (l.includes("|") && next !== undefined && TABLE_SEP.test(next));
  while (i < lines.length && out.length < maxBlocks) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^\s*(```|~~~)/))) {
      const fence = m[1], buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const level = Math.min(6, m[1].length + headingShift);
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "");
      const body = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) body.push(splitRow(lines[i++]));
      const numericCol = head.map((_, c) => {
        const cells = body.map((r) => (r[c] ?? "").replace(/\*\*/g, "")).filter((x) => x && x !== "—" && x !== "-");
        return cells.length > 0 && cells.filter((x) => NUMERIC.test(x)).length / cells.length >= 0.6;
      });
      const cell = (tag, text, c) => {
        const cls = numericCol[c] ? ' class="num"' : "";
        const style = align[c] && !numericCol[c] ? ` style="text-align:${align[c]}"` : "";
        const value = inline(text ?? "");
        // Strip only renderer-generated tags: the remaining label is already escaped.
        const label = inline(head[c]).replace(/<[^>]+>/g, "");
        return tag === "th" ? `<th scope="col"${cls}${style}>${value}</th>` :
          `<td role="cell"${cls}${style}><span class="md-cell-label" aria-hidden="true">${label}</span><span class="md-cell-value">${value}</span></td>`;
      };
      out.push(`<div class="md-table"><table role="table"><thead role="rowgroup"><tr role="row">${head.map((h, c) => cell("th", h, c)).join("")}</tr></thead><tbody role="rowgroup">${body.map((r) => `<tr role="row">${head.map((_, c) => cell("td", r[c], c)).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) buf.push(lines[i++].replace(/^\s{0,3}>\s?/, ""));
      out.push(`<blockquote>${renderMarkdown(buf.join("\n"), { symbols, headingShift })}</blockquote>`);
      continue;
    }
    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const lm = l.match(LIST_RE);
        if (lm) { items.push({ indent: lm[1].replace(/\t/g, "    ").length, ordered: /\d/.test(lm[2]), start: parseInt(lm[2], 10) || 1, text: lm[3] }); i++; continue; }
        if (l.trim() && /^\s+/.test(l) && items.length) { items[items.length - 1].text += ` ${l.trim()}`; i++; continue; }
        if (!l.trim() && lines[i + 1] && LIST_RE.test(lines[i + 1])) { i++; continue; }
        break;
      }
      out.push(buildList(items, inline));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i], lines[i + 1]))) para.push(lines[i++]);
    out.push(`<p>${para.map((l, k) => inline(l.trim()) + (k < para.length - 1 ? (/(\s{2}|\\)$/.test(l) ? "<br>" : " ") : "")).join("")}</p>`);
  }
  return outputMask ? outputMask(out.join("\n")) : out.join("\n");
}

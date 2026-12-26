// Escaping templates and number/date formats. Formats follow the old OML copy rules: a true minus
// (U+2212), explicit plus, 1dp (2dp under 1) for percentages, no raw ISO timestamps in sentences.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
/** Marks trusted, already-escaped markup. */
export const raw = (s) => new Raw(String(s ?? ""));
const part = (v) => v == null || v === false ? "" : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join("") : esc(v);
/** Tagged template: every interpolation is escaped unless it is raw() or html``. */
export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += part(values[i]) + strings[i + 1];
  return new Raw(out);
}

/** API arrays can be missing or an { unavailable } object; read them as lists. */
export const arr = (x) => (Array.isArray(x) ? x : []);
export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
/** An odds card's two odds. A card without a direction (all saved before down cards) gains when the price rises;
 * a "down" card gives the odds of ending below its target and above its exit. */
export const cardOdds = (direction, odds) => direction === "down"
  ? { down: true, target: odds?.belowTargetPct, exit: odds?.aboveExitPct }
  : { down: false, target: odds?.aboveTargetPct, exit: odds?.belowExitPct };
const MINUS = "−";

export function fmtNum(v, digits = 2) {
  if (!isNum(v)) return "—";
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return v < 0 ? MINUS + s : s;
}
/** Signed percent: +1.5% / −0.42% / 0.0%. */
export function fmtSignedPct(v, digits) {
  if (!isNum(v)) return "—";
  if (v === 0) return "0.0%";
  const d = digits ?? (Math.abs(v) < 1 ? 2 : 1);
  return `${v < 0 ? MINUS : "+"}${Math.abs(v).toFixed(d)}%`;
}
/** Signed percentage points for differences of two percentages. */
export function fmtPp(v, digits = 1) {
  if (!isNum(v)) return "—";
  if (v === 0) return "0.0 pp";
  return `${v < 0 ? MINUS : "+"}${Math.abs(v).toFixed(digits)} pp`;
}
export function fmtSigned(v, digits = 2) {
  if (!isNum(v)) return "—";
  if (v === 0) return (0).toFixed(digits);
  return `${v < 0 ? MINUS : "+"}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
export function fmtPct(v, digits = 0) {
  return isNum(v) ? `${v < 0 ? MINUS : ""}${Math.abs(v).toFixed(digits)}%` : "—";
}
// Recording view: the cookie oml-view=recording masks euro amounts, share or contract counts and email
// addresses, so a screen recording of the signed-in pages shows percentages only. Dollar amounts stay, because share
// prices and strikes are dollars too; the pre-recording checklist covers dollar amounts in written text.
// A number may group its thousands with commas, dots or spaces; a separator counts only before a digit.
const N = String.raw`\d(?:\d|[,.\u00a0\u202f ](?=\d))*`;
const OWN_AMOUNT = new RegExp(String.raw`€\s?${N}|${N}\s?€|\bEUR\s?${N}|${N}\s?EUR\b|\b${N}(\s+(?:shares?|contracts?)\b)`, "g");
export const recordingView = (cookie) => /(?:^|;\s*)oml-view=recording(?:;|$)/.test(String(cookie ?? ""));
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const maskEmails = (text) => text.replace(EMAIL, "•••@•••");
export const maskAmounts = (text) => maskEmails(String(text ?? "").replace(OWN_AMOUNT, (_, unit) => unit ? `••${unit}` : "€•••"));
// The server masks finished HTML, where a unit may sit in another element ("<b>12</b> shares",
// "€<span>1,234</span>"), so whole tags and spaces may separate a number from its unit there.
const GAP = String.raw`(?:\s|<[^<>]*>)`;
const OWN_AMOUNT_HTML = new RegExp(String.raw`(?:€|\bEUR)(${GAP}*)${N}|${N}(${GAP}*)(?:€|EUR\b)|\b${N}(${GAP}+(?:shares?|contracts?)\b)`, "g");
export const maskAmountsHtml = (markup) => maskEmails(String(markup ?? "").replace(OWN_AMOUNT_HTML,
  (_, before, after, unit) => unit !== undefined ? `••${unit}` : before !== undefined ? `€${before}•••` : `€•••${after}`));
/** The owner's own money on their signed-in page: €123,456 / +€1,234 / −€560. */
export function fmtMoney(v, currency, signed = false) {
  if (!isNum(v) || !/^[A-Z]{3}$/.test(String(currency ?? ""))) return "—";
  const s = new Intl.NumberFormat("en-IE", { style: "currency", currency, maximumFractionDigits: 0 }).format(Math.abs(Math.round(v)));
  return `${v <= -0.5 ? MINUS : signed && v >= 0.5 ? "+" : ""}${s}`;
}
export function fmtPrice(v) {
  if (!isNum(v)) return "—";
  const a = Math.abs(v);
  return fmtNum(v, a >= 1000 ? 0 : a >= 1 ? 2 : 4);
}
/** 1.2K / 4.66B / 590M — company-level aggregates only, never owner money. */
export function fmtCompact(v, digits = 1) {
  if (!isNum(v)) return "—";
  const a = Math.abs(v), sign = v < 0 ? MINUS : "";
  if (a >= 1e12) return `${sign}${(a / 1e12).toFixed(digits)}T`;
  if (a >= 1e9) return `${sign}${(a / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(digits)}M`;
  if (a >= 1e3) return `${sign}${(a / 1e3).toFixed(digits)}K`;
  return `${sign}${a.toFixed(0)}`;
}
export function fmtCompactUsdFromBillions(b) {
  if (!isNum(b)) return "—";
  const sign = b < 0 ? MINUS : "", a = Math.abs(b);
  return a >= 1000 ? `${sign}$${(a / 1000).toFixed(2)}T` : `${sign}$${a.toFixed(0)}B`;
}
export const ratioX = (v) => isNum(v) ? `${v.toFixed(2)}×` : "—";

/** Market-direction ink; zero stays neutral. */
export function dirClass(v) {
  if (!isNum(v)) return "ink-dim";
  return v > 0 ? "market-positive" : v < 0 ? "market-negative" : "ink-mid";
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A calendar day (2026-07-24) as "Fri 24 Jul"; built from parts so it never shifts a day. */
export function dayWord(day, { year = false } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day ?? ""));
  if (!m) return day ? String(day) : "—";
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ` ${m[1]}` : ""}`;
}
export function shortDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day ?? ""));
  return m ? `${+m[3]} ${MONTHS[+m[2] - 1]}` : "—";
}
/** An instant in New York time: "15:59 ET 30 Sep". */
export function etTime(iso, withDay = true) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "—";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23", day: "numeric", month: "short" })
    .formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute} ET${withDay ? ` ${parts.day} ${parts.month}` : ""}`;
}
/** An instant in the reader's local time: "Thu 1 Oct 13:45". */
export function localTime(iso) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t), pad = (n) => String(n).padStart(2, "0");
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** Editorial age: just now · 7m · 4.6h · 14h · 2d · else the date. */
export function ageWord(iso, nowMs = Date.now()) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "—";
  const secs = (nowMs - t) / 1000;
  if (secs < -90) return shortDay(new Date(t).toISOString());
  if (secs < 90) return "just now";
  const mins = secs / 60;
  if (mins < 60) return `${Math.round(mins)}m`;
  const hours = mins / 60;
  if (hours < 10) return `${hours.toFixed(1).replace(/\.0$/, "")}h`;
  if (hours < 36) return `${Math.round(hours)}h`;
  const days = hours / 24;
  if (days < 14) return `${Math.floor(days)}d`;
  return shortDay(new Date(t).toISOString());
}
/** ageWord with "ago" only where it reads: "7m ago", "2d ago", "just now", but a plain "17 Nov". */
export function agoText(iso, nowMs = Date.now()) {
  const word = ageWord(iso, nowMs);
  return /^\d+(\.\d)?[mhd]$/.test(word) ? `${word} ago` : word;
}
export const plural =(n, word, many) => `${n} ${n === 1 ? word : many ?? `${word}s`}`;
export function humanize(code) {
  if (!code) return "—";
  const words = String(code).replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "—";
}
/** The reason a payload part is unavailable, or null when it carries data. */
export function reasonOf(x) {
  if (x == null) return "Not provided by the API.";
  if (typeof x === "string") return x;
  if (x.unavailable === true) return x.reason || "Unavailable.";
  if (typeof x.unavailable === "string") return x.unavailable;
  if (typeof x.error === "string" && Object.keys(x).length <= 3) return x.error;
  return null;
}
export const nyDate = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ms));
export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export const SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

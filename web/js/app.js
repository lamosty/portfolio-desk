import { revealAnchor } from "./ui.js";
// Shell and router: glass sidebar (desktop), tab bar (phone), status ribbon, symbol lookup.
// Routes: #/ (Today, with in-page anchors like #ideas) and #/symbol/XYZ.
import { arr, html, esc, SYMBOL_RE, localTime, shortDay } from "./util.js";
import { renderToday } from "./today.js";
import { renderSymbol } from "./symbol.js";
import { renderLiveState } from "./live-state.js";
import { getPanel } from "./api.js";

const icon = (body) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  "live-state": icon('<path d="M2 2h12v12H2zM2 6h12M6 6v8"/>'),
  report: icon('<path d="M1.5 8h3l1.5-4 3 8 1.5-4h4"/>'),
  ideas: icon('<path d="M1.5 13.5 6 9l2.5 2.5 6-6.5M10.5 5h4v4"/>'),
  scoreboard: icon('<path d="M8 1.5 13.5 3.5v4c0 3.5-2.5 6-5.5 7-3-1-5.5-3.5-5.5-7v-4L8 1.5Z"/><path d="m5.5 8 1.8 1.8L10.5 6.5"/>'),
  market: icon('<path d="M8 1.5A6.5 6.5 0 1 1 1.5 8"/><path d="M8 1.5V8H1.5"/>'),
  discovery: icon('<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>'),
  activity: icon('<path d="M3 3.5h10v9H3z"/><path d="M5 6h6M5 8h4M5 10h5"/>'),
  symbol: icon('<path d="M4.5 2.5V5M4.5 10.5V13M2.5 5h4v5.5h-4z"/><path d="M11.5 3v2M11.5 11v2.5M9.5 5h4v6h-4z"/>'),
};
const NAV = [
  ["report", "Morning report", "Call · notes · alerts"],
  ["live-state", "Live state", "Holdings · orders · watches"],
  ["ideas", "Ideas", "Open calls · status"],
  ["scoreboard", "Scoreboard", "Return · who's right"],
  ["market", "Market", "Map · themes · macro"],
  ["discovery", "Beyond the book", "Insiders · 8-K · flows"],
  ["activity", "Agent activity", "Jobs · tool requests"],
];
const TABS = [["report", "Report"], ["live-state", "Live"], ["ideas", "Ideas"], ["scoreboard", "Score"], ["market", "Market"], ["symbol", "Symbol"]];
const navHref = id => id === "live-state" ? "#/live-state" : `#${id}`;

// Scheduled NYSE closures 2026–2028 (nyse.com hours and calendars).
const HOLIDAYS = new Set(["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25"]);
const EARLY_CLOSES = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"]);

const main = document.getElementById("view");
let view = null;

function shell() {
  const sidebar = document.getElementById("sidebar");
  sidebar.innerHTML = `
    <div class="brand"><span class="brand-mark">${icon('<path d="M1.5 9.5h2.5l2-5.5 3 8 2-5h3.5"/>').replace('stroke="currentColor"', 'stroke="var(--color-accent)" ').replace('stroke-width="1.4"', 'stroke-width="1.6"')}</span>
      <span><span class="brand-name">Portfolio Desk</span><span class="brand-sub">AI portfolio management you run yourself. The agents research and size every idea; you decide every trade.</span><span class="brand-sub">Read-only</span></span></div>
    ${lookupForm("side")}
    <nav class="nav" aria-label="Sections">
      ${NAV.map(([id, label, hint]) => `<a class="nav-item" href="${navHref(id)}" data-nav="${id}">${ICONS[id]}<span><span class="nav-label">${label}</span><span class="nav-hint">${hint}</span></span></a>`).join("")}
      <div class="nav-sep" aria-hidden="true"></div>
      <a class="nav-item" href="#/symbol/SPY" data-nav="symbol" id="nav-symbol">${ICONS.symbol}<span><span class="nav-label">Symbol</span><span class="nav-hint">Chart · levels · options</span></span></a>
    </nav>`;
  document.getElementById("phone-lookup").innerHTML = lookupForm("phone");
  const tabbar = document.getElementById("tabbar");
  tabbar.innerHTML = TABS.map(([id, label]) => id === "symbol"
    ? `<button type="button" class="tab" data-nav="symbol" data-tab-lookup><span class="tab-pill">${ICONS.symbol}</span><span class="tab-caption">${label}</span></button>`
    : `<a class="tab" href="${navHref(id)}" data-nav="${id}"><span class="tab-pill">${ICONS[id]}</span><span class="tab-caption">${label}</span></a>`).join("");
  tabbar.querySelector("[data-tab-lookup]").addEventListener("click", () => {
    if (location.hash.startsWith("#/symbol/")) { window.scrollTo({ top: 0 }); }
    const input = document.querySelector("#lookup-phone");
    input?.scrollIntoView({ block: "center" });
    input?.focus();
  });
  document.querySelectorAll("form[data-lookup]").forEach((form) => form.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = form.querySelector("input");
    const value = input.value.trim().toUpperCase();
    const err = form.querySelector(".lookup-error");
    if (!SYMBOL_RE.test(value)) { err.textContent = "Use a ticker like AAPL or BRK.B."; return; }
    err.textContent = "";
    input.value = "";
    input.blur();
    location.hash = `#/symbol/${encodeURIComponent(value)}`;
  }));
}
function lookupForm(where) {
  return `<form class="lookup" role="search" data-lookup>
    <label class="text-label" for="lookup-${where}">Symbol lookup</label>
    <div class="lookup-row"><input id="lookup-${where}" name="symbol" list="known-symbols" autocomplete="off" spellcheck="false" maxlength="20" placeholder="Ticker, e.g. SPY"><button class="btn" type="submit">Open</button></div>
    <p class="text-meta lookup-error" aria-live="polite" style="padding:2px 8px 0"></p></form>`;
}

async function knownSymbols() {
  const [o, m, i] = await Promise.all([getPanel("/api/overview"), getPanel("/api/market"), getPanel("/api/ideas")]);
  const set = new Set();
  (arr(o.data?.account?.holdings)).forEach((h) => set.add(h.symbol));
  (arr(m.data?.market?.rows)).forEach((r) => set.add(r.symbol));
  (arr(i.data?.recentIdeas)).forEach((r) => set.add(r.symbol));
  const list = document.getElementById("known-symbols");
  list.innerHTML = [...set].sort().map((s) => `<option value="${esc(s)}"></option>`).join("");
  ribbon(m.meta ?? o.meta, m.data?.market?.lastSession, o.data?.account?.asOf);
}

function marketSession(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`, mins = Number(p.hour) * 60 + Number(p.minute);
  const span = (m) => m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
  if (p.weekday === "Sat" || p.weekday === "Sun") return { tone: "neutral", state: "Closed", detail: "weekend" };
  if (HOLIDAYS.has(date)) return { tone: "neutral", state: "Closed", detail: "NYSE holiday" };
  if (mins < 570) return { tone: "warn", state: "Pre-open", detail: `opens 09:30 ET in ${span(570 - mins)}` };
  const close = EARLY_CLOSES.has(date) ? 780 : 960, closeTime = close === 780 ? "13:00" : "16:00";
  if (mins < close) return { tone: "ok", state: "Open", detail: `closes ${closeTime} ET in ${span(close - mins)}` };
  return { tone: "neutral", state: "After close", detail: `closed at ${closeTime} ET` };
}
let ribbonState = {};
function ribbon(meta, lastSession, accountAsOf) {
  if (meta !== undefined) ribbonState = { meta, lastSession, accountAsOf, readAt: new Date().toISOString() };
  const s = marketSession();
  const r = ribbonState;
  document.getElementById("ribbon").innerHTML = String(html`
    <span class="num-sm" title="Scheduled NYSE session, not a live exchange-status feed"><span class="dot ${s.tone}"></span><span class="ink">${s.state}</span><span class="ink-mid">· ${s.detail}</span></span>
    <span class="num-sm ink-dim"><span class="dot"></span>local cache${r.lastSession ? ` · last close ${shortDay(r.lastSession)}` : ""}${r.accountAsOf ? ` · account ${shortDay(r.accountAsOf)}` : ""}</span>
    ${r.meta?.demo ? html`<span class="num-sm warn-text"><span class="dot warn"></span>synthetic demo</span>` : ""}
    <span class="end num-sm ink-dim">${r.readAt ? `page read ${localTime(r.readAt)}` : ""}</span>
    <span class="text-meta">read-only · no trade execution</span>`);
}

let spy = null;
function scrollSpy() {
  spy?.disconnect();
  const items = [...document.querySelectorAll("[data-nav]")];
  const set = (id) => items.forEach((el) => el.setAttribute("aria-current", String(el.dataset.nav === id)));
  if (view === "symbol") { set("symbol"); return; }
  if (view === "live-state") { set("live-state"); return; }
  const targets = NAV.map(([id]) => document.getElementById(id)).filter(Boolean);
  spy = new IntersectionObserver((entries) => {
    const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
    if (visible[0]) set(visible[0].target.id);
  }, { rootMargin: "-10% 0px -70% 0px" });
  targets.forEach((t) => spy.observe(t));
  set("report");
}

async function route() {
  const hash = decodeURIComponent(location.hash || "#/");
  if (hash === "#/live-state") {
    view = "live-state";
    document.title = "Live state · Portfolio Desk";
    window.scrollTo({ top: 0 });
    await renderLiveState(main);
    scrollSpy();
    return;
  }
  const sym = /^#\/symbol\/([^/?#]+)/.exec(hash);
  if (sym && SYMBOL_RE.test(sym[1])) {
    const ticker = sym[1].toUpperCase();
    view = "symbol";
    document.title = `${ticker} · Portfolio Desk`;
    const nav = document.getElementById("nav-symbol");
    if (nav) { nav.href = `#/symbol/${encodeURIComponent(ticker)}`; nav.querySelector(".nav-label").textContent = ticker; }
    window.scrollTo({ top: 0 });
    await renderSymbol(main, ticker);
    scrollSpy();
    return;
  }
  const anchor = hash.startsWith("#/") ? null : hash.slice(1);
  document.title = "Today · Portfolio Desk";
  if (view !== "today") {
    view = "today";
    await renderToday(main, { scrollTo: anchor });
    scrollSpy();
  } else if (anchor) {
    revealAnchor(anchor);
  }
}

shell();
window.addEventListener("hashchange", () => {
  const h = location.hash;
  if (h.startsWith("#/symbol/") || h === "#/live-state" || view !== "today") { route(); return; }
  // Already on Today: "#/" goes to the top, "#section" scrolls to it without re-reading data.
  if (h === "#/" || h === "") window.scrollTo({ top: 0 });
  else revealAnchor(decodeURIComponent(h.slice(1)));
});
route();
knownSymbols();
setInterval(() => ribbon(), 30_000);

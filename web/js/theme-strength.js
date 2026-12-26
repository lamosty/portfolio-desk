// Cached strength and immutable observations are separate selections. This module
// renders API values only: it never derives a historical comparison in the browser.
import { arr, html, isNum, fmtNum, fmtSigned, fmtSignedPct, fmtPct, fmtPrice, dayWord, humanize } from "./util.js";
import { sub, symLink, sourceLink } from "./ui.js";
import { getPanel, lastMeta } from "./api.js";

const WINDOWS = [10, 20, 50, 100, 200];
const PARTS = [
  ["return20dPct", "20-session return"], ["return60dPct", "60-session return"],
  ["return120dPct", "120-session return"], ["pctFromSma50", "Distance from 50-session average"],
  ["pctFromSma200", "Distance from 200-session average"],
];
const date = (d) => d ? dayWord(d, { year: true }) : "date unavailable";
const number = (v, digits = 2) => isNum(v) ? fmtNum(v, digits) : "unavailable";
const rank = (v) => isNum(v) ? `#${v}` : "unranked";
const message = (text) => html`<p class="text-meta" role="status">${text}</p>`;
const problem = (d) => d?.unavailable || d?.available === false ? d.reason ?? "Cached theme strength is unavailable." : null;
const links = (xs) => arr(xs).length ? xs.map((s, i) => html`${i ? " · " : ""}${symLink(s)}`) : "none ranked";

export function themesBlock() {
  return sub({ title: "Themes and breadth", hint: "relative daily price strength · cached closes",
    body: html`<div id="theme-strength" class="theme-strength" aria-label="Theme strength">${message("Loading cached theme strength…")}</div>` });
}

export function strengthChange(change) {
  const c = change ?? {};
  return html`<div class="theme-change text-meta">
    <p>Observed changes: ${date(c.previousDate)} → ${date(c.latestDate)}.</p>
    ${c.status !== "comparable" ? html`<p>Changes unavailable: ${c.reason ?? "No comparable saved observations."}</p>` : html`
      <p>Score ${number(c.previousScore)} → ${number(c.latestScore)} · change ${isNum(c.scoreDelta) ? fmtSigned(c.scoreDelta) : "unavailable"} points.</p>
      <p>Rank ${rank(c.previousRank)} → ${rank(c.latestRank)} · improvement ${isNum(c.rankImprovement) ? fmtSigned(c.rankImprovement, 0) : "unavailable"}${isNum(c.rankImprovement) ? " (positive is toward rank 1)" : `: ${c.rankReason ?? "Rank comparison unavailable."}`}.</p>`}
  </div>`;
}

export function strengthContext(d) {
  const c = d.context ?? {}, coverage = c.coverage ?? {}, saved = d.versusLatestSaved;
  return html`<div class="theme-context">
    <p class="text-body">${d.view === "observed" ? "Saved observation" : "Current cached calculation"} · session ${date(d.asOfDate)}.</p>
    <p class="text-meta">Settled through ${date(c.settledThrough)}. ${coverage.observedSymbols ?? 0} of ${coverage.inputSymbols ?? 0} routed symbols have a verified close (${fmtPct(coverage.selectedCoveragePct, 1)}); ${coverage.rankedSymbols ?? 0} have all five strength inputs. Selection: ${coverage.selection ?? "unavailable"}.</p>
    ${arr(c.warnings).map(w => html`<p class="text-meta warn-text">${w}</p>`)}
    ${d.view === "current" ? html`<p class="text-meta">Observed changes are unavailable in the current calculation. Select saved observations for changes between real saved sessions.</p>
      ${saved ? html`<p class="text-meta">Current scored cohort: ${saved.currentCohortCount ?? "unavailable"}; saved ${date(saved.savedDate)}: ${saved.savedCohortCount ?? "unavailable"}. ${saved.formulaAndCohortReason ?? "Matching membership does not establish equal cached and saved values."} This is not observed acceleration.</p>` : ""}`
      : html`<p class="text-meta">Saved at ${d.observedAt ? new Date(d.observedAt).toLocaleString("en-GB", { timeZone: lastMeta?.timeZone }) + ` ${lastMeta?.timeZone?.split("/").at(-1)?.replaceAll("_", " ") ?? "local"} time` : "time unavailable"}. Comparison: ${date(d.changeDates?.previousDate)} → ${date(d.changeDates?.latestDate)}. ${d.comparison?.reason ?? "Only compatible saved observations are compared."}</p>
        <p class="text-meta">Scored comparison cohorts: ${d.comparison?.previousCohortCount ?? "unavailable"} prior; ${d.comparison?.latestCohortCount ?? "unavailable"} selected.</p>`}
    ${d.history?.reason ? html`<p class="text-meta">Saved history: ${d.history.reason}</p>` : ""}
    <details class="disclose"><summary class="more-summary text-label">How strength is measured <span class="chev" aria-hidden="true">›</span></summary>
      <p class="text-meta">${c.method?.formula ?? "Five equal percentile parts across one complete cohort; higher is stronger."}</p>
      <p class="text-meta">Member ranks compare the full scored cohort, not just this basket. Basket rank uses mean member score. ${c.method?.rounding ?? ""}</p>
      <p class="text-meta">${c.method?.windows ?? ""} ${c.method?.breadth ?? ""} Calendar: ${c.calendarBasis ?? "unavailable"}.</p>
    </details>
  </div>`;
}

function breadth(b) {
  return html`<dl class="theme-breadth">${WINDOWS.map(w => {
    const v = b.breadth?.[w];
    return html`<div><dt class="text-meta">Above ${w}-session average</dt><dd><span class="num-sm">${isNum(v?.pct) ? fmtPct(v.pct, 1) : "unavailable"}</span><span class="text-meta">${v?.above ?? 0} above / ${v?.eligible ?? 0} eligible / ${v?.total ?? b.memberCount} total</span></dd></div>`;
  })}</dl>`;
}

function sources(b) {
  const type = { issuer: "Public fund holdings", fixed: "Fixed public membership", "desk-curated": "Desk-curated public membership", favorites: "Private runtime Favorites" }[b.membershipType] ?? "Membership";
  return html`<div class="theme-sources text-meta"><p>${type}.${b.scopeNote ? ` ${b.scopeNote}` : ""}</p>
    ${arr(b.sources).map(s => html`<p>${sourceLink(s.sourceUrl, `${s.issuer} ${s.etf}`)} · published ${date(s.asOf)}${s.rawAsOf && s.rawAsOf !== s.asOf ? ` (file date ${date(s.rawAsOf)})` : ""}.</p>
      <details class="disclose"><summary class="more-summary">Source coverage and exclusions <span class="chev" aria-hidden="true">›</span></summary>
        <p>Retrieved ${date(s.retrievedAt?.slice(0, 10))}. ${isNum(s.sourceRows) ? `${s.sourceRows} source rows.` : ""} ${s.identityPolicy ?? ""}</p>
        <p>Excluded: ${Object.entries(s.excluded ?? {}).map(([key, count], i) => html`${i ? "; " : ""}${humanize(key)}: ${count}`)}${Object.keys(s.excluded ?? {}).length ? "." : "none reported."}</p>
      </details>`)}
    ${arr(b.warnings).map(w => html`<p class="warn-text">${w}</p>`)}
  </div>`;
}

export function strengthBasket(b, observed) {
  return html`<article class="theme-basket" data-theme="${b.key}">
    <div class="theme-heading"><h4>${b.label}</h4><span class="num-sm">Rank ${rank(b.rank)} · mean ${number(b.avgScore)} / 100 · median ${number(b.medianScore)}</span></div>
    <p class="text-meta">${b.rankedMemberCount} scored · ${b.observedMemberCount} with a close · ${b.memberCount} total members.</p>
    ${sources(b)}
    ${b.unavailableReason ? html`<p class="text-meta warn-text">Membership unavailable: ${b.unavailableReason}</p>` : ""}
    ${breadth(b)}
    <p class="text-meta theme-leaders">Leaders: ${links(b.leaders)}. Laggards: ${links(b.laggards)}.</p>
    ${observed ? strengthChange(b.change) : ""}
    <details class="disclose theme-members" data-basket="${b.key}"><summary class="more-summary text-label">Explore all ${b.memberCount} members <span class="chev" aria-hidden="true">›</span></summary>
      <div class="theme-member-body">${message(b.unavailableReason ? "Membership unavailable; no members can be loaded." : "Open to read cached members, including unranked names.")}</div>
    </details>
  </article>`;
}

export function strengthMember(r, observed) {
  const missing = Object.entries(r.missing ?? {});
  return html`<details class="disclose theme-member" data-member="${r.id}">
    <summary class="more-summary"><span>${r.symbol ? symLink(r.symbol) : r.identity?.sourceSymbol ?? "Unrouted member"} · ${r.label}</span><span class="num-sm">${rank(r.rank)} · score ${number(r.score)}</span><span class="chev" aria-hidden="true">›</span></summary>
    <div class="theme-member-detail">
      <p class="text-meta">Close: ${isNum(r.close) ? `$${fmtPrice(r.close)}` : "unavailable"}. ${r.score === null ? "Unranked: incomplete price history or unsupported identity." : "Rank in the full scored cohort."}</p>
      ${r.reason ? html`<p class="text-meta">${r.reason}</p>` : ""}${r.sourceUrl ? html`<p class="text-meta">${sourceLink(r.sourceUrl, "Membership evidence")}</p>` : ""}
      ${missing.map(([key, reason]) => html`<p class="text-meta warn-text">${PARTS.find(([k]) => k === key)?.[1] ?? humanize(key)} unavailable: ${reason}</p>`)}
      <dl class="theme-inputs">${PARTS.map(([key, label]) => html`<div><dt class="text-meta">${label}</dt><dd><span class="num-sm">${isNum(r.metrics?.[key]) ? fmtSignedPct(r.metrics[key], 2) : "unavailable"}</span><span class="text-meta">Percentile: ${number(r.percentiles?.[key])} / 100</span></dd></div>`)}</dl>
      <p class="text-meta">Above own average: ${WINDOWS.map((w, i) => html`${i ? " · " : ""}${w} sessions: ${r.aboveSma?.[w] === true ? "yes" : r.aboveSma?.[w] === false ? "no" : "unavailable"}`)}.</p>
      ${observed ? strengthChange(r.change) : ""}
    </div>
  </details>`;
}

export function strengthPath(selection, basket, offset = 0) {
  const p = new URLSearchParams({ view: selection.view, limit: basket ? "50" : "100", offset: String(offset) });
  if (selection.view === "observed" && selection.date) p.set("date", selection.date);
  if (basket) p.set("basket", basket);
  return `/api/theme-strength?${p}`;
}

// Current reads can change after local cache repair. Refuse to append if session,
// context (including cohort coverage), or the basket summary changed mid-read.
export function sameStrengthPage(first, next, basket) {
  return first.view === next.view && first.basis === next.basis && first.asOfDate === next.asOfDate && first.observedAt === next.observedAt
    && JSON.stringify(first.context) === JSON.stringify(next.context)
    && JSON.stringify(basket ?? first.basket) === JSON.stringify(next.basket);
}
function checkedPage(d, offset) {
  const error = problem(d);
  if (error) throw new Error(error);
  if (!d || d.available !== true || !Array.isArray(d.rows) || d.offset !== offset || !Number.isSafeInteger(d.total) || d.total < offset + d.rows.length
    || d.returned !== d.rows.length || (d.nextOffset !== null && (d.nextOffset !== offset + d.rows.length || d.nextOffset <= offset))
    || (d.nextOffset === null && offset + d.rows.length !== d.total)) throw new Error("The cached page is incomplete. Read this selection again.");
  return d;
}

export async function mountThemeStrength(host, read = (path) => getPanel(path, { fresh: true })) {
  let generation = 0, selection = { view: "current", date: "" };
  host.innerHTML = String(html`<div class="theme-controls">
    <label>Strength view<select data-theme-view><option value="current">Current cached strength</option><option value="observed">Saved observations</option></select></label>
    <form class="theme-date-form"><label>Saved session (blank = latest)<input data-theme-date type="date" disabled></label><button class="btn" type="submit" disabled>Read saved session</button></form>
    </div><div class="theme-results" aria-live="polite"></div>`);
  const results = host.querySelector(".theme-results"), view = host.querySelector("[data-theme-view]"), input = host.querySelector("[data-theme-date]"), form = host.querySelector("form");
  async function load() {
    const token = ++generation, picked = { ...selection };
    results.innerHTML = String(message("Loading cached theme strength…"));
    try {
      let first, offset = 0, rows = [];
      do {
        const d = checkedPage((await read(strengthPath(picked, null, offset))).data, offset);
        if (token !== generation || !host.isConnected) return;
        if (!first) {
          first = d;
          if (d.view !== picked.view || d.kind !== "basket_summaries" || picked.date && d.asOfDate !== picked.date) throw new Error("The cached selection changed. Read it again.");
          if (picked.view === "observed") picked.date = d.asOfDate;
        } else if (!sameStrengthPage(first, d) || d.total !== first.total) throw new Error("Cached session or coverage changed while reading baskets. Read this selection again.");
        rows.push(...d.rows); offset = d.nextOffset;
      } while (offset !== null);
      if (new Set(rows.map(b => b.key)).size !== rows.length) throw new Error("The cached basket pages contain repeated rows. Read this selection again.");
      selection = picked;
      if (picked.view === "observed") input.value = picked.date ?? "";
      rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.key.localeCompare(b.key));
      results.innerHTML = String(html`${strengthContext(first)}<p class="text-meta">${rows.length} basket slots · ranked by mean strength; unavailable slots remain visible.</p>
        <div class="theme-baskets">${rows.map(b => strengthBasket(b, picked.view === "observed"))}</div>`);
      for (const disclosure of results.querySelectorAll(".theme-members")) {
        const b = rows.find(row => row.key === disclosure.dataset.basket), body = disclosure.querySelector(".theme-member-body");
        let loading = false, loaded = false, members = [], next = 0, baseline;
        async function more() {
          if (loading || token !== generation) return;
          loading = true;
          const button = body.querySelector("button"), returnFocus = button === document.activeElement;
          if (button) button.disabled = true;
          const status = body.querySelector("[role=status]");
          if (status) status.textContent = "Loading cached members…";
          else body.insertAdjacentHTML("beforeend", String(message("Loading cached members…")));
          let failure = null, restartSelection = false;
          try {
            const d = checkedPage((await read(strengthPath(picked, b.key, next))).data, next);
            if (token !== generation || !host.isConnected) return;
            if (d.kind !== "members" || d.basket?.key !== b.key || d.total !== b.memberCount || !sameStrengthPage(first, d, b) || baseline && (!sameStrengthPage(baseline, d) || d.total !== baseline.total)) {
              // Discard every prior member, never merge repaired/current and saved rows.
              members = []; next = 0; baseline = null; restartSelection = true;
              throw new Error("Cached session, coverage or basket changed. Prior member pages were discarded; read members again.");
            }
            const combined = [...members, ...d.rows];
            if (new Set(combined.map(r => r.id)).size !== combined.length) throw new Error("The cached member pages contain repeated rows. Try this page again.");
            baseline = d; members = combined; next = d.nextOffset; loaded = true;
          } catch (e) { failure = e.message || "Cached members could not be read."; }
          finally { loading = false; }
          if (token !== generation || !host.isConnected) return;
          // Append rows so paging retains open member details and keyboard focus.
          if (!members.length) body.innerHTML = "";
          let list = body.querySelector(".theme-member-list");
          if (!list) { body.insertAdjacentHTML("beforeend", '<div class="theme-member-list"></div>'); list = body.querySelector(".theme-member-list"); }
          for (const row of members.slice(list.children.length)) list.insertAdjacentHTML("beforeend", String(strengthMember(row, picked.view === "observed")));
          body.querySelector(".theme-member-status")?.remove();
          body.querySelector("[role=status]")?.remove();
          body.querySelector("button")?.remove();
          body.insertAdjacentHTML("beforeend", String(html`<div class="theme-member-status">${message(`${members.length} of ${baseline?.total ?? b.memberCount} members shown${next === null && !failure ? "; all members loaded." : "; more remain."}`)}
            ${failure ? html`<p class="text-meta warn-text" role="alert">Read failed: ${failure}</p>` : ""}
            ${next !== null || failure ? html`<button class="btn" type="button">${restartSelection ? "Reload cached selection" : failure ? "Retry cached members" : "Load next members"}</button>` : ""}</div>`));
          body.querySelector("button")?.addEventListener("click", () => void (restartSelection ? load() : more()));
          if (returnFocus) {
            const target = body.querySelector("button") ?? body.querySelector("[role=status]");
            target.setAttribute("tabindex", "-1"); target.focus({ preventScroll: true });
            if (target.tagName === "BUTTON") target.removeAttribute("tabindex");
          }
        }
        disclosure.addEventListener("toggle", () => { if (disclosure.open && !loaded && !b.unavailableReason) void more(); });
      }
    } catch (e) {
      if (token !== generation || !host.isConnected) return;
      results.innerHTML = String(html`<p class="text-meta warn-text" role="alert">Theme strength read failed: ${e.message || "Cached data unavailable."}</p><button class="btn" type="button">Retry cached read</button>`);
      results.querySelector("button").addEventListener("click", () => void load());
    }
  }
  view.addEventListener("change", () => {
    selection = { view: view.value, date: "" };
    input.value = ""; input.disabled = view.value !== "observed";
    form.querySelector("button").disabled = input.disabled;
    void load();
  });
  form.addEventListener("submit", e => { e.preventDefault(); if (view.value === "observed") { selection = { view: "observed", date: input.value }; void load(); } });
  await load();
}

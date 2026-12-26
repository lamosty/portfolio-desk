// Today: the morning report first, then ideas, who's right, market, discovery and agent activity.
import { arr, html, raw, isNum, fmtSignedPct, fmtPp, fmtPct, fmtPrice, fmtNum, fmtSigned, fmtCompact, fmtCompactUsdFromBillions,
  dirClass, dayWord, shortDay, localTime, etTime, ageWord, plural, humanize, reasonOf, nyDate } from "./util.js";
import { dot, chip, status, delta, section, sub, fact, facts, empty, unavailable, gate, table, td, tdNum, symLink,
  bullet, trendTone, trendWord, sourceLink, firstPage, revealAnchor } from "./ui.js";
import { renderMarkdown, renderInline } from "./markdown.js";
import { lineChart, sparkline } from "./charts.js";
import { getPanel } from "./api.js";
import { themesBlock, mountThemeStrength } from "./theme-strength.js";
import { isAlert, isToolRequest, isMorningReport, noteJob, noteModel, sortNotes, splitReport, reportAlerts, excerpt } from "./notes.js";

const NEAR_EXIT_PCT = 3;

export function originLabel(origin) {
  const o = String(origin ?? "desk").trim();
  if (!o || o.toLowerCase() === "desk") return "Desk";
  if (o.toLowerCase() === "owner") return "Owner";
  const x = /^x:@?(.+)$/i.exec(o);
  if (x) return `@${x[1]} · X`;
  const p = /^persona:(.+)$/i.exec(o);
  if (p) return `Persona · ${p[1]}`;
  const j = /^job:(.+)$/i.exec(o);
  if (j) return `Job · ${j[1]}`;
  return o;
}
const actionWord = (a) => a ? a[0].toUpperCase() + a.slice(1) : "—";

export async function renderToday(root, { scrollTo } = {}) {
  root.innerHTML = String(html`
    <header class="page-header"><h1 class="text-title">Today</h1><div class="right-slot" id="t-prov"></div></header>
    <div id="t-lede" class="lede"><p class="text-meta">Reading the desk…</p></div>
    <div id="t-strip"></div>
    <div class="stack" style="margin-top:28px">
      <div id="report"></div><div id="ideas"></div><div id="scoreboard"></div><div id="market"></div><div id="favorites"></div><div id="discovery"></div><div id="activity"></div>
    </div>
    <footer class="page-footer text-meta pretty" id="t-foot"></footer>`);
  const $ = (id) => root.querySelector(`#${id}`);
  const put = (id, markup) => { const el = $(id); if (el) el.outerHTML = String(markup); };
  const jump = () => { if (scrollTo) revealAnchor(scrollTo); };

  const [notesR, ideasR, overviewR, marketR, jobsR, favoritesR] = await Promise.all([getPanel("/api/notes"), getPanel("/api/ideas"), getPanel("/api/overview"), getPanel("/api/market"), getPanel("/api/jobs"), getPanel("/api/favorites")]);
  const meta = notesR.meta ?? ideasR.meta ?? overviewR.meta;
  const notes = notesR.data, ideas = ideasR.data, overview = overviewR.data, market = marketR.data;

  $("t-prov").innerHTML = String(provenance(meta, market, overview));
  $("t-lede").outerHTML = String(lede(notes, ideas));
  $("t-strip").outerHTML = String(numbersStrip(market));
  put("report", reportSection(notes, overview, ideas));
  put("ideas", ideasSection(ideas));
  put("scoreboard", scoreSection(overview, ideas));
  const wealthEl = root.querySelector("#wealth-chart");
  if (wealthEl) drawWealth(wealthEl, arr(overview.wealthHistory), overview.scoreboard?.wealth);
  put("market", marketSection(market));
  const themesEl = root.querySelector("#theme-strength");
  if (themesEl?.isConnected) void mountThemeStrength(themesEl);
  put("favorites", favoritesSection(favoritesR.data));
  put("activity", activitySection(notes, jobsR.data));
  $("t-foot").innerHTML = String(html`Read-only. Ideas are proposals and their grades are hypothetical, never executions; the owner decides and places every trade. Values come from local caches and keep their own source dates. ${meta?.note ?? ""}`);
  jump();

  const discoveryR = await getPanel("/api/discovery");
  put("discovery", discoverySection(discoveryR.data));
  if (scrollTo === "discovery" || scrollTo === "activity") jump();
}

/* ── header, lede, strip ──────────────────────────────────────────────────────────────── */
function provenance(meta, market, overview) {
  const session = market?.market?.lastSession;
  const acct = overview?.account;
  return html`${meta?.demo ? html`<span class="chip warn" title="${meta.note}">${dot("warn")}synthetic demo data</span>` : ""}
    <span class="num-sm ink-dim" style="display:inline-flex;gap:6px;align-items:center">${dot("neutral")}local cache${session ? html` · close ${shortDay(session)}` : ""}${acct?.asOf ? html` · account ${shortDay(acct.asOf)}` : ""}</span>`;
}

function lede(notes, ideas) {
  const list = Array.isArray(notes?.notes) ? sortNotes(notes.notes) : [];
  const report = list.find(isMorningReport);
  const { current: alerts } = reportAlerts(list, report);
  let line, tone, sub;
  if (report) {
    const r = splitReport(report.body);
    const reportDate = /\b\d{4}-\d{2}-\d{2}\b/.exec(report.title)?.[0]
      ?? (Number.isFinite(Date.parse(report.createdAt)) ? nyDate(report.createdAt) : null);
    const today = reportDate === nyDate();
    line = r.call;
    tone = isAlert(report) ? "bad" : "accent";
    sub = html`${report.title.replace(/^alert\s*:\s*/i, "")} · ${noteAttribution(report)} · written ${localTime(report.createdAt)}${today ? "" : html` · <span class="warn-text">not today's</span>`}`;
  } else {
    line = reasonOf(notes) ? "Notes are unavailable, so there is no morning report to lead with." : "No pre-market report has been written yet.";
    tone = "dark";
    sub = "The background pre-market job writes a note titled \"Pre-market YYYY-MM-DD\" before the US open.";
  }
  const open = Array.isArray(ideas?.openIdeas?.ideas) ? ideas.openIdeas.ideas : [];
  const soon = open.filter((i) => i.catalyst?.within5Sessions).length;
  return html`<section class="lede" aria-label="Today's call">
    <p class="lede-line">${dot(tone, "lg")}<span class="text-lede" title="${line}">${raw(renderInlineSafe(line))}</span></p>
    <p class="text-body lede-sub pretty">${sub}</p>
    <div class="lede-alerts">
      ${firstPage(alerts, (a) => html`<a href="#report" class="chip bad" title="${excerpt(a.body, 300)}">${dot("bad")}${a.title} · ${ageWord(a.createdAt)}</a>`, 1)}
      ${open.length ? html`<a href="#ideas" class="chip">${plural(open.length, "open idea")}${soon ? ` · ${soon} with a catalyst within 5 sessions` : ""}</a>` : ""}
    </div>
    ${noteIdeas(report)}
  </section>`;
}
const renderInlineSafe = (t) => renderInline(t, []);

const noteAttribution = (n) => html`${noteModel(n) ?? "model not recorded"} · ${noteJob(n)}${n.persona ? ` · ${n.persona}` : ""}`;
const noteIdeas = (n) => arr(n?.ideaIds).length ? html`<span class="text-meta note-ideas">${n.ideaIds.map((id, i) => html`${i ? " · " : ""}<a class="link" href="#idea-${encodeURIComponent(id)}">Linked idea ${i + 1}</a>`)}</span>` : "";

function noteBody(body, symbols, sources = []) {
  const full = renderMarkdown(String(body ?? "").trim(), { symbols: arr(symbols) });
  const preview = renderMarkdown(String(body ?? "").trim(), { symbols: arr(symbols), maxBlocks: 2 });
  const markup = (rendered) => html`<div class="md measure">${raw(rendered)}</div>`;
  const evidence = sources.length ? html`<div class="text-meta" style="margin-top:12px">Sources: ${firstPage(sources, (s) => html`${sourceLink(s)} `)}</div>` : "";
  return preview !== full || full.length > 600 ? html`<details class="disclose note-expand">
    <summary><div class="note-preview">${markup(preview)}<p class="text-meta">…</p></div><span class="more-summary text-label">Expand note <span class="chev">›</span></span></summary>
    ${markup(full)}${evidence}</details>` : html`${markup(full)}${evidence}`;
}

function numbersStrip(market) {
  const rows = market?.market?.rows;
  if (!Array.isArray(rows)) return html`<p class="text-meta">${reasonOf(market?.market) ?? "Market rows unavailable."}</p>`;
  const pick = ["SPY", "QQQ", "IWM", "RSP", "TLT", "HYG", "GLD", "USO", "IBIT"];
  const shown = pick.map((s) => rows.find((r) => r.symbol === s)).filter(Boolean);
  const crypto = cachedCrypto(market.market.crypto);
  return html`<div class="strip-wrap" style="margin-bottom:4px">
    <p class="strip num">${shown.map((r) => html`<span title="EOD ${r.asOf ?? "date unavailable"}"><span class="${dirClass(r.chg1d)}">${fmtSignedPct(r.chg1d)}</span><span class="label">${r.symbol}</span></span>`)}
    ${crypto.length ? crypto.map((c) => html`<span title="Cached spot ${c.spot.priceUsd.asOf ?? "time not recorded"}"><span class="${dirClass(cryptoChange(c))}">${isNum(cryptoChange(c)) ? fmtSignedPct(cryptoChange(c)) : `$${fmtNum(c.spot.priceUsd.value, 0)}`}</span><span class="label">${c.symbol} · cached ${cryptoAge(c)}</span></span>`) : html`<span class="label">crypto not cached</span>`}</p>
    <p class="text-meta strip-rail">Changes at each symbol's stored EOD close (dates in the market table); ${crypto.length ? "crypto uses the last cached spot reading and rolling 1d change where available." : ""} Not live marks.</p>
  </div>`;
}

const cachedCrypto = (data) => arr(data?.assets).filter((c) => isNum(c.spot?.priceUsd?.value));
const cryptoChange = (c) => (c.spot?.changes?.["1d"] ?? c.spot?.changes?.d1)?.pct;
const cryptoAge = (c) => ageWord(c.spot.priceUsd.asOf) === "—" ? "age not recorded" : ageWord(c.spot.priceUsd.asOf);

/* ── 1. reports ───────────────────────────────────────────────────────────────────────── */
function noteRow(n, { open = false } = {}) {
  const alert = isAlert(n), job = noteJob(n);
  const tone = alert ? "bad" : isToolRequest(n) ? "accent" : job === "premarket" ? "accent" : "neutral";
  return html`<details class="disclose"${open ? raw(" open") : ""}>
    <summary class="row">
      ${dot(tone)}
      <div class="row-main"><div class="row-title">${n.title}</div><div class="row-desc">${excerpt(n.body)}</div></div>
      <div class="row-right">${alert ? chip("bad", "alert") : ""}<span class="text-meta">${noteAttribution(n)}</span>${noteIdeas(n)}<span class="num-sm ink-dim" title="${localTime(n.createdAt)}">${ageWord(n.createdAt)}</span><span class="chev" aria-hidden="true">›</span></div>
    </summary>
    <div class="disclose-body">
      <p class="text-meta" style="margin-bottom:8px">${localTime(n.createdAt)} · ${n.source || "source not recorded"}${n.symbols?.length ? html` · ${n.symbols.map((s, i) => html`${i ? ", " : ""}${symLink(s)}`)}` : ""}</p>
      <div class="md measure">${raw(renderMarkdown(n.body, { symbols: arr(n.symbols) }))}</div>
      ${n.sources?.length ? html`<p class="text-meta" style="margin-top:8px">Sources: ${n.sources.map((s, i) => html`${i ? " · " : ""}${sourceLink(s)}`)}</p>` : ""}
    </div>
  </details>`;
}

function reportSection(notes, overview, ideas) {
  const blocked = gate(notes, "notes unavailable");
  const list = blocked ? [] : sortNotes(arr(notes.notes));
  const report = list.find(isMorningReport);
  const { current: alerts, earlier } = reportAlerts(list, report);
  const others = list.filter((n) => n !== report && !isToolRequest(n) && !isAlert(n));
  let article;
  if (blocked) article = blocked;
  else if (!report) article = empty("No pre-market report yet. When the background job runs it lands here, rendered in full.");
  else {
    const r = splitReport(report.body);
    article = html`<article>
      ${r.asOf ? html`<p class="text-meta report-asof pretty">${raw(renderInline(r.asOf, []))}</p>` : ""}
      ${noteBody(r.body, report.symbols, arr(report.sources))}
    </article>`;
  }
  const aside = html`<div class="stack-content">
    ${alerts.length ? html`<div class="emphasis bad"><div class="emphasis-head"><h3 class="text-section">${plural(alerts.length, "alert")}</h3><span class="text-meta">agent-flagged since report, newest first</span></div>
      <div class="emphasis-body rows">${firstPage(alerts, (a) => html`<div style="padding:8px 0"><div class="row-title">${a.title}</div><p class="text-meta">${localTime(a.createdAt)} · ${noteAttribution(a)}</p><div style="margin-top:6px">${noteIdeas(a)}${noteBody(a.body, a.symbols)}</div></div>`, 1)}</div></div>` : ""}
    ${earlier.length ? html`<details class="disclose earlier-alerts"><summary class="more-summary text-label">Earlier alerts (${earlier.length}) <span class="chev">›</span></summary><div class="rows">${firstPage(earlier, (n) => noteRow(n), 1)}</div></details>` : ""}
    ${bookBlock(overview)}
    ${earningsBlock(ideas)}
  </div>`;
  const reportsList = others.length ? sub({ title: "Background notes", hint: "newest first · overnight, after-close, news and persona notes", body: html`<div class="rows">${firstPage(others, (n) => noteRow(n), 1)}</div>` })
    : empty("No other agent notes yet.");
  return section({
    id: "report", title: "Morning report",
    slot: report ? html`<span class="num-sm ink-dim">${dot(isAlert(report) ? "bad" : "accent")} ${noteAttribution(report)} · ${ageWord(report.createdAt)}</span>` : "",
    body: html`<div class="report-layout"><div class="stack-content">${article}</div>${aside}</div><div style="margin-top:28px">${reportsList}</div>`,
  });
}

function bookBlock(overview) {
  const acct = overview?.account;
  const blocked = gate(acct, "account unavailable");
  if (blocked) return sub({ title: "Book", body: blocked });
  const holdings = [...arr(acct.holdings)].sort((a, b) => (b.weightPct ?? -Infinity) - (a.weightPct ?? -Infinity));
  return sub({
    title: "Book", hint: html`${acct.source === "flex_eod" ? "EOD statement" : acct.source ?? "account"} ${shortDay(acct.asOf)}`,
    body: html`${facts([
      fact({ label: "Invested", value: fmtPct(acct.investedPct, 1), shape: bullet({ value: acct.investedPct, label: `Invested ${acct.investedPct}% of NAV` }) }),
      fact({ label: "Cash", value: fmtPct(acct.cashPct, 1) }),
      fact({ label: "Positions", value: String(holdings.length) }),
    ])}
    <div style="margin-top:10px">${holdings.length ? table({
      caption: "Holdings by weight from the account statement",
      head: [["Symbol"], ["Weight", "r"], ["Day", "r"], ["20d", "r"], ["Trend"]],
      rows: holdings.map((h) => html`<tr>${td(html`${symLink(h.symbol)}<span class="sub-line">${h.barsAsOf ? `bars ${dayWord(h.barsAsOf, { year: true })}` : "bars unavailable"}</span>`, "sym")}${tdNum(fmtPct(h.weightPct, 1), "", isNum(h.unrealizedPct) ? `Unrealized ${fmtSignedPct(h.unrealizedPct)}` : undefined)}${tdNum(delta(h.chg1d, { cls: "" }))}${tdNum(delta(h.chg20d, { cls: "" }))}${td(status(trendTone(h.trend), trendWord(h.trend)))}</tr>`),
    }) : empty("No holdings in the statement.")}</div>
    ${acct.note ? html`<p class="text-meta pretty" style="margin-top:6px">${acct.note}</p>` : ""}`,
  });
}

function earningsBlock(ideas) {
  const rows = ideas?.holdingEarningsNext10d;
  const gaps = arr(ideas?.holdingEarningsUnavailable);
  if (!Array.isArray(rows)) return "";
  return sub({
    title: "Holdings reporting within 10 days", hint: "provider dates can be estimates",
    body: html`${rows.length ? table({
      caption: "Holdings with earnings in the next ten days",
      head: [["Symbol"], ["Date"], ["Time"], ["Est. EPS", "r"], ["Weight", "r"]],
      rows: [...rows].sort((a, b) => a.reportDate.localeCompare(b.reportDate)).map((r) => html`<tr>${td(symLink(r.symbol), "sym")}${td(dayWord(r.reportDate), "num-md ink")}${td(r.time ?? "—", "dim")}${tdNum(fmtNum(r.estimatedEPS))}${tdNum(fmtPct(r.weightPct, 1))}</tr>`),
    }) : empty(gaps.length ? "No reports found in available coverage." : "No holding reports in the next ten days.")}
    ${gaps.length ? html`<p class="text-meta warn-text">Earnings coverage unavailable for ${gaps.map((g) => g.symbol).join(", ")}; their dates are unknown.</p>` : ""}`,
  });
}

/* ── 2. ideas ─────────────────────────────────────────────────────────────────────────── */
function ideaIndex(ideas) {
  const by = new Map();
  for (const r of arr(ideas?.scoreboard?.recent)) by.set(r.id, { ...r });
  for (const r of arr(ideas?.recentIdeas)) by.set(r.id, { ...(by.get(r.id) ?? {}), ...r });
  return by;
}
function ideaChips(i) {
  const out = [];
  const e = i.entry ?? {};
  const cond = e.condition === "at_or_below" ? "at or below" : e.condition === "at_or_above" ? "at or above" : e.condition === "band" ? "inside band" : "";
  if (e.status === "pending") out.push(chip("accent", "entry pending", `${cond ? `Enters ${cond} the level` : "Waiting for the first common close"}${e.fillBy ? `, by ${e.fillBy}` : ""}`));
  else if (e.status === "traded") out.push(status("ok", "traded", `Entry level observed${e.observedOn ? ` on ${e.observedOn}` : ""}; not an execution`));
  else if (e.status === "expired") out.push(chip("dark", "expired", "The entry window closed without the level trading"));
  else if (e.status) out.push(chip("dark", e.status, e.coverage));
  if (i.exit?.hit === true) out.push(chip("bad", "exit hit", `Exit level observed${i.exit.observedOn ? ` on ${i.exit.observedOn}` : ""}`));
  else if (isNum(i.exit?.distancePct) && Math.abs(i.exit.distancePct) <= NEAR_EXIT_PCT) out.push(chip("warn", "near exit", `${fmtSignedPct(i.exit.distancePct)} to the exit level`));
  if (i.catalyst?.within5Sessions) out.push(chip("warn", `catalyst ${i.catalyst.sessionsAway === 0 ? "today" : `in ${plural(i.catalyst.sessionsAway, "session")}`}`, `Catalyst ${i.catalyst.date}`));
  if (i.horizon?.ended) out.push(chip("dark", "horizon ended"));
  else if (i.horizon?.endingWithin5Sessions) out.push(chip(null, `horizon in ${plural(i.horizon.sessionsAway, "session")}`, `Horizon ${i.horizon.date}`));
  return out;
}

function ideasSection(ideas) {
  const blocked = gate(ideas, "ideas unavailable");
  if (blocked) return section({ id: "ideas", title: "Ideas", body: blocked });
  const oi = ideas.openIdeas;
  const open = Array.isArray(oi?.ideas) ? oi.ideas : [];
  const idx = ideaIndex(ideas);
  const bench = oi?.benchmark ?? "SPY";
  const pending = open.filter((i) => i.entry?.status === "pending").length;
  const soon = open.filter((i) => i.catalyst?.within5Sessions).length;
  const rows = open.map((i) => {
    const rec = { ...(idx.get(i.id) ?? {}), ...i };
    const e = i.entry ?? {};
    const entrySub = e.distanceBasis === "condition" ? "to trigger" : e.distanceBasis === "observation_close" ? "vs entry" : "vs logged";
    const res = i.result ?? {};
    return html`<tr id="idea-${i.id}">
      ${td(html`${symLink(i.symbol)}<span class="tag">${i.kind ?? ""}</span><span class="sub-line">${rec.bucket ?? ""}${isNum(rec.sizePctNav) ? ` · ${rec.sizePctNav}% NAV` : ""}</span><span class="sub-line">${i.priceBasis === "cached_quote" ? `quote ${etTime(i.priceAsOf)}` : `EOD ${shortDay(i.priceAsOf)}`}</span>`, "sym")}
      ${td(html`<span class="ink" style="font-weight:500">${actionWord(i.action)}</span>${i.deskView && i.deskView !== i.action ? html` <span class="text-meta">· desk ${i.deskView}</span>` : ""}${rec.thesis ? html`<span class="sub-line clamp" title="${rec.thesis}${rec.invalidation ? ` Wrong if: ${rec.invalidation}` : ""}">${rec.thesis}</span>` : ""}`)}
      ${td(html`<span class="chips">${ideaChips(i)}</span>`)}
      ${tdNum(html`${fmtSignedPct(e.distancePct)}<span class="sub-line">${entrySub}</span>`, "", e.condition ? `Entry ${e.condition.replaceAll("_", " ")}${e.fillBy ? ` by ${e.fillBy}` : ""}` : undefined)}
      ${tdNum(html`${fmtSignedPct(i.exit?.distancePct)}<span class="sub-line">to exit</span>`)}
      ${tdNum(isNum(res.pct) ? delta(res.pct, { cls: "" }) : html`<span class="ink-dim" title="${res.unavailable ?? res.pendingEntry ?? ""}">pending</span>`)}
      ${tdNum(isNum(res.vsBenchmarkPct) ? html`<span class="${dirClass(res.vsBenchmarkPct)}">${fmtPp(res.vsBenchmarkPct)}</span>` : html`<span class="ink-dim">—</span>`)}
      ${td(html`<span class="ink">${originLabel(i.origin ?? rec.origin)}</span><span class="sub-line">${rec.source ?? ""}${rec.createdAt ? ` · ${shortDay(rec.createdAt)}` : ""}</span>`, "nowrap")}
      ${td(rec.model ?? html`<span class="ink-dim">not recorded</span>`, "nowrap", rec.model)}
      ${td(i.nextDate ? dayWord(i.nextDate) : "—", "num-md ink nowrap")}
    </tr>`;
  });
  return section({
    id: "ideas", title: "Ideas",
    hint: open.length ? `${plural(open.length, "open idea")} · ${pending} waiting for entry · ${soon} with a catalyst soon` : null,
    slot: html`<span class="num-sm ink-dim">${dot("neutral")} vs ${bench} · individually dated marks</span>`,
    body: open.length ? table({
      caption: `Open ideas with entry and exit status, hypothetical result against ${bench}, origin and model`, cls: "tall",
      head: [["Symbol"], ["Call"], ["Status"], ["Entry", "r"], ["Exit", "r"], ["Result", "r"], [`vs ${bench}`, "r"], ["Origin"], ["Model"], ["Next"]],
      rows,
    }) : empty(oi?.completedWindows ? `No open ideas; ${plural(oi.completedWindows, "research window")} completed.` : "No open ideas logged yet."),
    foot: `Traded and hit mean a stored daily range or recent cached quote met the condition, never an execution. Near exit means within ${NEAR_EXIT_PCT}% of the exit level. Distances are level ÷ the displayed dated mark − 1. Share results use matched closes; option results use expiry payoff, not an intraday fill.`,
  });
}

/* ── 3. who's right ───────────────────────────────────────────────────────────────────── */
function gradeCells(g) {
  const cell = (c) => c && isNum(c.avgVsBenchPct)
    ? tdNum(html`<span class="${dirClass(c.avgVsBenchPct)}">${fmtPp(c.avgVsBenchPct)}</span>`, "", `${plural(c.n, "graded call")}: average ${fmtSignedPct(c.avgPct)}; beat the benchmark ${c.beatBenchPct}%`)
    : tdNum(html`<span class="ink-dim">—</span>`);
  const beat = g?.d21 && isNum(g.d21.beatBenchPct) ? tdNum(fmtPct(g.d21.beatBenchPct), "", `${g.d21.beatBenchPct}% of ${plural(g.d21.n, "call")} beat at 21 sessions`) : tdNum(html`<span class="ink-dim">—</span>`);
  return html`${tdNum(html`${g?.ideas ?? 0}${g?.pendingFill ? html`<span class="text-meta"> (${g.pendingFill} pending)</span>` : ""}`, "", g?.pendingFill ? `${g.pendingFill} of these calls still waiting for an entry` : undefined)}${cell(g?.d5)}${cell(g?.d21)}${beat}${cell(g?.now)}`;
}
function gradeTable(summary, bench) {
  if (!summary) return empty("No graded ideas yet.");
  const groups = [["By model", summary.byModel, (k) => k], ["By origin", summary.byOrigin, originLabel], ["By run", summary.byRun, humanize]];
  const head = [["Who"], ["Calls", "r"], ["5 sessions", "r"], ["21 sessions", "r"], ["Beat", "r"], ["To date", "r"]];
  return table({
    caption: `Hypothetical idea grades against ${bench} by model, origin and run type`, cls: "no-pin summary-table",
    head,
    limit: 5,
    rows: [html`<tr><td class="sym">All calls</td>${gradeCells(summary.all)}</tr>`,
      ...groups.flatMap(([label, obj, name]) => obj && Object.keys(obj).length ? [html`<tr class="group-row"><td colspan="${head.length}">${label}</td></tr>`,
        ...Object.entries(obj).sort((a, b) => (b[1].ideas ?? 0) - (a[1].ideas ?? 0)).map(([k, g]) => html`<tr><td class="ink nowrap" style="font-weight:500">${name(k)}</td>${gradeCells(g)}</tr>`)] : [])],
  });
}

function scoreSection(overview, ideas) {
  const sb = overview?.scoreboard;
  const wealth = sb?.wealth;
  const comparatorLabel = (key) => `${wealth?.[key]?.symbol ?? key} (${wealth?.[key]?.currency ?? "—"})`;
  const grades = ideas?.scoreboard?.summary ?? sb?.summary;
  const bench = ideas?.openIdeas?.benchmark ?? "SPY";
  const hist = Array.isArray(overview?.wealthHistory) ? overview.wealthHistory : [];
  const left = gate(overview, "overview unavailable") ?? (wealth && !reasonOf(wealth) ? html`
    ${facts([
      fact({ label: "Account return (TWR)", value: html`<span class="${dirClass(wealth.twrPct)}">${fmtSignedPct(wealth.twrPct)}</span>`, context: `${shortDay(wealth.startDate)} – ${shortDay(wealth.through)} · ${wealth.currency}` }),
      fact({ label: `vs ${comparatorLabel("primary")}`, value: html`<span class="${dirClass(wealth.primary?.vsIndexPp)}">${fmtPp(wealth.primary?.vsIndexPp, 2)}</span>`, context: `index ${fmtSignedPct(wealth.primary?.returnPct)}` }),
      fact({ label: `vs ${comparatorLabel("nasdaq")}`, value: html`<span class="${dirClass(wealth.nasdaq?.vsIndexPp)}">${fmtPp(wealth.nasdaq?.vsIndexPp, 2)}</span>`, context: `index ${fmtSignedPct(wealth.nasdaq?.returnPct)}` }),
      fact({ label: `vs ${comparatorLabel("secondary")}`, value: html`<span class="${dirClass(wealth.secondary?.vsIndexPp)}">${fmtPp(wealth.secondary?.vsIndexPp, 2)}</span>`, context: `index ${fmtSignedPct(wealth.secondary?.returnPct)}` }),
      fact({ label: "Recorded days", value: String(wealth.points ?? hist.length), context: wealth.unknownFlowIntervals || wealth.coverage?.cashTransactionsAvailable === false ? "external-flow coverage incomplete" : wealth.flowDays ? `${plural(wealth.flowDays, "flow day")}` : "no recorded external flows" }),
    ])}
    <p class="text-meta pretty">${[wealth.primary, wealth.nasdaq].filter((c) => c?.line && c.basis !== "dividend_adjusted").map((c) => c.line).concat(wealth.benchmarkFootnote ? [wealth.benchmarkFootnote] : []).join(" ")}</p>
    ${wealth.coverage?.gaps?.length ? html`<p class="text-meta warn-text">${[...new Set(wealth.coverage.gaps.map((g) => g.reason))].join(" ")}</p>` : ""}
    ${hist.length > 1 ? html`<div class="chart-legend" style="margin-top:14px">
        <span class="legend-item"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--color-series-1)" stroke-width="2"></line></svg><span class="text-meta">Account TWR</span></span>
        <span class="legend-item"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--color-series-2)" stroke-width="2"></line></svg><span class="text-meta">${comparatorLabel("primary")}</span></span>
        <span class="legend-item"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--color-series-4)" stroke-width="2"></line></svg><span class="text-meta">${comparatorLabel("nasdaq")}</span></span>
        <span class="legend-item"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--color-series-3)" stroke-width="2"></line></svg><span class="text-meta">${comparatorLabel("secondary")}</span></span>
      </div><div class="chart" id="wealth-chart"></div>
      <details class="chart-table"><summary class="text-meta">Show the ${hist.length} points as a table</summary>${table({
        caption: "Account return and index returns with dividends reinvested, by recorded day", cls: "no-pin",
        head: [["Date"], ["Account", "r"], [comparatorLabel("primary"), "r"], [comparatorLabel("nasdaq"), "r"], [comparatorLabel("secondary"), "r"]],
        rows: [...hist].reverse().map((p) => html`<tr>${td(p.date, "num-md ink")}${tdNum(fmtSignedPct(p.twrPct))}${tdNum(fmtSignedPct(p.primaryPct))}${tdNum(fmtSignedPct(p.nasdaqPct))}${tdNum(fmtSignedPct(p.secondaryPct))}</tr>`),
      })}</details>` : empty("The return chart appears once two days are recorded.")}` : unavailable(reasonOf(wealth) ?? "No wealth history recorded yet."));
  const right = sub({ title: "Who's right", hint: `excess return vs ${bench}, pp`, body: html`${gradeTable(grades, bench)}<p class="text-meta pretty" style="margin-top:6px">Average excess return of hypothetical share calls over ${bench} at 5 and 21 sessions and to date; beat is the share ahead of ${bench} at 21 sessions; pending calls are included in the total. Hover a value for its sample size.</p>` });
  return section({
    id: "scoreboard", title: "Scoreboard",
    hint: "return vs benchmark, and whose calls worked",
    slot: wealth?.through ? html`<span class="num-sm ink-dim">${dot("neutral")} through ${shortDay(wealth.through)}</span>` : "",
    body: html`<div class="grid-2 score-top"><div class="sub">${left}</div>${right}</div>
      <div class="grid-2 wide-right" style="margin-top:var(--gap-section)">${tradingBlock(overview)}${gradedBlock(ideas, bench)}</div>`,
  });
}

function drawWealth(el, hist, wealth) {
  lineChart(el, {
    dates: hist.map((p) => p.date), height: 240, zero: true,
    format: (v) => fmtSignedPct(v), railFormat: (v) => fmtSignedPct(v, Math.abs(v) < 10 ? 1 : 0),
    ariaLabel: "Account time-weighted return and index returns with dividends reinvested.",
    series: [
      { label: "Account", color: "var(--color-series-1)", values: hist.map((p) => p.twrPct), width: 2 },
      { label: wealth?.primary?.symbol ?? "Primary", color: "var(--color-series-2)", values: hist.map((p) => p.primaryPct), width: 1.5 },
      { label: wealth?.nasdaq?.symbol ?? "Nasdaq", color: "var(--color-series-4)", values: hist.map((p) => p.nasdaqPct), width: 1.5 },
      { label: wealth?.secondary?.symbol ?? "Secondary", color: "var(--color-series-3)", values: hist.map((p) => p.secondaryPct), width: 1.5 },
    ],
  });
}

function tradingBlock(overview) {
  const periods = { ...(overview?.tradingPeriods ?? {}), all: overview?.scoreboard?.ownerTrading };
  const keys = ["30d", "90d", "all"].filter((k) => periods[k] && !reasonOf(periods[k]));
  if (!keys.length) return sub({ title: "Owner trading record", body: unavailable(reasonOf(periods.all) ?? "No broker trades in the statement.") });
  const row = (label, f, title) => html`<tr><td class="ink"${title ? raw(` title="${title}"`) : ""}>${label}</td>${keys.map((k) => tdNum(f(periods[k]) ?? "—"))}</tr>`;
  return sub({
    title: "Owner trading record", hint: "broker statement, daily trade decisions",
    body: html`${table({
      caption: "Owner trading record by period", cls: "no-pin summary-table",
      head: [["Measure"], ...keys.map((k) => [k === "all" ? "Since start" : k, "r"])],
      limit: 5,
      rows: [
        row("Closed trades", (p) => String(p.outcomes?.closedLots ?? "—")),
        row("Win rate", (p) => fmtPct(p.outcomes?.winRatePct)),
        row("Average winner", (p) => delta(p.outcomes?.avgWinningPct, { cls: "" })),
        row("Average loser", (p) => delta(p.outcomes?.avgLosingPct, { cls: "" })),
        row("Median hold, winners", (p) => isNum(p.outcomes?.medianWinnerHoldingDays) ? `${p.outcomes.medianWinnerHoldingDays}d` : "—"),
        row("Median hold, losers", (p) => isNum(p.outcomes?.medianLoserHoldingDays) ? `${p.outcomes.medianLoserHoldingDays}d` : "—"),
        row("Realized, % of NAV", (p) => delta(p.reportedRealizedPctNav, { cls: "", text: isNum(p.reportedRealizedPctNav) ? `${fmtSigned(p.reportedRealizedPctNav)}%` : "—" }), "Broker FIFO result divided by current NAV; not account return"),
        row("Round trips ≤5 days", (p) => String(p.quickRoundTrips?.count ?? "—")),
        row("Buys after a run", (p) => String(p.buysAfterRun?.count ?? "—")),
        row("Sales now higher", (p) => String(p.saleFollowThrough?.current?.higher ?? "—"))],
    })}
    <p class="text-meta pretty" style="margin-top:6px">${periods.all?.since ? `Since ${dayWord(periods.all.since, { year: true })}` : ""}${periods.all?.coverage?.statementThrough ? `; statement through ${shortDay(periods.all.coverage.statementThrough)}` : ""}. Trade counts group fills by company, side and New York day.</p>`,
  });
}

function gradedBlock(ideas, bench) {
  const recent = ideas?.scoreboard?.recent;
  if (!Array.isArray(recent)) return sub({ title: "Graded calls", body: unavailable(reasonOf(ideas?.scoreboard) ?? "No grades.") });
  const idx = ideaIndex(ideas);
  const cp = (c) => c && isNum(c.vsBenchPct) ? html`<span class="${dirClass(c.vsBenchPct)}">${fmtPp(c.vsBenchPct)}</span>` : html`<span class="ink-dim">—</span>`;
  const rowsFor = (list) => list.map((r) => html`<tr>
    ${td(shortDay(r.createdAt), "num-md ink nowrap")}${td(symLink(r.symbol), "sym")}
    ${td(html`${actionWord(r.action)}${r.fill === "pending" ? html` <span class="text-meta">· waiting</span>` : ""}`, "nowrap")}
    ${td(originLabel(r.origin), "nowrap")}${td(r.model ?? html`<span class="ink-dim">not recorded</span>`, "nowrap")}
    ${tdNum(cp(r.checkpoints?.["5d"]))}${tdNum(cp(r.checkpoints?.["21d"]))}${tdNum(isNum(r.nowVsBenchPct) ? html`<span class="${dirClass(r.nowVsBenchPct)}">${fmtPp(r.nowVsBenchPct)}</span>` : html`<span class="ink-dim">—</span>`)}
  </tr>`);
  const head = [["Logged"], ["Symbol"], ["Call"], ["Origin"], ["Model"], ["5d", "r"], ["21d", "r"], ["To date", "r"]];
  void idx;
  return sub({
    title: "Graded calls", hint: `newest first, vs ${bench} in pp`,
    body: recent.length ? table({ caption: "Most recent graded ideas", head, rows: rowsFor(recent) })
      : empty("No graded calls yet."),
  });
}

/* ── 4. market ────────────────────────────────────────────────────────────────────────── */
function marketSection(market) {
  const blocked = gate(market, "market unavailable");
  if (blocked) return section({ id: "market", title: "Market", body: html`${blocked}${themesBlock()}` });
  const m = market.market, macro = market.macro;
  const tape = gate(m, "market rows unavailable") ?? table({
    caption: "Market proxies at the last end-of-day close", wrapCls: "",
    head: [["Asset"], ["Last", "r"], ["30 closes"], ["Day", "r"], ["5d", "r", "hide-phone"], ["20d", "r"], ["YTD", "r", "hide-phone"], ["vs 50d", "r", "hide-phone"], ["RSI 14", "r", "hide-phone"]],
    rows: (arr(m.rows)).map((r) => html`<tr>
      ${td(html`<a href="#/symbol/${encodeURIComponent(r.symbol)}">${r.label ?? r.symbol}</a><span class="tag">${r.symbol}</span><span class="sub-line">${dayWord(r.asOf, { year: true })}</span>`, "sym")}
      ${tdNum(fmtPrice(r.close))}${td(arr(r.closes30).length ? sparkline(r.closes30.map((p) => p.close), { width: 76, height: 20, label: `Local closes ${r.closes30[0].date} – ${r.closes30.at(-1).date}` }) : "—")}${tdNum(delta(r.chg1d, { cls: "" }))}${tdNum(delta(r.chg5d, { cls: "" }), "hide-phone")}${tdNum(delta(r.chg20d, { cls: "" }))}${tdNum(delta(r.ytd, { cls: "" }), "hide-phone")}
      ${tdNum(delta(r.vsSma50, { cls: "" }), "hide-phone")}
      ${tdNum(html`${bullet({ value: r.rsi14, width: 40, ticks: [30, 70], tone: r.rsi14 >= 70 || r.rsi14 <= 30 ? "warn" : undefined, label: `RSI ${r.rsi14}` })} ${fmtNum(r.rsi14, 0)}`, "hide-phone", `Trend: ${trendWord(r.trend)}`)}
    </tr>`),
  });
  const b = m?.breadth;
  const nl = macro?.netLiquidity;
  const find = (id) => (arr(macro?.rows)).find((r) => r.id === id);
  const vix = find("VIXCLS"), t10 = find("DGS10"), hy = find("BAMLH0A0HYM2");
  const crypto = cachedCrypto(m?.crypto);
  const context = html`<div class="ledger">
    ${b ? html`<div><div class="text-label">Breadth · ${plural(b.stocks, "name")}</div><div class="v num">${fmtPct(b.pctAbove50d)} <span class="text-meta">above 50d</span></div><div class="text-meta">${fmtPct(b.pctAbove200d)} above 200d · ${fmtPct(b.pctUp20d)} up 20d</div></div>` : ""}
    ${nl ? html`<div><div class="text-label">US net liquidity</div><div class="v num">${fmtCompactUsdFromBillions(nl.billionsUsd)}</div><div class="text-meta num">${fmtSigned(nl.chg4w, 0)}B 4w · ${fmtSigned(nl.chg13w, 0)}B 13w</div></div>` : ""}
    ${vix ? html`<div><div class="text-label">VIX</div><div class="v num">${fmtNum(vix.value)}</div><div class="text-meta num">${fmtSigned(vix.chg1m)} 1m · ${shortDay(vix.date)}</div></div>` : ""}
    ${t10 ? html`<div><div class="text-label">10-year yield</div><div class="v num">${fmtNum(t10.value)}%</div><div class="text-meta num">${fmtSigned(t10.chg1m)} 1m · ${shortDay(t10.date)}</div></div>` : ""}
    ${hy ? html`<div><div class="text-label">High-yield spread</div><div class="v num">${fmtNum(hy.value)}%</div><div class="text-meta num">${fmtSigned(hy.chg1m)} 1m · ${shortDay(hy.date)}</div></div>` : ""}
    ${crypto.map((c) => html`<div><div class="text-label">${c.symbol} spot</div><div class="v num">$${fmtNum(c.spot?.priceUsd?.value, 0)}</div><div class="text-meta num">${isNum(cryptoChange(c)) ? html`<span class="${dirClass(cryptoChange(c))}">${fmtSignedPct(cryptoChange(c))}</span> 1d · ` : ""}cached ${cryptoAge(c)}</div></div>`)}
  </div>`;
  return section({
    id: "market", title: "Market",
    slot: html`<span class="num-sm ink-dim">${dot("neutral")} EOD ${m?.lastSession ? shortDay(m.lastSession) : ""} · local bars</span>`,
    body: html`<div class="grid-2 wide-left">
        ${sub({ title: "Market map", hint: "proxies, last close", body: tape })}
        <div class="stack-content">${sub({ title: "Market context", body: context })}${calendarBlock(macro)}</div>
      </div>
      <div style="margin-top:var(--gap-section)">${themesBlock()}</div>
      <div class="grid-2" style="margin-top:var(--gap-section)">${macroBlock(macro)}${liquidityBlock(macro)}</div>`,
  });
}

function favoritesSection(favorites) {
  const blocked = gate(favorites, "Favorites unavailable");
  if (blocked) return section({ id: "favorites", title: "Favorites coverage", body: blocked });
  const entries = arr(favorites.entries);
  const coverageReason = (entry) => {
    const reason = entry.status === "ready" ? "Daily history available."
      : entry.status === "insufficient_history" ? `Only ${entry.completeBars ?? 0} complete daily closes; at least 61 are needed for the existing screen.`
      : entry.reason;
    return html`${reason}${arr(entry.missingSessions).length ? ` ${plural(entry.missingSessions.length, "missing session")}.` : ""}${arr(entry.incompleteDates).length ? ` ${plural(entry.incompleteDates.length, "incomplete observation")}.` : ""}`;
  };
  return section({ id: "favorites", title: "Favorites coverage",
    hint: `${entries.length} of ${plural(favorites.total ?? entries.length, "saved entry", "saved entries")}`,
    body: html`<p class="text-meta pretty">Saved transcription from ${dayWord(favorites.sourceDate, { year: true })}. ${favorites.supported ?? 0} supported US entries; ${favorites.routeGaps ?? 0} unresolved or unsupported entries. Expected complete US close: ${dayWord(favorites.expectedThrough, { year: true })}. Data readiness is not a recommendation.</p>
      ${arr(favorites.omissions).map(omission => html`<p class="text-meta pretty">${omission}</p>`)}
      ${entries.length ? table({ caption: "Complete saved Favorites coverage", head: [["Company and coverage"], ["Instrument"], ["Latest complete close"]],
        rows: entries.map(entry => html`<tr>${td(html`${entry.label}<span class="sub-line favorites-reason">${coverageReason(entry)}</span>`, "sym")}
          ${td(html`<span class="favorites-cell-label">Instrument: </span>${entry.symbol && !["identity_unresolved", "unsupported_route", "identity_conflict"].includes(entry.status) ? symLink(entry.symbol) : entry.sourceSymbol}<span class="sub-line">${entry.venue ?? "Venue unresolved"}${entry.currency ? ` · ${entry.currency}` : ""}</span>`)}
          ${td(html`<span class="favorites-cell-label">Latest complete close: </span>${entry.asOf ? dayWord(entry.asOf, { year: true }) : "No supported history"}`, "nowrap")}</tr>`) }) : empty("The saved Favorites list is empty.")}`,
  });
}

function macroBlock(macro) {
  const blocked = gate(macro, "macro unavailable");
  if (blocked) return sub({ title: "Macro", body: blocked });
  const rows = arr(macro.rows);
  const val = (r) => isNum(r.yoyPct) ? `${fmtNum(r.yoyPct)}% y/y` : isNum(r.change) ? `${fmtSigned(r.change, 0)}k` : isNum(r.value) ? `${fmtNum(r.value)}${r.units === "Percent" && !/index|crude|VIX/i.test(r.label) ? "%" : ""}` : "—";
  const prev = (r) => isNum(r.previousYoyPct) ? `prev ${fmtNum(r.previousYoyPct)}%` : isNum(r.previousChange) ? `prev ${fmtSigned(r.previousChange, 0)}k` : isNum(r.previous) ? `prev ${fmtNum(r.previous)}` : "";
  const chg = (v) => isNum(v) ? html`<span class="${v === 0 ? "ink-mid" : "ink"}">${fmtSigned(v)}</span>` : html`<span class="ink-dim">—</span>`;
  return sub({
    title: "Macro", hint: "FRED series, each with its own date",
    body: table({
      caption: "Macro series with latest value and changes",
      head: [["Series"], ["Latest", "r"], ["1w", "r"], ["1m", "r"], ["3m", "r"], ["Date", "r"]],
      rows: rows.map((r) => html`<tr>${td(r.label, "ink")}${tdNum(val(r))}${isNum(r.chg1w) || isNum(r.chg1m) ? html`${tdNum(chg(r.chg1w))}${tdNum(chg(r.chg1m))}${tdNum(chg(r.chg3m))}` : html`<td class="n dim" colspan="3">${prev(r)}</td>`}${td(shortDay(r.date), "num-md ink-dim r nowrap")}</tr>`),
    }),
  });
}

function liquidityBlock(macro) {
  const gl = macro?.globalLiquidity;
  if (!gl || reasonOf(gl)) return sub({ title: "Central bank balance sheets", body: unavailable(reasonOf(gl) ?? "No liquidity data.") });
  const banks = arr(gl.centralBanks);
  const pct = (c) => c && isNum(c.pct) ? delta(c.pct, { cls: "" }) : html`<span class="ink-dim">—</span>`;
  const combined = gl.combined;
  return sub({
    title: "Central bank balance sheets", hint: "local currency, gross assets",
    body: html`${table({
      caption: "Central bank total assets and changes",
      head: [["Bank"], ["Assets", "r"], ["1w", "r"], ["1m", "r"], ["3m", "r"], ["Date", "r"]],
      rows: banks.map((c) => html`<tr>${td(c.bank, "ink")}${tdNum(`${fmtCompact(c.billionsLocal * 1e9, 2)} ${c.currency}`)}${tdNum(pct(c.change1w))}${tdNum(pct(c.change1m))}${tdNum(pct(c.change3m))}${td(dayWord(c.date, { year: true }), "num-md ink-dim r nowrap")}</tr>`),
    })}
    <p class="text-meta pretty" style="margin-top:6px">${isNum(combined?.billionsUsd) ? `Combined ${fmtCompactUsdFromBillions(combined.billionsUsd)} across ${combined.coveredBanks?.join(", ")}.` : `No combined USD total: ${(arr(combined?.missing)).length} of ${banks.length} banks lack a USD conversion.`} Assets are stocks, not flows into markets.</p>`,
  });
}

function calendarBlock(macro) {
  const cal = macro?.releaseCalendar;
  if (!cal) return "";
  const events = arr(cal.events);
  const dark = (arr(cal.coverage)).filter((c) => c.status !== "ok" && c.status !== "available");
  return sub({
    title: "Release calendar", hint: `${shortDay(cal.from)} – ${shortDay(cal.through)}`,
    body: html`${events.length ? table({
      caption: "Scheduled macro releases", cls: "no-pin",
      head: [["Date"], ["Release"]],
      rows: events.map((e) => html`<tr>${td(dayWord(e.date), "num-md ink nowrap")}${td(e.release ?? e.name ?? "—", "ink")}</tr>`),
    }) : empty("No release dates in the cached calendar for this window.")}
    ${dark.length ? html`<p class="text-meta pretty" style="margin-top:6px">${chip("dark", "no coverage")} ${dark.map((c) => c.release).join(", ")}.</p>` : ""}
    ${cal.fomc && cal.fomc.meetingCalendarAvailable === false ? html`<p class="text-meta pretty" style="margin-top:4px">FOMC meeting dates are not in this feed.</p>` : ""}`,
  });
}

/* ── 5. discovery ─────────────────────────────────────────────────────────────────────── */
const secLink = (url, label = "filing") => url ? sourceLink(url, label) : "—";

function discoverySection(d) {
  const blocked = gate(d, "discovery unavailable");
  if (blocked) return section({ id: "discovery", title: "Beyond the book", body: blocked });
  const universe = d.symbols?.length ?? 0;
  return section({
    id: "discovery", title: "Beyond the book",
    hint: `${plural(universe, "configured theme name")}, not a market-wide scan`,
    body: html`<div class="grid-3">${insiderBlock(d.insiderClusters)}${stakesBlock(d.stakes)}${eventsBlock(d.events)}</div>
      <details class="disclose list-expand"><summary class="more-summary text-label">Show all (6 sources) <span class="chev">›</span></summary>
        <div class="grid-3">${optionsBlock(d.optionsActivity)}${rvolBlock(d.rvolLeaders)}${shortBlock(d.shortInterest)}</div>
      </details>`,
  });
}
function errorsLine(x) {
  const errs = arr(x?.errors);
  return errs.length ? html`<p class="text-meta warn-text" style="margin-top:6px">${plural(errs.length, "read error")}: ${errs.slice(0, 3).map((e) => typeof e === "string" ? e : e.symbol ?? e.source ?? JSON.stringify(e)).join("; ")}</p>` : "";
}
function insiderBlock(x) {
  const blocked = gate(x, "unavailable");
  const clusters = [...arr(x?.clusters)].sort((a, b) => {
    const value = (c) => arr(c.purchases).reduce((sum, p) => sum + (p.valueUsd ?? 0), 0);
    return value(b) - value(a);
  });
  return sub({
    title: "Insider purchase clusters", hint: x?.since ? `Form 4 buys ${shortDay(x.since)} – ${shortDay(x.through)}` : null,
    body: blocked ?? html`${clusters.length ? table({
      caption: "Companies where two or more insiders bought shares",
      head: [["Symbol"], ["Buyers"], ["Priced value", "r"], ["Last", "r"], ["SEC"]],
      rows: clusters.map((c) => {
        const value = (arr(c.purchases)).reduce((s, p) => s + (isNum(p.valueUsd) ? p.valueUsd : 0), 0);
        const last = (arr(c.purchases)).map((p) => p.lastDate).sort().at(-1);
        const link = c.purchases?.[0]?.filings?.[0]?.source;
        return html`<tr>${td(symLink(c.symbol), "sym")}${td(html`<span class="num-sm ink">${c.distinctReportingOwners}</span> <span class="text-meta">${(arr(c.owners)).map((o) => o.role).filter(Boolean).join(", ")}</span>`, "nowrap")}${tdNum(value ? `$${fmtCompact(value)}` : "—")}${td(shortDay(last), "num-md ink r nowrap")}${td(secLink(link))}</tr>`;
      }),
    }) : empty(`No purchase clusters among ${plural(x?.scannedCompanies ?? 0, "company", "companies")} scanned.`)}
    ${x?.uncertainCandidates?.length ? html`<p class="text-meta">${plural(x.uncertainCandidates.length, "uncertain candidate")} pending amendment review.</p>` : ""}${errorsLine(x)}`,
  });
}
function stakesBlock(x) {
  const blocked = gate(x, "unavailable");
  const filings = [...arr(x?.filings)].sort((a, b) => (b.filed ?? "").localeCompare(a.filed ?? ""));
  return sub({
    title: "Large holder stakes", hint: "Schedule 13D/G",
    body: blocked ?? html`${filings.length ? table({
      caption: "Schedule 13D and 13G filings",
      head: [["Symbol"], ["Filer"], ["Stake", "r"], ["Form"], ["Filed", "r"], ["SEC"]],
      rows: filings.map((f) => {
        const top = (arr(f.reportingPersons)).filter((p) => isNum(p.stakePct)).sort((a, b) => b.stakePct - a.stakePct)[0];
        return html`<tr>${td(f.issuerSymbols?.[0] ? symLink(f.issuerSymbols[0]) : f.company ?? "—", "sym")}${td(f.filer?.name ?? top?.name ?? "—")}${tdNum(top ? fmtPct(top.stakePct, 1) : "—")}${td(html`${f.form}${f.amended ? html` <span class="text-meta">amend.</span>` : ""}`)}${td(shortDay(f.filed), "num-md ink r nowrap")}${td(secLink(f.source))}</tr>`;
      }),
    }) : empty(`No 13D/G filings for these names between ${shortDay(x?.since)} and ${shortDay(x?.through)}.`)}${errorsLine(x)}`,
  });
}
function eventsBlock(x) {
  const blocked = gate(x, "unavailable");
  const filings = [...arr(x?.filings)].sort((a, b) => (b.filed ?? "").localeCompare(a.filed ?? ""));
  return sub({
    title: "8-K events", hint: x?.since ? `${shortDay(x.since)} – ${shortDay(x.through)}` : null,
    body: blocked ?? html`${filings.length ? table({
      caption: "Form 8-K filings by item",
      head: [["Symbol"], ["Filed", "r"], ["Items"], ["SEC"]],
      rows: filings.map((f) => html`<tr>${td(symLink(f.symbol), "sym")}${td(shortDay(f.filed), "num-md ink r nowrap")}${td(html`<span class="clamp" style="max-width:30ch">${(arr(f.items)).map((it, i) => html`${i ? " · " : ""}<span class="num-sm ink">${it.item}</span>${it.description ? html` <span class="text-meta">${it.description}</span>` : ""}`)}</span>`)}${td(secLink(f.source, f.amended ? "8-K/A" : "8-K"))}</tr>`),
    }) : empty("No 8-K filings for these names in the window.")}${errorsLine(x)}`,
  });
}
function optionsBlock(x) {
  const blocked = gate(x, "unavailable");
  const rows = [...arr(x?.rows)].sort((a, b) => (b.total?.volume ?? -Infinity) - (a.total?.volume ?? -Infinity));
  const session = rows[0]?.session;
  return sub({
    title: "Options activity", hint: session ? `stored session ${shortDay(session)}` : "stored chains",
    body: blocked ?? html`${rows.length ? table({
      caption: "Options volume and open interest by underlying",
      head: [["Symbol"], ["Volume", "r"], ["Vol/OI", "r"], ["Calls"], ["Top contract"]],
      rows: rows.filter((r) => r.total).map((r) => {
        const top = r.largestVolumeContracts?.[0];
        return html`<tr>${td(symLink(r.symbol), "sym")}${tdNum(fmtCompact(r.total?.volume), "", `Open interest ${fmtCompact(r.total?.openInterest)}`)}${tdNum(fmtNum(r.total?.volumeToOpenInterest))}
          ${td(html`${bullet({ value: r.callShareOfVolumePct, width: 40, ticks: [50], label: `${r.callShareOfVolumePct}% of volume in calls` })} <span class="num-sm ink">${fmtPct(r.callShareOfVolumePct)}</span>`, "nowrap")}
          ${td(top ? html`<span class="num-sm ink">${top.side} ${fmtPrice(top.strike)}</span> <span class="text-meta">${shortDay(top.expiration)}</span>` : "—", "nowrap")}</tr>`;
      }),
    }) : empty("No stored options activity for these names.")}
    <p class="text-meta pretty" style="margin-top:6px">Activity is not proof of opening trades or intent.</p>`,
  });
}
function rvolBlock(x) {
  const blocked = gate(x, "unavailable");
  const rows = [...arr(x?.rows)].sort((a, b) => (b.rvol20 ?? -Infinity) - (a.rvol20 ?? -Infinity));
  return sub({
    title: "Volume spikes", hint: "last session vs 20-day average",
    body: blocked ?? (rows.length ? table({
      caption: "Highest relative volume in the last session",
      head: [["Symbol"], ["RVOL", "r"], ["Day", "r"], ["20d", "r"], ["From high", "r"]],
      rows: rows.map((r) => html`<tr>${td(symLink(r.symbol), "sym")}${tdNum(html`<span class="${r.rvol20 >= 2 ? "warn-text" : "ink"}">${fmtNum(r.rvol20, 1)}×</span>`)}${tdNum(delta(r.chg1d, { cls: "" }))}${tdNum(delta(r.chg20d, { cls: "" }))}${tdNum(fmtSignedPct(r.from52wHigh))}</tr>`),
    }) : empty("No names scanned.")),
  });
}
function shortBlock(x) {
  const blocked = gate(x, "unavailable");
  const rows = [...arr(x?.rows)].sort((a, b) => (b.shortShares ?? -Infinity) - (a.shortShares ?? -Infinity));
  return sub({
    title: "Short interest", hint: x?.settlementDate ? `FINRA, settled ${shortDay(x.settlementDate)}` : "FINRA",
    body: blocked ?? (rows.length ? table({
      caption: "Short interest and days to cover",
      head: [["Symbol"], ["Short shares", "r"], ["Days to cover", "r"]],
      rows: rows.map((r) => html`<tr>${td(symLink(r.symbol), "sym")}${tdNum(r.status === "reported" ? fmtCompact(r.shortShares, 2) : html`<span class="ink-dim">${r.status ?? "—"}</span>`)}${tdNum(fmtNum(r.daysToCover, 1), "", `Average daily volume ${fmtCompact(r.averageDailyVolume, 2)}`)}</tr>`),
    }) : empty("No short-interest rows.")),
  });
}

/* ── 6. agent activity ────────────────────────────────────────────────────────────────── */
function activitySection(notes, history) {
  const list = Array.isArray(notes?.notes) ? sortNotes(notes.notes) : [];
  const requests = list.filter(isToolRequest);
  const runs = sub({
    title: "Job runs", hint: "start, model, outcome and credits",
    body: gate(history, "job logs unavailable") ?? html`${arr(history?.runs).length ? table({
      caption: "Recent recorded job runs, newest first",
      head: [["Job"], ["Start"], ["End"], ["Engine / model"], ["Outcome"], ["MD credits", "r"]],
      rows: history.runs.map((j) => html`<tr>${td(j.job, "sym")}${td(localTime(j.start), "nowrap", j.startBasis)}${td(j.end ? localTime(j.end) : "not recorded", "nowrap")}${td(`${j.engine ?? "unknown"} / ${j.model ?? "not recorded"}`, "nowrap")}${td(status(j.outcome === "ok" ? "ok" : j.outcome === "unknown" ? "neutral" : "warn", j.outcome === "unknown" ? "not recorded" : j.outcome))}${tdNum(j.marketDataCredits ?? "—")}</tr>`),
    }) : empty("No job logs recorded.")}<p class="text-meta pretty" style="margin-top:6px">${arr(history?.runs).filter((j) => j.outcome === "unknown").length} outcomes and ${arr(history?.runs).filter((j) => j.marketDataCredits === null).length} credit totals unrecorded. Filename starts are approximate.${history?.omitted ? ` ${history.omitted} older log files outside this response.` : ""}${history?.unreadable ? ` ${history.unreadable} log files unreadable.` : ""}</p>`,
  });
  const tools = sub({
    title: "Tool requests", hint: "what the agents asked the desk to add",
    body: requests.length ? html`<div class="rows">${firstPage(requests, (n) => noteRow(n), 1)}</div>` : empty("No tool requests filed. Agents file a note titled \"Tool request: …\" when a tool is missing or wrong."),
  });
  return section({ id: "activity", title: "Agent activity", body: html`<div class="grid-2">${runs}${tools}</div>` });
}

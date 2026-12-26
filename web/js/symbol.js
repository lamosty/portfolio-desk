// Symbol page: price with levels and the agents' entry/exit lines, technicals, fundamentals,
// earnings, options relative value, the calls and notes on this name, and the explicit refresh.
import { arr, html, raw, isNum, fmtSignedPct, fmtPp, fmtPct, fmtPrice, fmtNum, fmtCompact, ratioX, dirClass, dayWord, shortDay,
  etTime, localTime, ageWord, plural, reasonOf, humanize } from "./util.js";
import { dot, chip, status, dotLabel, delta, section, sub, fact, facts, empty, unavailable, gate, table, td, tdNum, symLink, bullet, rangeBar, trendTone, trendWord, sourceLink } from "./ui.js";
import { priceChart, lineChart, miniBars } from "./charts.js";
import { getPanel, forget, refreshPreview, refreshRun, refreshProblem } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { sortNotes, noteJob, noteModel, isAlert, excerpt } from "./notes.js";
import { originLabel } from "./today.js";

const KINDS = [["quote", "Quote"], ["options", "Options chain"], ["earnings", "Earnings"], ["fundamentals", "Fundamentals"], ["rvol", "Intraday volume"]];

export async function renderSymbol(root, ticker) {
  root.innerHTML = String(html`<a class="crumb text-label" href="#/">← Today</a><header class="page-header"><div class="sym-title"><h1>${ticker}</h1><span class="text-meta">Reading cached data…</span></div></header>`);
  const [r, ideasR, notesR] = await Promise.all([getPanel(`/api/symbol/${encodeURIComponent(ticker)}`), getPanel("/api/ideas"), getPanel("/api/notes")]);
  const d = r.data;
  if (reasonOf(d)) {
    root.innerHTML = String(html`<a class="crumb text-label" href="#/">← Today</a><header class="page-header"><div class="sym-title"><h1>${ticker}</h1></div></header>${unavailable(reasonOf(d))}`);
    return;
  }
  const s = d.symbol ?? {};
  const tech = typeof s.technicals === "object" && s.technicals ? s.technicals : null;
  const fund = s.fundamentals && !reasonOf(s.fundamentals) ? s.fundamentals : null;
  const bars = Array.isArray(d.bars) ? d.bars.filter((b) => isNum(b.close)) : [];
  const calls = callsFor(ticker, ideasR.data);
  const quote = d.quote && !reasonOf(d.quote) ? d.quote : null;

  root.innerHTML = String(html`
    <a class="crumb text-label" href="#/">← Today</a>
    <header class="page-header" style="margin-bottom:12px">
      <div>
        <div class="sym-title"><h1>${ticker}</h1><span class="text-body">${fund?.company ?? ""}</span>${(arr(s.themes)).map((t) => chip(null, t))}${isNum(s.heldWeightPct) && s.heldWeightPct > 0 ? chip("accent", `held ${fmtPct(s.heldWeightPct, 1)} of NAV`) : ""}</div>
        <div class="price-line">${tech ? html`<span class="px num">${fmtPrice(tech.close)}</span>${delta(tech.chg1d, { cls: "num" })}<span class="text-meta">EOD close ${dayWord(tech.asOf, { year: true })}</span>` : html`<span class="text-body">${typeof s.technicals === "string" ? s.technicals : "No local bars for this symbol."}</span>`}
          ${quote ? html`<span class="text-meta">· cached quote <span class="num ink">${fmtPrice(quote.last)}</span> ${etTime(quote.updated)}</span>` : ""}</div>
      </div>
      <div class="right-slot">${r.meta?.demo ? html`<span class="chip warn">${dot("warn")}synthetic demo data</span>` : ""}</div>
    </header>
    ${tech ? facts([
      fact({ label: "5 sessions", value: html`<span class="${dirClass(tech.chg5d)}">${fmtSignedPct(tech.chg5d)}</span>` }),
      fact({ label: "20 sessions", value: html`<span class="${dirClass(tech.chg20d)}">${fmtSignedPct(tech.chg20d)}</span>`, context: isNum(s.relativeToSpy?.d20) ? `${fmtPp(s.relativeToSpy.d20)} vs SPY` : null }),
      fact({ label: "60 sessions", value: html`<span class="${dirClass(tech.chg60d)}">${fmtSignedPct(tech.chg60d)}</span>`, context: isNum(s.relativeToSpy?.d60) ? `${fmtPp(s.relativeToSpy.d60)} vs SPY` : null }),
      fact({ label: "Year to date", value: html`<span class="${dirClass(tech.ytd)}">${fmtSignedPct(tech.ytd)}</span>` }),
      fact({ label: "52-week range", value: fmtSignedPct(tech.from52wHigh), context: "from the high", shape: isNum(tech.from52wHigh) && isNum(tech.from52wLow) ? rangeBar({ lo: 0, hi: 1, value: positionInRange(tech), label: "Position in the 52-week range" }) : null }),
      fact({ label: "Trend", value: html`<span class="state-word">${dot(trendTone(tech.trend), "lg")}${trendWord(tech.trend)}</span>`, valueCls: "", context: `RSI ${fmtNum(tech.rsi14, 0)} · ATR ${fmtPct(tech.atrPct, 1)}` }),
    ]) : ""}
    <div class="stack" style="margin-top:28px">
      ${section({ id: "chart", title: "Price and levels", hint: bars.length ? `${plural(bars.length, "session")} through ${shortDay(bars.at(-1).date)}` : null,
        slot: bars.length > 1 ? legend(calls.lines.length > 0) : "",
        body: bars.length > 1 ? html`<div class="chart" id="price-chart"></div>${levelsTable(s, tech, calls)}` : empty("No local daily bars, so no chart. Missing prices are never filled in.") })}
      <div class="grid-2">${technicalsBlock(tech, s)}${callsBlock(ticker, calls, ideasR.data)}</div>
      ${fundamentalsSection(s.fundamentals)}
      <div class="grid-2">${earningsBlock(d.earnings, s.earnings)}${optionsBlock(d.optionRelativeValue)}</div>
      ${notesBlock(ticker, notesR.data)}
      ${refreshSection(ticker)}
    </div>
    <footer class="page-footer text-meta pretty">Cached reads only; the refresh above is the one action that can spend provider credits, and it shows its cost first. ${r.meta?.note ?? ""}</footer>`);

  if (bars.length > 1) {
    const lines = [
      ...(arr(s.levels)).map((l) => ({ price: l.price, kind: l.kind === "support" ? "support" : "resistance", label: `${humanize(l.kind)} ${fmtPrice(l.price)} · ${plural(l.touches, "touch", "touches")}, last ${l.lastTouch}` })),
      ...calls.lines,
    ];
    const markers = [...(arr(d.earnings?.recent)), ...(arr(s.earnings?.recent))].map((e) => ({ date: nearestBar(bars, e.reportDate), label: `Earnings ${e.reportDate}${isNum(e.reportedEPS) ? ` · EPS ${e.reportedEPS} vs ${e.estimatedEPS}` : ""}` })).filter((m) => m.date);
    priceChart(root.querySelector("#price-chart"), { bars, lines, markers, symbol: ticker });
  }
  const termEl = root.querySelector("#term-chart");
  if (termEl) drawTerm(termEl, d.optionRelativeValue?.rows?.[0]);
  wireRefresh(root, ticker);
}

function positionInRange(t) {
  // close = high × (1 + fromHigh) = low × (1 + fromLow) → position = (close − low) / (high − low)
  const hi = 1 / (1 + t.from52wHigh / 100), lo = 1 / (1 + t.from52wLow / 100);
  return hi === lo ? 0.5 : (1 - lo) / (hi - lo);
}
const nearestBar = (bars, date) => bars.find((b) => b.date >= date)?.date ?? null;

function legend(withAgent) {
  const item = (stroke, dash, label) => html`<span class="legend-item"><svg width="18" height="8"><line x1="0" x2="18" y1="4" y2="4" stroke="${stroke}" stroke-width="1.75" ${dash ? raw(`stroke-dasharray="${dash}"`) : ""}></line></svg><span class="text-meta">${label}</span></span>`;
  return html`<span class="chart-legend" style="margin:0">${item("var(--color-ink)", "", "Close")}${item("var(--color-series-3)", "6 3", "SMA50")}${item("var(--color-series-2)", "2 3", "SMA200")}${item("var(--color-ok)", "5 5", "Support")}${item("var(--color-warn)", "5 5", "Resistance")}${withAgent ? html`${item("var(--color-accent)", "", "Idea entry")}${item("var(--color-bad)", "3 3", "Idea exit")}` : ""}</span>`;
}

function callsFor(ticker, ideas) {
  const recent = (arr(ideas?.recentIdeas)).filter((i) => i.symbol === ticker);
  const grades = new Map((arr(ideas?.scoreboard?.recent)).map((g) => [g.id, g]));
  const open = new Map((arr(ideas?.openIdeas?.ideas)).filter((i) => i.symbol === ticker).map((i) => [i.id, i]));
  const lines = [];
  for (const i of recent) {
    if (!open.has(i.id)) continue;
    const entry = i.entryMax ?? i.entryMin ?? i.entryPrice;
    if (isNum(entry)) lines.push({ price: entry, kind: "entry", label: `${i.id} entry ${i.entryMax !== undefined ? "at or below" : i.entryMin !== undefined ? "at or above" : "reference"} ${fmtPrice(entry)} · ${i.model ?? "model not recorded"}` });
    if (isNum(i.exitPrice)) lines.push({ price: i.exitPrice, kind: "exit", label: `${i.id} exit ${fmtPrice(i.exitPrice)} · ${i.model ?? "model not recorded"}` });
  }
  return { recent, grades, open, lines };
}

function levelsTable(s, tech, calls) {
  const levels = arr(s.levels);
  const pb = tech?.pullbackFromHigh;
  return html`<div class="grid-2" style="margin-top:16px">
    ${sub({ title: "Support and resistance", hint: "price clusters with touches", body: levels.length ? table({
      caption: "Support and resistance levels", cls: "no-pin",
      head: [["Level"], ["Price", "r"], ["Distance", "r"], ["Touches", "r"], ["Last touch", "r"]],
      rows: levels.map((l) => html`<tr>${td(dotLabel(l.kind === "support" ? "ok" : "warn", humanize(l.kind)))}${tdNum(fmtPrice(l.price))}${tdNum(fmtSignedPct(l.distancePct))}${tdNum(String(l.touches))}${td(shortDay(l.lastTouch), "num-md ink r")}</tr>`),
    }) : empty("No levels found in the local bars.") })}
    ${sub({ title: "Pullback and the agents' levels", body: html`${pb ? html`<p class="text-body">High <span class="num ink">${fmtPrice(pb.high)}</span> on ${dayWord(pb.highDate)}; low since <span class="num ink">${fmtPrice(pb.low)}</span> on ${dayWord(pb.lowDate)}; deepest pullback <span class="num ink">${fmtSignedPct(pb.deepestPct)}</span>.</p>` : ""}
      ${calls.lines.length ? html`<div class="rows" style="margin-top:8px">${calls.lines.map((l) => html`<div class="row" style="min-height:0;padding:6px 0">${dot(l.kind === "entry" ? "accent" : "bad")}<div class="row-main text-body">${l.label}</div></div>`)}</div>` : empty("No open idea draws a level on this chart.")}` })}
  </div>`;
}

function technicalsBlock(t, s) {
  if (!t) return sub({ title: "Technicals", body: unavailable(typeof s.technicals === "string" ? s.technicals : "No technicals.") });
  const row = (label, value) => html`<tr>${td(label, "ink")}${tdNum(value)}</tr>`;
  return sub({ title: "Technicals", hint: `EOD ${shortDay(t.asOf)}`, body: table({
    caption: "Technical readings", cls: "no-pin",
    head: [["Reading"], ["Value", "r"]],
    rows: html`${row("vs 20-day average", delta(t.vsSma20, { cls: "" }))}${row("vs 50-day average", delta(t.vsSma50, { cls: "" }))}${row("vs 200-day average", delta(t.vsSma200, { cls: "" }))}
      ${row("RSI 14", html`${bullet({ value: t.rsi14, width: 56, ticks: [30, 70], tone: t.rsi14 >= 70 || t.rsi14 <= 30 ? "warn" : undefined, label: `RSI ${t.rsi14}` })} ${fmtNum(t.rsi14, 1)}`)}
      ${row("Average true range", fmtPct(t.atrPct, 2))}${row("Volume vs 20-day", isNum(t.rvol20) ? `${fmtNum(t.rvol20, 1)}×` : "—")}
      ${row("From 52-week high", fmtSignedPct(t.from52wHigh))}${row("From 52-week low", fmtSignedPct(t.from52wLow))}
      ${row("vs SPY, 20 / 60 / 120 sessions", html`${["d20", "d60", "d120"].map((k, i) => html`${i ? " / " : ""}<span class="${dirClass(s.relativeToSpy?.[k])}">${fmtPp(s.relativeToSpy?.[k])}</span>`)}`)}
      ${s.intradayVolume && reasonOf(s.intradayVolume) ? html`<tr>${td("Time-of-day volume", "ink")}${td(reasonOf(s.intradayVolume), "dim")}</tr>` : ""}`,
  }) });
}

function callsBlock(ticker, calls, ideas) {
  if (reasonOf(ideas)) return sub({ title: `Calls on ${ticker}`, body: unavailable(reasonOf(ideas)) });
  const { recent, grades, open } = calls;
  return sub({ title: `Calls on ${ticker}`, hint: "newest first; grades are hypothetical", body: recent.length ? html`<div class="rows">${recent.map((i) => {
    const g = grades.get(i.id), o = open.get(i.id);
    const res = o?.result;
    const result = res && isNum(res.vsBenchmarkPct) ? html`<span class="num-sm ${dirClass(res.vsBenchmarkPct)}" title="vs benchmark since entry">${fmtPp(res.vsBenchmarkPct)} vs SPY</span>`
      : g && isNum(g.nowVsBenchPct) ? html`<span class="num-sm ${dirClass(g.nowVsBenchPct)}" title="graded vs benchmark">${fmtPp(g.nowVsBenchPct)} vs SPY</span>`
      : html`<span class="text-meta">${g?.fill === "pending" ? "waiting for entry" : "ungraded"}</span>`;
    return html`<div class="row">
      ${dot(o ? "accent" : "neutral")}
      <div class="row-main"><div class="row-title">${i.action[0].toUpperCase() + i.action.slice(1)}${i.deskView && i.deskView !== i.action ? html` <span class="text-meta">· desk ${i.deskView}</span>` : ""} <span class="text-meta">· ${i.bucket ?? ""}${isNum(i.sizePctNav) ? ` · ${i.sizePctNav}% NAV` : ""}${i.horizonDays ? ` · ${i.horizonDays}d horizon` : ""}</span></div>
        <div class="row-desc">${i.thesis ?? ""}${i.invalidation ? html` <span class="ink-dim">Wrong if: ${i.invalidation}</span>` : ""}</div>
        <div class="row-meta">${chip(null, originLabel(i.origin))}<span class="text-meta">${i.model ?? "model not recorded"}</span>${result}<span class="num-sm ink-dim">${shortDay(i.createdAt)}</span>${o ? chip("accent", "open") : ""}</div></div>
    </div>`;
  })}</div>` : empty(`No logged ideas on ${ticker} in the 30 most recent.`) });
}

function fundamentalsSection(f) {
  const blocked = gate(f, "no SEC fundamentals");
  if (blocked) return section({ title: "Fundamentals", body: blocked });
  const t = f.ttm ?? {}, v = f.valuation ?? {};
  const q = arr(f.quarters);
  const val = (x) => x?.value;
  return section({
    id: "fundamentals", title: "Fundamentals", hint: `US GAAP from SEC filings · latest quarter ${shortDay(f.latestQuarterEnd)}`,
    slot: f.source ? sourceLink(f.source, "SEC company facts") : "",
    body: html`${facts([
      fact({ label: "Revenue, TTM", value: fmtCompact(val(t.revenue)), context: isNum(val(t.revenueGrowthPct)) ? html`<span class="${dirClass(val(t.revenueGrowthPct))}">${fmtSignedPct(val(t.revenueGrowthPct))}</span> year over year` : null, shape: miniBars(q.map((x) => val(x.revenue)), { labels: q.map((x) => x.end) }) }),
      fact({ label: "Gross margin", value: fmtPct(val(t.grossMarginPct), 1) }),
      fact({ label: "Operating margin", value: fmtPct(val(t.operatingMarginPct), 1) }),
      fact({ label: "Free cash flow, TTM", value: fmtCompact(val(t.freeCashFlow)), context: "operating cash flow − capex" }),
      fact({ label: "Net income, TTM (GAAP)", value: fmtCompact(val(t.netIncome)) }),
      fact({ label: "Share count, y/y", value: fmtSignedPct(val(t.shareCountChangePct)), context: t.shareCountChangePct?.basis ?? null }),
    ])}
    <div class="grid-2" style="margin-top:var(--gap-content)">
      ${sub({ title: "Valuation", hint: v.price ? `at ${fmtPrice(v.price.value)} ${v.price.currency ?? ""}, ${etTime(v.price.asOf)}` : null, body: table({
        caption: "Valuation multiples", cls: "no-pin",
        head: [["Measure"], ["Value", "r"]],
        rows: html`${[["Price / sales", ratioX(val(v.priceSales))], ["EV / sales", ratioX(val(v.evSales))], ["Price / free cash flow", ratioX(val(v.priceFreeCashFlow))], ["Price / earnings (GAAP)", ratioX(val(v.priceEarningsGaap))],
          ["Equity value", fmtCompact(val(v.equityValue))], ["Enterprise value", fmtCompact(val(v.enterpriseValue))], ["Cash", fmtCompact(val(v.cash))], ["Debt", fmtCompact(val(v.debt))]]
          .map(([k, x]) => html`<tr>${td(k, "ink")}${tdNum(x)}</tr>`)}`,
      }) })}
      ${sub({ title: "Quarters", hint: f.reportingCurrency, body: table({
        caption: "Quarterly results",
        head: [["Quarter end"], ["Revenue", "r"], ["Growth", "r"], ["Gross m.", "r"], ["Op. m.", "r"], ["FCF", "r"], ["Net inc.", "r"]],
        rows: [...q].reverse().map((x) => html`<tr>${td(shortDay(x.end) + " " + x.end.slice(2, 4), "num-md ink nowrap")}${tdNum(fmtCompact(val(x.revenue)))}${tdNum(isNum(val(x.revenueGrowthPct)) ? delta(val(x.revenueGrowthPct), { cls: "" }) : html`<span class="ink-dim" title="${x.revenueGrowthPct?.reason ?? ""}">—</span>`)}${tdNum(fmtPct(val(x.grossMarginPct), 1))}${tdNum(fmtPct(val(x.operatingMarginPct), 1))}${tdNum(fmtCompact(val(x.freeCashFlow)))}${tdNum(fmtCompact(val(x.netIncome)))}</tr>`),
      }) })}
    </div>
    ${v.basis ? html`<p class="text-meta pretty" style="margin-top:8px;max-width:110ch">${v.basis}</p>` : ""}`,
  });
}

function earningsBlock(e, fallback) {
  const blocked = gate(e, "earnings unavailable");
  const next = e?.upcoming?.[0] ?? fallback?.next;
  const recent = arr(e?.recent ?? fallback?.recent);
  if (blocked && !next && !recent.length) return sub({ title: "Earnings", body: blocked });
  return sub({ title: "Earnings", hint: "provider dates can be estimates until the company confirms", body: html`
    ${next ? facts([
      fact({ label: "Next report", value: dayWord(next.reportDate, { year: true }), valueCls: "num-md ink", context: `${next.reportTime ?? "time not given"} · fiscal Q${next.fiscalQuarter} ${next.fiscalYear}` }),
      fact({ label: "EPS estimate", value: fmtNum(next.estimatedEPS), context: next.currency }),
    ]) : empty("No upcoming report date cached.")}
    ${recent.length ? html`<div style="margin-top:12px">${table({
      caption: "Recent earnings with surprise and price reaction", cls: "no-pin",
      head: [["Reported"], ["Estimate", "r"], ["Actual", "r"], ["Surprise", "r"], ["Reaction", "r"]],
      rows: recent.map((r) => {
        const surprise = isNum(r.surprisePct) ? r.surprisePct : isNum(r.reportedEPS) && isNum(r.estimatedEPS) && r.estimatedEPS !== 0 ? ((r.reportedEPS - r.estimatedEPS) / Math.abs(r.estimatedEPS)) * 100 : null;
        return html`<tr>${td(shortDay(r.reportDate) + " " + r.reportDate.slice(2, 4), "num-md ink nowrap")}${tdNum(fmtNum(r.estimatedEPS))}${tdNum(fmtNum(r.reportedEPS))}${tdNum(delta(surprise, { cls: "" }))}${tdNum(r.priceReaction ? delta(r.priceReaction.changePct, { cls: "" }) : "—", "", r.priceReaction?.method)}</tr>`;
      }),
    })}</div>` : ""}
    <p class="text-meta pretty" style="margin-top:6px">Provider EPS is usually adjusted, not GAAP; check the release. Reactions are close to close, so other news can contribute.</p>` });
}

function optionsBlock(o) {
  const blocked = gate(o, "options unavailable");
  const row = o?.rows?.[0];
  if (blocked || !row) return sub({ title: "Options relative value", body: blocked ?? empty("No stored option chains.") });
  const iv = row.referenceIV ?? {}, rv = row.realizedVolatility ?? {};
  const terms = arr(row.termStructure);
  if (!isNum(iv.ivPct) && !terms.length) return sub({ title: "Options relative value", body: unavailable(iv.unavailable ?? "No stored option chains for this symbol.") });
  return sub({ title: "Options relative value", hint: row.asOf ? `stored chain ${etTime(row.asOf)}` : null, body: html`
    ${facts([
      fact({ label: `${iv.tenorDays ?? 30}-day implied vol`, value: fmtPct(iv.ivPct, 1), context: isNum(iv.percentilePct) ? `${fmtPct(iv.percentilePct)} percentile of ${plural(iv.priorObservations, "prior day")}` : iv.unavailable ?? null, shape: isNum(iv.percentilePct) ? bullet({ value: iv.percentilePct, width: 96, ticks: [50], label: `IV percentile ${iv.percentilePct}` }) : null }),
      fact({ label: "Realized vol 20 / 60", value: `${fmtPct(rv.rv20?.pct, 1)} / ${fmtPct(rv.rv60?.pct, 1)}`, valueCls: "num-md ink" }),
      fact({ label: "IV − RV20", value: html`<span>${fmtPp(iv.minusRV20Pp)}</span>`, context: "implied minus realized" }),
      fact({ label: "Put − call skew", value: fmtPp(terms[0]?.putMinusCall25DeltaPp), context: terms[0] ? `25-delta, ${terms[0].dte}d expiry` : null }),
    ])}
    ${terms.length ? html`<div class="chart" id="term-chart" style="margin-top:14px"></div>${table({
      caption: "Implied volatility term structure", cls: "no-pin",
      head: [["Expiry"], ["DTE", "r"], ["ATM IV", "r"], ["Skew", "r"], ["IV − RV20", "r"]],
      rows: terms.map((t) => html`<tr>${td(dayWord(t.expiration), "num-md ink nowrap")}${tdNum(String(t.dte))}${tdNum(fmtPct(t.atmIVPct, 1))}${tdNum(fmtPp(t.putMinusCall25DeltaPp))}${tdNum(fmtPp(t.atmIVMinusRV20Pp))}</tr>`),
    })}` : ""}
    <p class="text-meta pretty" style="margin-top:6px">Implied volatility is market-implied, not a forecast; realized volatility looks backward.</p>` });
}

function drawTerm(el, row) {
  const terms = arr(row?.termStructure);
  if (!terms.length) return;
  const rv = row.realizedVolatility ?? {};
  lineChart(el, {
    labels: terms.map((t) => `${t.dte}d`), height: 150,
    format: (v) => fmtPct(v, 1), railFormat: (v) => fmtPct(v, 0),
    ariaLabel: "At-the-money implied volatility by days to expiry.",
    series: [{ label: "ATM IV", color: "var(--color-series-1)", values: terms.map((t) => t.atmIVPct), width: 2, dots: true }],
    refLines: [isNum(rv.rv20?.pct) ? { y: rv.rv20.pct, label: "RV20", color: "var(--color-series-2)" } : null, isNum(rv.rv60?.pct) ? { y: rv.rv60.pct, label: "RV60", color: "var(--color-series-3)" } : null].filter(Boolean),
  });
}

function notesBlock(ticker, notes) {
  const list = Array.isArray(notes?.notes) ? sortNotes(notes.notes.filter((n) => (arr(n.symbols)).includes(ticker))) : [];
  return section({ id: "notes", title: `Agent notes on ${ticker}`, body: list.length ? html`<div class="rows">${list.slice(0, 8).map((n) => html`<details class="disclose">
    <summary class="row">${dot(isAlert(n) ? "bad" : "neutral")}<div class="row-main"><div class="row-title">${n.title}</div><div class="row-desc">${excerpt(n.body)}</div></div>
      <div class="row-right">${chip(null, noteJob(n))}<span class="text-meta">${noteModel(n) ?? "model not recorded"}</span><span class="num-sm ink-dim" title="${localTime(n.createdAt)}">${ageWord(n.createdAt)}</span><span class="chev" aria-hidden="true">›</span></div></summary>
    <div class="disclose-body"><div class="md measure">${raw(renderMarkdown(n.body, { symbols: arr(n.symbols) }))}</div></div></details>`)}</div>` : empty(reasonOf(notes) ?? `No agent notes tagged ${ticker}.`) });
}

function refreshSection(ticker) {
  return section({ id: "refresh", title: "Refresh from the provider", hint: "one symbol, one source, cost shown first",
    body: html`<div class="refresh">${KINDS.map(([k, label]) => html`<button type="button" class="btn" data-refresh="${k}">${label}</button>`)}</div><div class="refresh-preview" id="refresh-preview" aria-live="polite"></div>` });
}

function wireRefresh(root, ticker) {
  const box = root.querySelector("#refresh-preview");
  if (!box) return;
  root.querySelectorAll("[data-refresh]").forEach((btn) => btn.addEventListener("click", async () => {
    const kind = btn.dataset.refresh;
    const label = KINDS.find(([k]) => k === kind)?.[1] ?? kind;
    box.innerHTML = String(html`<p class="text-meta">Checking the cost…</p>`);
    let p;
    try { p = (await refreshPreview(ticker, kind)).data; } catch { p = null; }
    if (!p || reasonOf(p)) { box.innerHTML = String(unavailable(reasonOf(p) ?? "Cost preview unavailable.")); return; }
    const b = p.budget ?? {};
    box.innerHTML = String(html`<div class="banner info"><div class="banner-title">${label} for ${ticker}: up to ${plural(p.maxNewCredits ?? 0, "credit")}</div>
      <div class="text-body pretty">Up to ${plural(p.maxNewRequests ?? 0, "provider request")}. Desk budget used ${b.usedLast24h ?? "—"} of ${b.budget ?? "—"} in 24h${isNum(b.providerRemaining) ? `; provider has ${b.providerRemaining} left` : ""}. ${p.note ?? ""}</div>
      <div class="refresh" style="margin-top:10px"><button type="button" class="btn primary" data-confirm>Spend up to ${plural(p.maxNewCredits ?? 0, "credit")}</button><button type="button" class="btn" data-cancel>Cancel</button></div></div>`);
    box.querySelector("[data-cancel]").addEventListener("click", () => { box.innerHTML = ""; });
    box.querySelector("[data-confirm]").addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = true;
      const res = await refreshRun(ticker, kind).catch(() => null);
      const problem = refreshProblem(res?.body?.data?.result);
      const ok = res && res.status === 200 && !problem && !res.body?.data?.unavailable;
      box.innerHTML = String(ok ? banner("ok", `${label} refreshed`, `Read at ${localTime(res.body?.meta?.generatedAt)}${res.body?.meta?.demo ? " from synthetic demo data; no provider was contacted" : ""}. Reloading this page's cached view.`)
        : unavailable(problem ?? res?.body?.data?.reason ?? res?.body?.data?.error ?? "The refresh did not complete.", "refresh unavailable"));
      if (ok) {
        forget(`/api/symbol/${encodeURIComponent(ticker)}`);
        setTimeout(() => window.dispatchEvent(new HashChangeEvent("hashchange")), 900);
      }
    });
  }));
}
function banner(tone, title, text) {
  return html`<div class="banner ${tone === "ok" ? "info" : tone}"><div class="banner-title">${title}</div><div class="text-body pretty">${text}</div></div>`;
}

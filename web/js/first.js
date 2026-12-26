// The first page. The composer (composeFirstPage in src/web/first-page.ts) supplies facts,
// statuses, ages and their words; this view only lays them out. renderFirstPage is pure and
// server-safe for the first HTML paint; mountFirstPage adds measured folding, live prices and the
// charts, whose module needs a browser and is imported only on mount.
import { html, arr, isNum, cardOdds, fmtPct, fmtSignedPct, fmtPrice, fmtNum, shortDay, dayWord } from './util.js';
import { applyPrices } from './site-prices.js';
import { formatLevel, TAPE_ROWS, tapeSession, quoteAge } from './market-tape.js';

const pct = v => fmtPct(v, 1);
const sign = v => fmtSignedPct(v, 1);
const points = (v, digits = 1) => isNum(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)} pt` : '—';
const dir = v => isNum(v) ? v > 0 ? 'up' : v < 0 ? 'down' : '' : 'first-dim';
const companyHref = symbol => symbol ? `/co/${encodeURIComponent(symbol)}` : '';
// The render's view of time (see firstReadAge): how far the page's own reading has aged, the
// local day and the instant it is shown at. Set only for one synchronous renderFirstPage call.
let view = { level: 0, since: '', day: null };
// A deadline the composer gave (freshUntil, stateUntil, an event's time) has passed when the page is
// shown. An unreadable deadline counts as passed.
const passed = at => !Number.isFinite(Date.parse(at)) || view.now >= Date.parse(at);
// Evidence the composer called fresh stays fresh only until its own freshUntil, the instant its rule
// would first call it old, so an open page whose reads fail never shows it fresher than a successful
// read would. null: its rule never expires. Absent: it lasts while the page's own reading is checked.
const lapsed = f => f?.state === 'fresh' && f.freshUntil !== null && (f.freshUntil === undefined ? view.level > 0 : passed(f.freshUntil));
const old = f => !f || f.state !== 'fresh' || lapsed(f);
// An age written on the day it was read ("as of 16:02") gets its date once the page is shown on a
// later day.
const dated = (text, at) => view.day && at && Number.isFinite(Date.parse(at)) && localDay(at) !== view.day
  && /\b\d{2}:\d{2}\b/.test(text) && !/\b\d{1,2} [A-Z][a-z]{2}\b/.test(text) ? text.replace(/\b(\d{2}:\d{2})\b/, `${shortDay(localDay(at))} $1`) : text;
// Lapsed evidence reads like the composer's old words: "from 16:02", not "as of 16:02".
const aged = (text, f) => lapsed(f) ? text.replace(/\bas of\b/, 'from') : text;
const age = f => f?.text ? dated(aged(f.text, f), f.asOf) : 'Not read yet';
// The same words inside a sentence: "account as of 16:02", "prices not read yet".
const ageIn = f => age(f).replace(/^[A-Z](?=[a-z ])/, c => c.toLowerCase());
const symbolOf = currency => currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency ? `${currency} ` : '';
const money = (currency, value) => isNum(value) ? `${symbolOf(currency)}${fmtPrice(value)}` : '—';
// Odds targets read like the spec's "$340": whole prices drop their cents.
const price = (currency, value) => isNum(value) ? `${symbolOf(currency)}${Number.isInteger(value) ? fmtNum(value, 0) : fmtPrice(value)}` : '—';
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const localDay = (at, timeZone = view.timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone }).format(new Date(at));
const nyDayOf = at => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(new Date(at));
const clock = (at, timeZone = view.timeZone) => at && Number.isFinite(Date.parse(at)) ? new Intl.DateTimeFormat('en-GB', {
  timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(at)) : '';
const empty = text => html`<p class="first-empty">${text}</p>`;
// "16:02" on the day the page is shown, "21 Oct" for an earlier day or a date without a time.
// "21 Oct" for a date, or for an instant its local date (an ISO instant's own date is UTC).
const dayOf = at => String(at ?? '').length > 10 && Number.isFinite(Date.parse(at)) ? shortDay(localDay(at)) : shortDay(at);
const moment = at => !at || !Number.isFinite(Date.parse(at)) ? '' : String(at).length > 10 && (!view.day || localDay(at) === view.day) ? clock(at) : shortDay(String(at).length > 10 ? localDay(at) : at);

// Composer errors arrive as plain strings (or {block, text}). Each one shows as a single dim line
// inside the block it affects, in warn only when the block's numbers are missing because of it.
const ERROR_PLACES = [
  [/^Standing plans/, ['bitcoin'], 'the bitcoin plan'],
  [/^plan: |\bplan (block|entry)/, ['orders', 'cash'], "the Book's plan"],
  [/^open: |\bopen (block|entry)/, ['waiting'], "the Book's open questions"],
  [/^labels: |\blabels (block|entry)/, ['holdings'], "the Book's labels"],
  [/^switch: |\bswitch (block|entry)/, ['breadth'], "the Book's switches"],
  [/levels (block|entry)|^(Missing YAML front matter|Invalid chapter metadata)/, ['lines'], "the Book's sell lines"],
  [/^Book unavailable/, ['changes'], 'the Book'],
  [/^Account unavailable/, ['cash', 'holdings'], 'the account'],
  [/^Market unavailable/, ['tape', 'breadth'], 'market data'],
  [/^Results calendar unavailable/, ['calendar'], 'the results calendar'],
  [/^Returns unavailable/, ['returns'], 'your returns'],
  [/^Company name unavailable/, ['holdings'], 'some company names'],
];
const ERROR_REASONS = [
  [/Missing YAML front matter|Invalid chapter metadata/, 'its chapter header is missing or incomplete'],
  [/Unclosed .* block/, 'a block in it is not closed, so none of its entries were read'],
  [/Invalid .* block/, 'a block in it is malformed, so none of its entries were read'],
  [/Conflicting .* entry/, 'two entries share a key, so neither was read'],
  [/could not be read or is malformed/, 'its setup file could not be read'],
  [/could not be evaluated/, 'its saved prices, trades or account readings could not be evaluated'],
  [/unavailable\.?$/, ''],
];
function placedErrors(data) {
  const places = new Map();
  for (const e of arr(data.errors)) {
    const raw = typeof e === 'string' ? e : e?.text ?? e?.message ?? '';
    const [, blocks, subject] = typeof e === 'object' && e?.block ? [, [e.block], null] : ERROR_PLACES.find(([re]) => re.test(raw)) ?? [, ['changes'], null];
    const reason = subject ? ERROR_REASONS.find(([re]) => re.test(raw))?.[1] ?? raw.replace(/^\w+: /, '').replace(/\.$/, '') : null;
    const text = subject ? `Couldn't read ${subject}${reason ? `: ${reason}` : ''}.` : raw;
    for (const block of blocks) { if (!places.has(block)) places.set(block, new Set()); places.get(block).add(text); }
  }
  return places;
}
function problems(data, block, hidden = false) {
  const lines = [...(data.placedErrors?.get(block) ?? [])];
  return lines.length ? html`${lines.map(text => html`<p class="first-problem ${hidden ? 'first-warn' : ''}" title="${text}">${text}</p>`)}` : '';
}

/** The fixed one-screen layout and its four-column variant; first.css uses the same queries. */
export const FIRST_FIXED = '(min-width: 1280px) and (min-height: 760px)';
export const FIRST_WIDE = '(min-width: 1680px) and (min-height: 760px)';

// A disagreement from the agreement check marks only its row, with the words in the title. A row
// whose own data is past its maximum age (passed as `stale`) is marked the same way.
function issue(row, data, stale = null) {
  // The check names a row by its composed rowId or by the record's own id; either attaches here.
  const messages = arr(data?.agreement?.disagreements).filter(d => d.rowId && (d.rowId === row?.rowId || d.rowId === row?.id)).map(d => d.message);
  if ((stale?.state === 'old' || lapsed(stale)) && stale.text) messages.push(age(stale));
  return messages.length ? html`<span class="first-issue" role="img" aria-label="${messages.join('; ')}" title="${messages.join('; ')}">•</span>` : '';
}
function head(title, right = '', warn = false, block = null, data = null) {
  return html`<header class="first-head"><h3>${block ? issue({ rowId: block }, data) : ''}${title}</h3>${right ? html`<span class="first-age ${warn ? 'first-warn' : ''}" title="${right}">${right}</span>` : ''}</header>`;
}
// Every list renders all its rows; mount hides those that do not fit and fills the fold row.
// foldInCap: the cap counts the fold row too, so the list never grows past cap rows.
// fill: on the fixed desktop screen the cap is lifted and the list shows rows down to its column's foot.
// foldOptional: the heading already links to the list's page, so one row is shown rather than a bare fold.
function foldList(rows, { key, cap, href = '', emptyText = '', foldInCap = false, fill = false, foldOptional = false }) {
  return html`<div class="first-fit" data-first-fit="${key}" data-fit-cap="${cap}" ${foldInCap ? html`data-fold-in-cap` : ''} ${fill ? html`data-fit-fill` : ''} ${foldOptional ? html`data-fold-optional` : ''}>
    ${rows.length ? rows : emptyText ? empty(emptyText) : ''}${href ? html`<a class="first-fold" href="${href}" hidden></a>` : html`<span class="first-fold" hidden></span>`}
  </div>`;
}

// Open questions live in Coplora under Needs you, so Today opens with Orders to click.
const LEAN = { buy: 'buy', 'dont-buy': "don't buy", 'buy-when': 'buy when' };
function oddsLine(o, unchecked = false) {
  const c = o.currency;
  // Odds past their own age (freshUntil) are hidden like odds the composer already called old (spec
  // 4.3, 4.4): its words, no probabilities and no bar.
  const odds = o.odds?.available && o.odds.freshness && lapsed(o.odds.freshness)
    ? { ...o.odds, available: false, text: `Odds from ${dayOf(o.odds.freshness.asOf)} are out of date; ask for fresh odds`, freshness: { ...o.odds.freshness, state: 'old' } }
    : o.odds;
  // A waiting order says what it waits for before its odds, while that status is still checked.
  const waits = o.status?.state === 'waiting' && o.statusText && !unchecked ? html`<span class="first-waits">${o.statusText} · </span>` : '';
  // No odds card yet is an absence, not news: the row then shows only what it waits for.
  if (!odds?.available && (!odds?.freshness || odds.freshness.state === 'missing'))
    return waits ? html`<div class="first-odds" title="${o.statusText}"><span class="first-waits">${o.statusText}</span></div>` : '';
  if (!odds?.available) {
    const text = odds?.text ?? 'Fresh odds not available; ask for odds';
    // Old odds are a correctness problem (warn); no card yet is only absent (dim).
    return html`<div class="first-odds" title="${waits ? `${o.statusText} · ` : ''}${text}"><span>${waits}<span class="${odds?.freshness && old(odds.freshness) && odds.freshness.state !== 'missing' ? 'first-warn' : 'first-dim'}">${text}</span></span></div>`;
  }
  // The bar runs from low prices to high: an up card's exit is its low end, a down card's target.
  const pair = cardOdds(odds.direction, odds), lowPct = pair.down ? pair.target : pair.exit, highPct = pair.down ? pair.exit : pair.target;
  const low = Math.max(0, Math.min(100, lowPct ?? 0)), high = Math.max(0, Math.min(100 - low, highPct ?? 0));
  const withHolding = isNum(odds.combinedTargetPct) && isNum(odds.combinedExitPct);
  const words = `Market's odds: ${fmtPct(pair.target, 0)} to ${pair.down ? 'fall to' : 'reach'} ${price(c, odds.target)} (${sign(odds.targetPnlPct)} of portfolio) · ${fmtPct(pair.exit, 0)} to ${pair.down ? 'rise to' : 'hit'} the sell line ${price(c, odds.exit)} (${sign(odds.exitPnlPct)})${withHolding ? ` · with your holding ${sign(odds.combinedTargetPct)} / ${sign(odds.combinedExitPct)}` : ''}`;
  return html`<div class="first-odds" title="${words} · odds ${ageIn(odds.freshness ?? { text: odds.text })}">
    <span class="first-odds-bar" role="img" aria-label="${words}"><i style="width:${low}%"></i><i style="width:${100 - low - high}%"></i><i style="width:${high}%"></i></span>
    <span>${waits}${words}</span>
  </div>`;
}
// The statuses that never change on their own; every other one needs a checked account behind it.
const SETTLED_ORDER = new Set(['expired', 'skipped', 'withdrawn']);
// An order's shown status holds until its own deadline (stateUntil) and while the account evidence
// behind it is fresh. The page-level check after 10 minutes covers every order.
const orderUnchecked = (o, f) => view.level > 0 || !SETTLED_ORDER.has(o.status?.state) && (lapsed(f) || o.stateUntil != null && passed(o.stateUntil));
// "Buy 10 Example Corp" or "Sell 1 Example Corp put · strike $50 · ends Fri 20 Nov", then the limit, time and validity.
function orderTerms(o) {
  const side = o.side === 'sell' ? 'Sell' : 'Buy', leg = arr(o.legs).length === 1 ? o.legs[0] : null;
  const right = leg ? /^p/i.test(leg.right ?? '') ? ' put' : ' call' : '';
  // The recording view names the weight, never the count: a count times the limit shows the money.
  const amount = view.recording ? isNum(o.sizePct) ? `${pct(o.sizePct)} of your portfolio in` : ''
    : isNum(o.quantity) ? fmtNum(o.quantity, 0) : `${pct(o.sizePct)} of your portfolio, quantity not set,`;
  const option = leg ? ` · strike ${price(o.currency, leg.strike)}${o.expiry ? ` · ends ${dayWord(o.expiry)}` : ''}` : o.option && o.structure ? ` · ${o.structure}` : '';
  const time = o.placeAfterText ? html` · <span title="${o.placeAfterTitle ?? ''}">${o.placeAfterText}</span>` : '';
  return html`${side} ${amount} ${o.name}${right}${option} · limit ${money(o.currency, o.limit)}${time}${o.validText ? ` · ${o.validText}` : ''}`;
}
// The chip is short ("To do", "Bought 10:41", "Not checked · 10:27"); its title keeps the full words.
// An order filled before the last account reading keeps its state, but on an out-of-date account
// it reads "Not checked": only a fresh reading earns the Bought or Sold chip.
function orderChip(o, data) {
  if (view.level) return html`<span class="first-status" title="Not checked since ${view.since}: this page has not read the desk since then. It tries every minute.">Not checked · ${view.since}</span>`;
  const s = o.status ?? {}, state = s.state, f = o.freshness ?? data.ordersFreshness;
  const when = at => at && Number.isFinite(Date.parse(at)) ? localDay(at) === data.date ? clock(at) : dayOf(at) : '';
  // Its status or the account behind it ran past its deadline while this page's reads failed.
  if (orderUnchecked(o, f)) return html`<span class="first-status" title="Not checked since ${when(f?.asOf) || view.since}: the account reading behind this order is past its age limit and this page has not read a newer one.">Not checked${when(f?.asOf) ? ` · ${when(f.asOf)}` : ''}</span>`;
  const filled = state === 'bought' || state === 'sold';
  const [text, kind] = state === 'not-checked' || filled && old(f) ? [`Not checked${when(f?.asOf) ? ` · ${when(f.asOf)}` : ''}`, '']
    : filled ? [`${state === 'bought' ? 'Bought' : 'Sold'}${when(s.at) ? ` ${when(s.at)}` : ''}`, state]
    : state === 'to-do' ? ['To do', 'to-do'] : state === 'waiting' ? ['Waits', ''] : [o.statusText ?? '', ''];
  return html`<span class="first-status ${kind} ${state === 'expired' || state === 'skipped' || state === 'withdrawn' ? 'first-dim' : ''}" title="${s.words ? `${o.statusText} · your words: “${s.words}”` : o.statusText}">${text}</span>`;
}
function orders(data) {
  // A settled order (expired, skipped, withdrawn) stays until its stateUntil, the composer's removal time.
  const rows = arr(data.orders).filter(o => !(SETTLED_ORDER.has(o.status?.state) && o.stateUntil != null && passed(o.stateUntil))), f = data.ordersFreshness ?? data.ages?.orders;
  return html`<section class="first-block first-orders" data-first-block="orders">
    ${head('Orders to click', rows.length ? `account ${ageIn(f)}${f?.state !== 'fresh' && !/broker not connected/.test(age(f)) ? ' · broker not connected' : ''}` : '', rows.length > 0 && old(f))}${problems(data, 'orders', !rows.length)}
    ${foldList(rows.map(o => {
      const state = o.status?.state;
      const title = [o.plan ? `Plan step ${dayWord(o.plan.date)}: ${o.plan.title}${o.plan.condition ? ` · ${o.plan.condition}` : ''}` : ''].filter(Boolean).join(' · ');
      return html`<article class="first-order ${state === 'expired' || state === 'skipped' ? 'first-dim' : ''}" data-fit-row data-row-id="${o.rowId}">
        <a class="first-order-terms" href="${companyHref(o.symbol)}" title="${title}">${issue(o, data)}${orderTerms(o)}</a>
        ${orderChip(o, data)}
        ${LEAN[o.lean?.action] ? html`<span class="first-lean" title="${o.lean.reason ?? ''}">Desk's lean: ${LEAN[o.lean.action]}</span>` : ''}
        ${oddsLine(o, orderUnchecked(o, o.freshness ?? data.ordersFreshness))}
      </article>`;
    }), { key: 'orders', cap: 4, href: '/#plan', emptyText: 'No orders today.' })}
    ${!rows.length && data.ordersNext ? html`<p class="first-note">Next: ${data.ordersNext}</p>` : ''}
  </section>`;
}

const VERDICTS = { 'needs-you': 'Needs you', 'plan-changed': 'Plan changed', 'you-did': 'You did', 'changes-nothing': 'Changes nothing' };
// A row without a verdict says only what it is; "Plan changed" comes from the Book's plan or levels fence alone.
const KINDS = { note: 'Note', book: 'Weekly page', alarm: 'Alarm', close: 'Close', fill: 'You did' };
const changeHref = r => r.kind === 'note' && r.reference ? `/desk?note=${encodeURIComponent(r.reference)}` : r.kind === 'book' || r.kind === 'plan' ? '/book' : companyHref(r.symbol);
function changes(data) {
  const c = data.changes ?? {}, stale = !!c.view && old(c.freshness);
  const days = c.viewDate && data.date ? Math.round((Date.parse(data.date) - Date.parse(c.viewDate.slice(0, 10))) / 864e5) : null;
  // The Book's standing view is the block's first line; it sits on the heading line to save a row.
  const view = !c.view ? 'The desk has no market view yet' : stale ? `Desk view from ${shortDay(c.viewDate)}, not updated in ${days} days: ${c.view}` : `Desk view (${shortDay(c.viewDate)}): ${c.view}`;
  return html`<section class="first-block first-changes" data-first-block="changes">
    ${head('What changed since yesterday', view, stale || !c.view, 'changes', data)}${problems(data, 'changes', !c.view && !arr(c.rows).length)}
    ${foldList(arr(c.rows).map(r => {
      const link = changeHref(r);
      const body = html`<span class="first-date">${/^\d{4}-\d{2}-\d{2}$/.test(r.at ?? '') ? shortDay(r.at) : clock(r.at)}</span><span class="first-change-text" title="${r.headline}">${issue(r, data)}${r.headline}</span>${VERDICTS[r.verdict] ? html`<span class="first-verdict ${r.verdict}">${VERDICTS[r.verdict]}</span>` : KINDS[r.kind] ? html`<span class="first-verdict kind">${KINDS[r.kind]}</span>` : html`<span></span>`}<span class="first-arrow" aria-hidden="true">${link ? '→' : ''}</span>`;
      return link ? html`<a class="first-row first-change" href="${link}" data-fit-row data-row-id="${r.id}">${body}</a>` : html`<div class="first-row first-change" data-fit-row data-row-id="${r.id}">${body}</div>`;
    }), { key: 'changes', cap: 4, fill: true, href: '/desk', emptyText: "Nothing since yesterday's close changes the desk's view." })}
  </section>`;
}

function bitcoin(data, showAmounts) {
  const b = data.bitcoin;
  if (!b) return html`<section class="first-block first-bitcoin" data-first-block="bitcoin">${head('Bitcoin plan')}${problems(data, 'bitcoin', true) || empty('No standing bitcoin plan')}</section>`;
  const scoreOld = old(b.freshness), purchaseOld = old(b.purchaseFreshness);
  // The green Bought chip needs purchase evidence within its age; "not confirmed" words or an old
  // statement show the status as plain words instead, in warn.
  const bought = b.status === 'bought' && !purchaseOld && !/not confirmed/i.test(b.statusText ?? '');
  return html`<section class="first-block first-bitcoin" data-first-block="bitcoin">
    ${head('Bitcoin plan', [b.weekEnd || b.week ? `week to ${shortDay(b.weekEnd ?? addDays(b.week, 6))}` : '', `purchases ${ageIn(b.purchaseFreshness)}`].filter(Boolean).join(' · '), purchaseOld, 'bitcoin', data)}${problems(data, 'bitcoin')}
    <div class="first-plan-row"><span>${isNum(b.scheduledPct) ? html`This week <strong class="num">${pct(b.scheduledPct)}</strong> of your portfolio` : "This week's amount not known yet"}</span>${bought ? html`<span class="first-status bought">${b.statusText}</span>` : ''}</div>
    ${bought ? '' : html`<div class="first-plan-row"><span class="first-state ${/not confirmed/i.test(b.statusText ?? '') || b.status === 'bought' ? 'first-warn' : ''}" title="${b.statusText}${b.status === 'bought' ? ` · purchases ${ageIn(b.purchaseFreshness)}` : ''}">${b.statusText}</span></div>`}
    <div class="first-plan-row ${scoreOld ? 'first-dim' : ''}"><span>${isNum(b.score) ? html`Bitcoin score <strong class="num">${fmtNum(b.score, 0)}</strong> of 100${isNum(b.multiplier) ? html` → <strong class="num">${fmtNum(b.multiplier, b.multiplier % 1 ? 1 : 0)}×</strong> the weekly base` : ''}` : 'Bitcoin score not read yet'}</span></div>
    <div class="first-plan-row"><span class="first-note ${b.freshness && b.freshness.state !== 'missing' && old(b.freshness) ? 'first-warn' : ''}">${!scoreOld ? `0 cheapest, 100 dearest · ${ageIn(b.freshness)}` : b.freshness?.state === 'missing' ? '0 cheapest, 100 dearest' : `score ${ageIn(b.freshness)}`}</span><span class="first-inline first-score-chart" data-first-chart="bitcoin"></span></div>
    ${bandRuleReading(b.bandRule, data.at)}
    ${moreFold('first-bitcoin-more', 'band lines and temperature', html`${bandLines(b.bandRule)}${reading(b.reading)}
      <div class="first-plan-row"><span class="first-note">The score sets weekly buying; the band rule sets sales and buybacks.</span></div>`)}
    ${isNum(b.progressPct) ? html`<div class="first-plan-row"><span>Goal <strong class="num">${fmtPct(b.progressPct, 0)}</strong> of the way${showAmounts && isNum(b.goalAmount) ? ` to ${money(b.goalCurrency, b.goalAmount)}` : ''}</span><span class="first-goal-track" role="img" aria-label="${fmtPct(b.progressPct, 0)} of the way to the goal"><i style="width:${Math.max(0, Math.min(100, b.progressPct))}%"></i></span></div>` : ''}
  </section>`;
}
// Secondary lines behind a More on the phone; wider screens always show them and hide the toggle.
// A checkbox keeps it working without script; mountFirstPage keeps it open across re-renders.
function moreFold(id, what, body) {
  return html`<input type="checkbox" class="first-more-check" id="${id}" hidden>
    <div class="first-more-body">${body}</div>
    <label class="first-more" for="${id}"><span class="first-more-closed">More: ${what}</span><span class="first-more-open">Less</span></label>`;
}
function bandRuleReading(r, at) {
  if (!r) return html`<div class="first-plan-row"><span class="first-note">Band sales and buybacks: fitted lines not read yet.</span></div>`;
  const stale = old(r.freshness), spot = r.spot;
  return html`<div class="first-plan-row ${stale ? 'first-dim' : ''}"><span><strong>Band rule</strong> · refitted ${r.fitDateText}</span></div>
    ${spotRow(spot, at)}
    <div class="first-plan-row"><span>Sale cash ${isNum(r.saleCashPctPortfolio) ? `${pct(r.saleCashPctPortfolio)} of your portfolio` : 'not available'}${r.portfolioAsOf ? ` · portfolio ${dayOf(r.portfolioAsOf)}` : ''}</span></div>
    ${r.latestAction ? html`<div class="first-plan-row ${stale ? 'first-dim' : ''}"><span class="first-note">${r.latestAction.dateText}: ${r.latestAction.text}</span></div>` : ''}`;
}
const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
function bandLines(r) {
  const levels = arr(r?.lines).map(l => `${ordinal(l.percentile)} $${fmtNum(l.displayUSD, 0)}`).join(' · ');
  return levels ? html`<div class="first-plan-row ${old(r.freshness) ? 'first-dim' : ''}"><span class="first-note">Band lines ${levels}</span></div>` : '';
}
// A missing or implausible price is never rounded into a dollar figure: it says so with the time it was looked for.
function spotRow(spot, at) {
  const shown = spot && isNum(spot.priceUSD) ? Math.round(spot.priceUSD / 500) * 500 : 0;
  if (shown > 0) return html`<div class="first-plan-row ${old(spot.freshness) ? 'first-dim' : ''}"><span>Bitcoin $${fmtNum(shown, 0)} · ${spot.againstText} · ${ageIn(spot.freshness)}</span></div>`;
  return html`<div class="first-plan-row"><span class="first-note first-warn">Bitcoin price unavailable${at ? ` at ${clock(at)}` : ''}.</span></div>`;
}
// The optional private reading adds two lines; a missing reading shows neither, and one older
// than its maximum age is dimmed with its date.
function reading(r) {
  if (!r) return '';
  const stale = old(r.freshness), when = stale ? html` <span class="first-date">from ${shortDay(r.asOf)}</span>` : '';
  const t = r.temperature, b = r.bands, band = arr(b?.rows).find(x => x.name === b?.current);
  const range = band ? ` ${money('USD', band.lowUsd)}–${money('USD', band.highUsd)}` : '';
  const bandText = b ? `Posted outside bands (${shortDay(b.postedAt)}): ${b.current}${range}${b.floor ? ` · floor ${money('USD', b.floor.usd)}` : ''}` : '';
  return html`${t ? html`<div class="first-plan-row ${stale ? 'first-dim' : ''}" title="${t.note}${t.trainedThrough ? ` · trained through ${dayWord(t.trainedThrough)}` : ''}"><span>Bitcoin temperature <strong class="num">${fmtNum(t.value, Math.abs(t.value) < 10 && t.value % 1 ? 2 : 0)}</strong> · ${t.zone}${when}</span></div>` : ''}
    ${b ? html`<div class="first-plan-row ${stale ? 'first-dim' : ''}"><span class="first-band-text" title="${bandText}${b.source ? ` · ${b.source}` : ''}">${bandText}${when}</span></div>` : ''}`;
}
function cash(data) {
  const c = data.cash;
  if (!c || !isNum(c.cashPct)) return html`<section class="first-block first-cash" data-first-block="cash">${head('Cash')}${problems(data, 'cash', true) || empty(c?.note ?? 'Account not read yet')}</section>`;
  const stale = old(c.freshness), clamp = v => Math.max(0, Math.min(100, v ?? 0)), target = isNum(c.targetPct);
  const by = c.targetDate ? ` by ${dayWord(c.targetDate)}` : '';
  const call = c.text ?? (!target ? 'No cash target in your plan'
    : isNum(c.freePct) && c.freePct <= c.targetPct ? `On target: free cash ${pct(c.freePct)}, at most ${fmtPct(c.targetPct, 0)}${by}.`
    : `Free cash ${pct(c.freePct)} → at most ${fmtPct(c.targetPct, 0)}${by}${isNum(c.tradingDays) ? ` (${c.tradingDays} trading days)` : ''}.${isNum(c.afterStepsPct) ? ` The plan's open steps bring it to ${pct(c.afterStepsPct)}.` : ''}`);
  return html`<section class="first-block first-cash" data-first-block="cash">
    ${head('Cash', `account ${ageIn(c.freshness)}`, stale, 'cash', data)}${problems(data, 'cash')}
    <div class="first-cash-bar ${stale ? 'first-muted' : ''}" role="img" aria-label="Invested ${pct(c.investedPct)}, behind puts ${pct(c.behindPutsPct)}, free cash ${pct(c.freePct)}${target ? `; target at most ${pct(c.targetPct)} free cash` : ''}">
      <i class="invested" style="width:${clamp(c.investedPct)}%"></i><i class="committed" style="width:${clamp(c.behindPutsPct)}%"></i><i class="free" style="width:${clamp(c.freePct)}%"></i>${target ? html`<span class="first-target" style="right:${clamp(c.targetPct)}%" title="Target: at most ${pct(c.targetPct)} free cash"></span>` : ''}
    </div>
    <p class="first-cash-key ${stale ? 'first-dim' : ''}">invested <span class="num">${pct(c.investedPct)}</span> · behind puts <span class="num">${pct(c.behindPutsPct)}</span> · free <span class="num">${pct(c.freePct)}</span></p>
    <p class="first-cash-call ${stale ? 'first-dim' : ''}" title="${call}">${call.charAt(0).toUpperCase()}${call.slice(1)}${stale && !c.text ? html` <span class="first-warn">${c.note}</span>` : ''}</p>
    ${c.afterText ? html`<p class="first-cash-call ${stale ? 'first-dim' : ''}" title="${c.afterText}">${c.afterText}</p>` : ''}
  </section>`;
}

// "watcher checked 16:25"; when the watcher is late, rests overnight or failed, its own words in warn.
function watcherHead(data, f) {
  const w = data.watcher;
  if (!w) return `prices ${ageIn(f)}`;
  return lapsed(f) ? `watcher last checked ${moment(f.asOf) || view.since}` : w.text.replace(/\.$/, '').replace(/^The w/, 'w');
}
function lines(data) {
  // A line whose own last day has passed is gone from the Book's watch; it leaves with that day.
  const rows = arr(data.lines).filter(l => !l.until || !view.day || l.until >= view.day), f = data.ages?.lines;
  return html`<section class="first-block first-lines" data-first-block="lines">
    ${head('Sell lines and alarms', !rows.length ? '' : view.level ? `not checked since ${view.since}` : watcherHead(data, f), rows.length > 0 && !view.level && old(f))}${problems(data, 'lines', !rows.length)}
    ${foldList(rows.map(l => {
      // The distance dims with its own price's age; the watched state follows the watcher's last poll.
      const price = l.priceFreshness ?? l.freshness, stale = old(price), near = !stale && isNum(l.distancePct) && Math.abs(l.distancePct) < 2;
      const fill = isNum(l.distancePct) ? Math.max(4, 100 - Math.min(100, Math.abs(l.distancePct) * 10)) : 0;
      const note = `${l.note ?? ''}${l.telegram ? ' · Telegram' : ''}`;
      // Watched holds only while the watcher's last poll is within its age (freshUntil); a hit has
      // happened and stands until the next US open whether or not the watcher still polls.
      const hit = l.state === 'fired', unchecked = view.level > 0 || !hit && lapsed(l.freshness) || l.stateUntil != null && passed(l.stateUntil);
      const since = view.level ? view.since : moment(l.freshness?.asOf) || view.since;
      const state = unchecked ? 'Not checked' : l.stateText;
      const priceWords = isNum(l.price) ? `price ${fmtPrice(l.price)} at ${moment(l.priceAt) || '—'}${l.priceSource === 'watcher' ? ' (watcher)' : ''}` : 'no price yet';
      return html`<a class="first-row first-line" href="${companyHref(l.symbol)}" data-fit-row data-row-id="${l.rowId}" title="${[l.name, l.lineText, note, unchecked ? `not checked since ${since}` : l.stateText, l.notWatchedReason ?? '', priceWords].filter(Boolean).join(' · ')}">
        <span class="first-name">${issue(l, data)}${l.name}</span><span class="first-line-terms">${l.lineText}</span>
        ${hit && !unchecked
          // Once hit, the distance means nothing: the hit time takes its cell and the state's (the note stays in the title).
          ? html`<span class="first-line-state hit">${state}</span>`
          : html`<span class="first-distance ${near ? 'near' : ''} ${stale ? 'first-dim' : ''}"><span class="num">${isNum(l.distancePct) ? `${Math.abs(l.distancePct).toFixed(1)}%` : '—'}</span><span class="first-distance-bar" aria-hidden="true"><i style="width:${fill}%"></i></span></span>
        <span class="first-line-note">${note}</span><span class="first-line-state ${!unchecked && l.state === 'armed' ? '' : 'first-dim'}">${state}</span>`}
      </a>`;
    }), { key: 'lines', cap: 6, fill: true, foldInCap: true, href: '/#plan', emptyText: 'No sell lines or alarms in your agreements.' })}
  </section>`;
}
function calendar(data) {
  const c = data.calendar ?? {}, stale = !!c.freshness && old(c.freshness);
  // The composer's own rule (first-page.ts): a timed event leaves at its time, a dated one once its
  // local day has passed. An open page applies it while its reads fail.
  const rows = arr(c.rows).filter(e => e.at ? !passed(e.at) : !e.date || !view.day || e.date >= view.day);
  return html`<section class="first-block first-calendar" data-first-block="calendar">
    ${head('This week', c.checkedAt ? `calendar checked ${dayOf(c.checkedAt)}${stale ? ', may miss dates' : ''}` : 'calendar not checked yet', stale || !c.checkedAt)}${problems(data, 'calendar', !rows.length)}
    ${foldList(rows.map(e => {
      // A known time sits with the date; a timing such as "after the close" follows the title.
      const when = `${dayWord(e.date)}${e.at ? ` ${clock(e.at)}` : ''}`, timing = !e.at && e.timing ? ` · ${e.timing}` : '';
      return html`<a class="first-row first-event" href="${companyHref(e.symbol) || '/#plan'}" data-fit-row data-row-id="${e.rowId}" title="${when}${timing} · ${e.title}${e.estimated ? ' · estimated, not confirmed by the company' : ''}">
        <span class="first-date">${when}</span><span class="first-event-title"><i class="first-kind ${e.kind ?? ''}"></i><span>${issue(e, data)}${e.title}<span class="first-timing">${timing}</span></span></span><span class="first-estimated">${e.estimated ? 'estimated' : ''}</span>
      </a>`;
    }), { key: 'calendar', cap: 5, fill: true, foldInCap: true, href: '/#plan', emptyText: 'Nothing scheduled this week.' })}
  </section>`;
}

function returns(data) {
  const r = data.returns, windows = arr(r?.windows);
  if (!r || !windows.length) return html`<section class="first-block first-returns" data-first-block="returns">${head('You against the Nasdaq 100')}${problems(data, 'returns', true) || empty('Returns need the account statement; none read yet.')}</section>`;
  const stale = old(r.freshness), today = windows.find(w => w.key === 'today');
  // Today has its own sources and age. Its session dates the heading whenever either row has a
  // number; otherwise the statement remains the newest evidence shown.
  const through = today?.sessionDate && (isNum(today.portfolioPct) || isNum(today.benchmarkPct)) ? today.sessionDate : r.through;
  const label = w => w !== today ? w.label : w.sessionDate ? `${w.label} ${shortDay(w.sessionDate)}` : !w.freshness?.asOf ? w.label : `${w.label} ${moment(w.freshness.asOf)}`;
  // A window's numbers dim when its evidence is old, from the read or since (spec 4.3): Today by its own
  // age, the statement windows by the history's.
  const dim = w => (w.freshness ? old(w.freshness) : stale) ? 'first-old' : '';
  return html`<section class="first-block first-returns" data-first-block="returns">
    ${head('You against the Nasdaq 100', `through ${shortDay(through)}`, stale, 'returns', data)}${problems(data, 'returns')}
    <div class="first-return-grid" role="table" aria-label="Your true return against the Nasdaq 100">
      <span></span>${windows.map(w => html`<span class="first-return-label ${w === today && old(w.freshness) ? 'first-warn' : ''}" title="${w === today ? [...new Set([age(w.freshness), w.reason].filter(Boolean))].join(' · ') : w.label}">${label(w)}</span>`)}
      <span>You</span>${windows.map(w => html`<span class="num first-return-you ${dir(w.portfolioPct)} ${dim(w)}" title="${isNum(w.portfolioPct) ? `You ${sign(w.portfolioPct)} · ${w.label}` : `${w.label}: ${w.portfolioReason ?? w.reason ?? 'not available'}`}">${sign(w.portfolioPct)}</span>`)}
      <span>Nasdaq 100</span>${windows.map(w => html`<span class="num ${dim(w)}" title="${isNum(w.benchmarkPct) ? `Nasdaq 100 ${sign(w.benchmarkPct)} · ${w.label}` : `${w.label}: ${w.benchmarkReason ?? w.reason ?? 'not available'}`}">${sign(w.benchmarkPct)}</span>`)}
      <span class="first-return-gap">Gap</span>${windows.map(w => html`<span class="num first-return-gap ${dim(w)}" title="${isNum(w.gapPp) ? `Gap ${points(w.gapPp)} · ${w.label}` : `${w.label}: ${w.reason ?? 'not available'}`}">${points(w.gapPp)}</span>`)}
    </div>
    ${[today?.reason, today?.note].filter(Boolean).map(t => html`<p class="first-note first-return-reason" title="${t}">${t}</p>`)}
    ${r.statementNote ? html`<p class="first-note first-return-reason" title="${r.statementNote}">${r.statementNote}</p>` : ''}
    <div class="first-inline first-return-chart" data-first-chart="returns"></div>
    <p class="first-chart-key"><span><i style="background:var(--s1)"></i>You</span><span><i style="background:var(--s2)"></i>Nasdaq 100</span><span>since ${shortDay(arr(r.history)[0]?.date)} · in euros, net of deposits</span></p>
  </section>`;
}
const breadthRows = b => arr(b?.history).map(h => ({ date: h.asOf ?? h.date, pctAbove50d: h.pctAbove50d }));
function breadth(data) {
  const b = data.breadth;
  if (!b || !isNum(b.pctAbove50d)) return html`<section class="first-block first-breadth" data-first-block="breadth">${head('Breadth')}${problems(data, 'breadth', true) || empty(b?.pctAbove50dUnknown ?? 'Breadth not available.')}</section>`;
  const stale = old(b.freshness), history = breadthRows(b), latest = b.latest ?? {};
  const week = isNum(b.weekChangePp) ? b.weekChangePp : history.length > 5 && isNum(history.at(-6).pctAbove50d) ? b.pctAbove50d - history.at(-6).pctAbove50d : null;
  const wr = b.williamsR14w, funds = arr(wr?.funds).filter(f => isNum(f.value));
  return html`<section class="first-block first-breadth" data-first-block="breadth">
    ${head('Breadth', b.freshness?.asOf ? `through ${shortDay(b.freshness.asOf)}` : age(b.freshness), stale, 'breadth', data)}${problems(data, 'breadth')}
    <div class="first-breadth-top"><p class="first-note">Above the 50-day average <strong class="num ${stale ? 'first-old' : ''}">${fmtPct(b.pctAbove50d, 0)}</strong>${isNum(week) ? html` · <span class="num ${stale ? 'first-old' : ''}">${points(week, 0)}</span> in a week` : ''}</p><div class="first-switch" data-first-slot="switch"></div></div>
    <p class="first-note first-breadth-highs">New 1-year highs <span class="num ${stale ? 'first-old' : ''}">${fmtNum(latest.newHighs252d, 0)}</span> · lows <span class="num ${stale ? 'first-old' : ''}">${fmtNum(latest.newLows252d, 0)}</span> · <span class="num">${fmtNum(latest.highLowDenominator ?? b.stocks, 0)}</span> stocks</p>
    ${funds.length ? html`<p class="first-note first-breadth-wr" title="${wr.line}">14-week %R: ${funds.map((f, i) => html`${i ? ', ' : ''}${f.symbol === 'QQQ' ? 'Nasdaq 100' : 'S&P 500'} <span class="num${old(wr.freshness) ? ' first-old' : ''}">${f.value < 0 ? '−' : ''}${fmtNum(Math.abs(f.value), 0)}</span>`)} (context)</p>` : ''}
    <div class="first-inline first-breadth-chart" data-first-chart="breadth"></div>
  </section>`;
}

// Watching for you: problems first, then rows the page cannot read, then trials, then the rest in the
// schedule's order. A problem's reason takes the room of the result and times; the heading's summary
// and every row lead to the watchers page with each one's history.
const WATCH_ORDER = { failed: 0, late: 0, unknown: 1, testing: 2, ok: 3 };
const WATCH_WORD = { ok: 'on time', late: 'late', failed: 'needs a look', unknown: "can't tell", testing: 'testing' };
function watching(data) {
  const w = data.watching;
  if (!w) return '';
  const rows = arr(w.rows).map((r, i) => ({ r, i })).sort((a, b) => (WATCH_ORDER[a.r.state] ?? 1) - (WATCH_ORDER[b.r.state] ?? 1) || a.i - b.i).map(x => x.r);
  const attention = !w.available || rows.some(r => r.state === 'late' || r.state === 'failed');
  return html`<section class="first-block first-watching" data-first-block="watching">
    <header class="first-head"><h3><a href="/watching">Watching for you</a></h3><a class="first-age ${attention ? 'first-warn' : ''}" href="/watching" title="${w.summary}">${w.summary}</a></header>${problems(data, 'watching')}
    ${foldList(rows.map(r => {
      const problem = r.state === 'late' || r.state === 'failed' || r.state === 'unknown';
      const said = r.state === 'unknown' ? "can't tell" : problem ? r.reason : r.state === 'testing' ? ['testing', r.result].filter(Boolean).join(' · ') : r.result;
      const times = r.lastShort ? `${r.lastShort}${r.nextShort ? ` → ${r.nextShort}` : ''}` : r.nextShort ? `next ${r.nextShort}` : '';
      return html`<a class="first-row first-watch" data-fit-row data-row-id="watch:${r.key}" href="/watching" title="${[r.label, WATCH_WORD[r.state], r.lastText, r.nextText, r.result, r.reason].filter(Boolean).join(' · ')}">
        <span class="first-watch-dot first-watch-${r.state}" role="img" aria-label="${WATCH_WORD[r.state] ?? ''}"></span><span class="first-name">${r.label}</span>${problem ? html`<span class="first-warn first-watch-wide">${said}</span>` : html`<span class="first-dim">${said}</span><span class="num first-dim">${times}</span>`}
      </a>`;
    }), { key: 'watching', cap: 5, href: '/watching', fill: true, foldOptional: true })}
  </section>`;
}

const optionName = h => h.option ? `${h.name} ${/^p/i.test(h.option.right ?? '') ? 'put' : 'call'} ${fmtNum(h.option.strike, h.option.strike % 1 ? 2 : 0)}` : h.name;
function holdings(data) {
  const rows = arr(data.holdings), f = data.ages?.holdings, stale = !!data.account && old(f);
  return html`<section class="first-block first-holdings" data-first-block="holdings">
    ${head('Holdings', rows.length ? `${rows.length} position${rows.length === 1 ? '' : 's'}` : '')}${problems(data, 'holdings', !rows.length)}
    ${rows.length ? html`<div class="first-holding-head" aria-hidden="true"><span>Company</span><span></span><span>Weight</span><span>Today</span><span>Since bought</span><span>60 days</span><span>Nearest line</span><span>Held a year</span></div>` : ''}
    ${foldList(rows.map((h, i) => {
      const name = optionName(h), line = h.nearestLineText ?? '—', year = h.oneYearText ?? '—';
      const detail = `${name} · ${pct(h.weightPct)} of your portfolio · gain since bought ${sign(h.unrealizedPct)} · ${h.nearestLineText ?? 'no nearest line'} · one year: ${year}`;
      const live = h.option ? '' : html`data-price-symbol="${h.symbol}" data-price-currency="${h.currency ?? ''}"`;
      return html`<div class="first-holding-wrap" data-fit-row data-row-id="${h.rowId}" data-weight="${isNum(h.weightPct) ? h.weightPct : ''}" data-small="${isNum(h.weightPct) && Math.abs(h.weightPct) < .3}">
        <a class="first-row first-holding" href="${companyHref(h.option?.underlying ?? h.symbol)}" data-first-holding="${i}" ${live} aria-label="${detail}">
          <span class="first-name" title="${name} (${h.symbol})${h.option?.expiry ? ` · ends ${dayWord(h.option.expiry)}` : ''}">${issue(h, data, h.priceFreshness)}${name}</span>
          <span class="first-label ${h.label ?? ''}" title="${h.label ? `Label: ${h.label.replaceAll('-', ' ')}` : 'No label yet'}">${h.label ? '●' : '–'}</span>
          <span class="num ${stale ? 'first-dim' : ''}" title="${fmtNum(h.weightPct, 2)}% of your portfolio">${pct(h.weightPct)}</span>
          <span class="num ${dir(h.todayPct)} ${h.priceFreshness && h.priceFreshness.state !== 'missing' && old(h.priceFreshness) ? 'first-price-old' : ''}" data-price-change data-price-digits="1" title="Today ${fmtSignedPct(h.todayPct, 2)}${h.priceFreshness?.text ? ` · ${h.priceFreshness.text}` : ''}">${sign(h.todayPct)}</span>
          <span class="num ${dir(h.unrealizedPct)}" title="Gain since bought ${fmtSignedPct(h.unrealizedPct, 2)}">${fmtSignedPct(h.unrealizedPct, Math.abs(h.unrealizedPct) >= 100 ? 0 : 1)}</span>
          <span class="first-inline first-holding-chart" data-first-chart="holding" data-chart-index="${i}"></span>
          <span class="first-nearest num" title="${h.nearestLine?.lineText ?? line}">${line}</span>
          <span class="num" title="${year === 'all lots' ? 'Every lot is over one year old' : isNum(h.daysToOneYear) ? `The next lot passes one year on ${year.replace(/^from /, '')}, in ${h.daysToOneYear} days` : `One year: ${year}`}">${year}</span>
        </a>
        <div class="first-holding-detail" hidden>${detail} <a href="${companyHref(h.option?.underlying ?? h.symbol)}">Open →</a></div>
      </div>`;
    }), { key: 'holdings', cap: Infinity, href: '/#portfolio', emptyText: 'Account not read yet.' })}
  </section>`;
}

// Rows follow the Market page's shared identities (market-tape.js): a market with a real symbol
// takes its level from the live stream under that symbol, never from its fund; a fund-only row
// shows "fund". The composer's saved fund closes give the first change and the 30-day shape.
function tapeRow(row) {
  const config = TAPE_ROWS.find(t => t.fundSymbol === row.symbol || t.realSymbol === row.symbol || t.realSymbol === `${row.symbol}-USD` || t.label === row.name);
  // The composer's own priceSymbol and unit serve rows the shared config doesn't know.
  const real = config ? config.kind === 'real' : row.unit ? row.unit !== 'fund' : isNum(row.level);
  return { ...row, kind: real ? 'real' : 'fund', unit: real ? config?.unit ?? row.unit ?? 'points' : 'fund', decimals: config?.decimals ?? 2,
    priceSymbol: real ? config?.realSymbol ?? row.priceSymbol ?? row.symbol : row.symbol, futuresSymbol: real ? config?.futuresSymbol : undefined,
    fundSymbol: config ? config.fundSymbol : !real || row.priceSymbol && row.priceSymbol !== row.symbol ? row.symbol : undefined,
    description: config?.description ?? `${row.name}: the change in the ${row.symbol} fund. The fund's price is not a market level.` };
}
function tapeRows(rows, data) {
  return rows.map((raw, i) => {
    const r = tapeRow(raw), real = r.kind === 'real', closes = arr(r.closes30);
    // Saved levels and moves past their age dim; a current live quote lifts it (applyPrices below).
    const stale = old(r.freshness ?? data.tape?.freshness) ? 'first-price-old' : '';
    const what = r.description;
    // Yields move in percentage points, everything else in percent (density spec 1.2).
    const move = r.unit === 'yield' ? points(r.chg1dPt, 2) : sign(r.chg1d);
    // A row with a fund proxy opens that fund's company sheet; a real-only market (an index abroad, a
    // currency, a yield) has no sheet here, so it opens its Yahoo quote in a new tab (same rule as Market).
    const external = !r.fundSymbol, href = external ? `https://finance.yahoo.com/quote/${encodeURIComponent(r.priceSymbol)}/` : companyHref(r.fundSymbol);
    // A row still on an earlier close names that day under "Today"; a market moved by its fund today
    // shows the fund's move at the fund's own age. Live repaints keep both until a quote from today.
    const keep = r.sessionClose ? html`data-price-keep-move="close"` : r.closeDay || r.moveVia ? html`data-price-keep-move` : '';
    const change = r.closeDay
      ? html`<span class="first-tape-change num first-price-old" data-price-change title="No price today; close ${shortDay(r.closeDay)}${isNum(r.chg1d) ? `, ${fmtSignedPct(r.chg1d)} that day` : ''}">${shortDay(r.closeDay)}</span>`
      : html`<span class="first-tape-change num ${dir(r.unit === 'yield' ? r.chg1dPt : r.chg1d)} ${r.moveVia ? (old(r.moveFreshness) ? 'first-price-old' : '') : stale}" data-price-change ${r.moveVia ? html`title="Today's move of the ${r.moveVia} fund at ${clock(r.moveAt)}"` : ''}>${move}</span>`;
    // The data-price-* attributes are the live-price contract of site-prices.js, shared with Market.
    return html`<a class="first-row first-tape-row" href="${href}" ${external ? html`target="_blank" rel="noopener noreferrer"` : ''} data-fit-row data-row-id="${r.rowId ?? `tape:${r.symbol}`}" data-tape-index="${i}" data-price-symbol="${r.priceSymbol}" data-price-kind="${r.kind}" data-price-unit="${r.unit}" data-price-decimals="${r.decimals}" data-price-futures="${r.futuresSymbol ?? ''}" data-price-close-date="${closes.at(-1)?.date ?? ''}" data-price-usual="${JSON.stringify(closes.map(p => p.close))}" ${keep} title="${what}${old(r.freshness) ? ` · ${age(r.freshness)}` : ''}${external ? ' · opens Yahoo Finance in a new tab' : ''}">
      <span class="first-name">${issue(r, data, r.freshness)}${r.name}${external ? html`<span class="first-ext" aria-hidden="true"> ↗</span>` : ''}</span>
      <span class="first-tape-level num ${real ? stale : 'first-fund'}" ${real ? html`data-price-value` : ''}>${real ? formatLevel(r.level, r) : `via ${r.fundSymbol ?? r.symbol}`}</span>
      ${change}
      <span class="first-inline first-tape-chart" data-first-chart="tape" data-chart-index="${i}"></span>
      <span class="first-tape-close">20 days ${sign(r.chg20d)}</span>
    </a>`;
  });
}
// "Today" in the regular session and after it, "Since close" otherwise (tapeSession); site-prices.js
// re-evaluates [data-price-session-header] with the newest session clock on every price repaint.
const tapeHead = data => html`<div class="first-tape-head" aria-hidden="true"><span>Name</span><span>Level</span><span data-price-session-header>${tapeSession(data.clock ?? {}, new Date(view.now ?? Date.now())).header}</span><span>30 days</span></div>`;
// After the US open the tape is dated by its newest price from today, and counts rows still on a close.
function tapeStamp(t) {
  if (t.closedDate) return `Close ${shortDay(t.closedDate)}`;
  const onClose = arr(t.rows).filter(r => r.closeDay), day = onClose.map(r => r.closeDay).sort().at(-1);
  if (t.todayAt) return `as of ${clock(t.todayAt)}${onClose.length ? ` · ${onClose.length} on the ${shortDay(day)} close` : ''}`;
  return t.freshness?.asOf ? `Close ${shortDay(t.freshness.asOf)}` : age(t.freshness);
}
function tape(data) {
  const t = data.tape ?? {}, rows = arr(t.rows);
  const stamp = tapeStamp(t);
  return html`<section class="first-block first-tape" data-first-block="tape" data-price-group>
    <header class="first-head"><h3>Market tape</h3><span class="first-age ${old(t.freshness) ? 'first-warn' : ''}" title="${[stamp, t.note].filter(Boolean).join(' · ')}"><span data-price-section>${stamp}</span>${t.note ? ` · ${t.note}` : ''}</span></header>${problems(data, 'tape', !rows.length)}
    ${rows.length ? tapeHead(data) : ''}
    ${foldList(tapeRows(rows, data), { key: 'tape', cap: 16, href: '/#market', emptyText: 'Market prices not read yet.' })}
  </section>`;
}
// From 1680 px the second half of the tape and the giants take the fourth Glance column.
function far(data) {
  const g = arr(data.giants), gf = data.ages?.giants;
  return html`<div class="first-g-far">
    <section class="first-block first-tape-far" data-first-block="tape-far" data-price-group>
      <header class="first-head"><h3>More markets</h3><span class="first-age" data-price-section>${data.tape?.freshness?.asOf || data.tape?.todayAt ? tapeStamp(data.tape) : ''}</span></header>${tapeHead(data)}
      ${foldList([], { key: 'tape-far', cap: 8, href: '/#market' })}
    </section>
    ${g.length ? html`<section class="first-block first-giants" data-first-block="giants">
      ${head('The giants', gf ? `close ${ageIn(gf)}` : 'some closes undated', !gf || old(gf))}
      ${foldList(g.map(r => {
        // An old close shows its date where the day's change would be; a live price replaces both.
        const stale = old(r.freshness), when = r.freshness?.asOf ? dayOf(r.freshness.asOf) : 'undated';
        const weight = r.weightPct > 0 ? `your weight ${pct(r.weightPct)}${r.weightFreshness && old(r.weightFreshness) ? ` (account ${ageIn(r.weightFreshness)})` : ''}` : r.weightPct === 0 ? 'not held' : 'your weight unknown: account not read';
        return html`<a class="first-row first-giant" data-fit-row data-row-id="${r.rowId ?? `giant:${r.symbol}`}" href="${companyHref(r.symbol)}" data-price-symbol="${r.symbol}" data-price-currency="USD" title="${[r.name, `close ${money('USD', r.close)} ${stale ? `from ${when}` : ''}`.trim(), `20 days ${sign(r.chg20d)}`, isNum(r.vsSma200) ? `against the 200-day average ${sign(r.vsSma200)}` : '', isNum(r.rvol20) ? `volume ${fmtNum(r.rvol20, 1)}× usual` : '', weight].filter(Boolean).join(' · ')}">
        <span class="first-name">${issue(r, data, r.freshness)}${r.name}</span><span class="num ${stale ? 'first-price-old' : ''}" data-price-value>${fmtPrice(r.close)}</span>${stale ? html`<span class="num first-warn" data-price-change>${when}</span>` : html`<span class="num ${dir(r.chg1d)}" data-price-change data-price-digits="1">${sign(r.chg1d)}</span>`}<span class="num first-dim">${r.weightPct > 0 ? pct(r.weightPct) : r.weightPct === 0 ? '' : '—'}</span>
      </a>`;
      }), { key: 'giants', cap: 8, href: '/#market' })}
    </section>` : ''}
  </div>`;
}

function agreement(data) {
  if (view.level) return html`<span class="first-agreement" title="The page has not read the desk since ${view.since}; it tries every minute.">Not checked since ${view.since}</span>`;
  const a = data.agreement;
  // A failed check is for the builders: its disagreements mark only their own rows (issue above),
  // never a count in the page heading. A pass certifies only within its own age (freshUntil).
  if (a?.result === 'failed') return '';
  if (a?.freshness && lapsed(a.freshness)) return html`<span class="first-agreement" title="The last check against your agreements and account, at ${moment(a.checkedAt) || view.since}, is past its age limit and this page has not read a newer one.">Not checked since ${moment(a.checkedAt) || view.since}</span>`;
  const ok = a?.result === 'passed' && a.freshness?.state === 'fresh';
  return html`<span class="first-agreement ${ok ? '' : 'first-warn'}" title="${a?.checkedAt ?? ''}">${a?.text ?? 'Not checked yet'}</span>`;
}

// Statuses, expiry and the agreement stamp are decided on the server at read time (data.at). When
// reads fail, the open page ages them here in two ways. Each piece of evidence, row status and timed
// event lapses at its own deadline from the composer (freshUntil, stateUntil, an event's time). On top
// of that, after 10 minutes every order and alarm state and the stamp read "Not checked since", and
// after 30 minutes or once the local date has changed the Today decisions are withdrawn. The
// glance stays, with its ages turning old at their own deadlines.
export const FIRST_UNCHECKED_MS = 10 * 60_000, FIRST_UNREAD_MS = 30 * 60_000;
// A reading without a usable time, or one stamped in the future (past the composer's own 5 seconds
// of tolerance), cannot say how old it is: it is treated as not refreshed.
export function firstReadAge(data, now = Date.now()) {
  const at = Date.parse(data?.at);
  if (!Number.isFinite(at) || !Number.isFinite(now) || at > now + 5000) return { level: 2, since: '' };
  const timeZone = data?.clock?.timeZone;
  const sameDay = localDay(now, timeZone) === localDay(at, timeZone);
  return { level: !sameDay || now - at > FIRST_UNREAD_MS ? 2 : now - at > FIRST_UNCHECKED_MS ? 1 : 0,
    since: sameDay ? clock(data.at, timeZone) : `${shortDay(localDay(at, timeZone))} ${clock(data.at, timeZone)}` };
}
// Only a successful read replaces the page's data; a failed, empty or unavailable read keeps the last
// reading, which goes on ageing from its own time.
export function acceptFirstRead(current, body) {
  const next = body?.data;
  return next && typeof next === 'object' && !next.unavailable && !next.error && Number.isFinite(Date.parse(next.at)) ? next : current;
}

/** Pure markup for the server's first paint and the browser. All interpolations are escaped.
 *  now: the time the page is shown, on the server's clock; it defaults to the reading's own time (a
 *  fresh page) and, for a reading without a usable time, to this machine's clock. */
export function renderFirstPage(data, { showAmounts = false, now, recording = false } = {}) {
  data = { ...data, placedErrors: placedErrors(data ?? {}) };
  const shown = Number.isFinite(now) ? now : Number.isFinite(Date.parse(data.at)) ? Date.parse(data.at) : Date.now();
  const prior = view;
  view = { ...firstReadAge(data, shown), timeZone: data.clock?.timeZone, day: localDay(shown, data.clock?.timeZone), now: shown, recording };
  try { return pageMarkup(data, showAmounts); } finally { view = prior; }
}
function pageMarkup(data, showAmounts) {
  const account = data.account;
  return html`<div class="first-page" data-first-page>
    ${view.level > 1 ? html`<section class="first-band first-today first-unread" aria-labelledby="first-today-title">
      <header class="first-band-head"><h2 id="first-today-title">Today</h2></header>
      <div class="first-unread-body" data-first-block="unread" role="status">
        <p class="first-unread-title">${view.since ? `Not refreshed since ${view.since}` : 'Not refreshed: the last reading has no usable time'}</p>
        <p class="first-note">Orders, alarms and questions are hidden until this page can read the desk again. It tries every minute.</p>
      </div>
    </section>` : html`<section class="first-band first-today" aria-labelledby="first-today-title">
      <header class="first-band-head"><h2 id="first-today-title">Today · ${dayWord(data.date)}</h2>${agreement(data)}</header>
      <div class="first-band-grid first-today-grid">
        <div class="first-column first-t-left">${orders(data)}${changes(data)}</div>
        <div class="first-column first-t-mid">${bitcoin(data, showAmounts)}${cash(data)}</div>
        <div class="first-column first-t-right">${lines(data)}${calendar(data)}</div>
      </div>
    </section>`}
    <section class="first-band first-glance" aria-labelledby="first-glance-title">
      <header class="first-band-head"><h2 id="first-glance-title">Glance</h2><span class="${!account || old(account.freshness) ? 'first-warn' : ''}" title="${account?.asOf ?? ''}">${account?.text ? dated(aged(account.text, account.freshness), account.asOf) : 'Account not read yet'}</span></header>
      <div class="first-band-grid first-glance-grid">
        <div class="first-column first-g-left">${holdings(data)}</div>
        <div class="first-column first-g-mid">${returns(data)}${breadth(data)}${watching(data)}</div>
        <div class="first-column first-g-right">${tape(data)}${far(data)}</div>
      </div>
    </section>
  </div>`;
}

const rowsIn = box => [...box.children].filter(e => e.hasAttribute('data-fit-row'));
const DESTINATION = { holdings: 'Portfolio', tape: 'Market', 'tape-far': 'Market', giants: 'Market', watching: 'Watching' };

/**
 * Fit every list to its measured box. Phase one shows each list's candidate rows and its fold
 * row and reads all heights in one layout; phase two hides what does not fit. Because every pass
 * starts from the same shown state, a refit gives the same answer and resize observers settle.
 */
// Phase one of fitting: every row the cap allows is shown, the rest wait behind the fold row.
function showCandidates(box, fixed = false) {
  const rows = rowsIn(box), fold = box.querySelector(':scope > .first-fold'), cap = fixed && box.hasAttribute('data-fit-fill') ? Infinity : Number(box.dataset.fitCap) || Infinity;
  // Holdings under 0.3% always go to the leftovers row.
  const pool = box.dataset.firstFit === 'holdings' ? rows.filter(r => r.dataset.small !== 'true') : rows;
  const candidates = pool.slice(0, box.hasAttribute('data-fold-in-cap') && rows.length > cap ? cap - 1 : cap);
  for (const r of rows) r.hidden = !candidates.includes(r);
  if (fold) { fold.hidden = candidates.length === rows.length; fold.textContent = '…'; }
  return candidates;
}
// Extra blocks at a column's foot: when none of their rows fit, the heading goes too.
const OPTIONAL_BLOCKS = new Set(['giants', 'tape-far']);
export function fitFirstLists(root, fixed = matchMedia(FIRST_FIXED).matches) {
  for (const block of root.querySelectorAll('[data-fit-emptied]')) { block.style.display = ''; delete block.dataset.fitEmptied; }
  const boxes = [...root.querySelectorAll('[data-first-fit]')].filter(b => b.getClientRects().length);
  const plans = boxes.map(box => ({ box, rows: rowsIn(box), fold: box.querySelector(':scope > .first-fold'), candidates: showCandidates(box, fixed), holdingsList: box.dataset.firstFit === 'holdings' }));
  // A fold row is one list row high (--first-row), whatever the height of the list's own rows.
  const firstPage = root.querySelector('[data-first-page]'), row = firstPage ? parseFloat(getComputedStyle(firstPage).getPropertyValue('--first-row')) || 24 : 24;
  const measured = plans.map(p => ({
    available: fixed ? p.box.clientHeight : Infinity,
    heights: p.candidates.map(r => r.getBoundingClientRect().height),
    foldHeight: p.fold && !p.fold.hidden ? p.fold.getBoundingClientRect().height : row,
  }));
  const shared = fixed ? shareTodayLeft(root, plans, measured) : new Map();
  plans.forEach((p, n) => {
    const { available, heights, foldHeight } = measured[n];
    // Today's height is reserved for every order (todayNeed), so orders fold only when Glance would
    // otherwise drop below its minimum; one order always shows.
    const minimum = p.box.dataset.firstFit === 'orders' ? Math.min(1, p.candidates.length) : 0;
    let count = p.candidates.length, used = heights.reduce((s, h) => s + h, 0);
    if (shared.has(p)) count = shared.get(p);
    else while (count > minimum && used + (count < p.rows.length ? foldHeight : 0) > available + .5) used -= heights[--count];
    const foldless = !count && p.candidates.length && p.box.hasAttribute('data-fold-optional') && heights[0] <= available + .5;
    if (foldless) count = 1;
    const visible = new Set(p.candidates.slice(0, count));
    for (const r of p.rows) r.hidden = !visible.has(r);
    const block = OPTIONAL_BLOCKS.has(p.box.dataset.firstFit) && !count && p.rows.length ? p.box.closest('.first-block') : null;
    if (block) { block.style.display = 'none'; block.dataset.fitEmptied = ''; return; }
    const omitted = p.rows.filter(r => !visible.has(r));
    if (!p.fold) return;
    p.fold.hidden = !omitted.length || foldless;
    if (!omitted.length) return;
    if (p.holdingsList) {
      const weight = omitted.reduce((s, r) => s + (Number(r.dataset.weight) || 0), 0);
      const small = omitted.every(r => r.dataset.small === 'true');
      const words = small ? ['small leftover', 'small leftovers'] : ['smaller holding', 'smaller holdings'];
      p.fold.textContent = `${omitted.length} ${words[omitted.length === 1 ? 0 : 1]} · ${pct(weight)}${p.fold.tagName === 'A' ? ' →' : ''}`;
    } else p.fold.textContent = `${omitted.length} more${p.fold.tagName === 'A' ? ' →' : ''}`;
    if (p.fold.tagName === 'A') p.fold.setAttribute('aria-label', `${p.fold.textContent.replace(' →', '')}, on the ${DESTINATION[p.box.dataset.firstFit] ?? 'Plan'} page`);
  });
}
// Today's left column shares one height between its three lists, by priority: the first question,
// every order, the other questions, then What changed (orders get the height they need and What
// changed folds first). One order always shows. Returns the row count for each list.
function shareTodayLeft(root, plans, measured) {
  const left = root.querySelector('.first-t-left'), counts = new Map();
  if (!left) return counts;
  const lists = plans.map((p, n) => ({ p, ...measured[n], n: 0 })).filter(l => left.contains(l.p.box));
  const gap = parseFloat(getComputedStyle(left).rowGap) || 0, blocks = [...left.children];
  const fixedPart = blocks.reduce((sum, b) => sum + [...b.children].filter(c => !c.matches('[data-first-fit]')).reduce((s, c) => s + c.getBoundingClientRect().height, 0), 0) + gap * Math.max(0, blocks.length - 1);
  const room = left.clientHeight - fixedPart;
  const used = () => lists.reduce((sum, l) => sum + l.heights.slice(0, l.n).reduce((a, b) => a + b, 0) + (l.n < l.p.rows.length ? l.foldHeight : 0), 0);
  const list = key => lists.find(l => l.p.box.dataset.firstFit === key);
  const waiting = list('waiting'), orders = list('orders'), changes = list('changes');
  if (orders?.heights.length) orders.n = 1;
  for (const [l, upto] of [[waiting, 1], [orders, Infinity], [waiting, Infinity], [changes, Infinity]]) {
    // Lower priorities only take room the next higher row could not use, so What changed folds first.
    if (!l) continue;
    while (l.n < Math.min(upto, l.heights.length)) { l.n++; if (used() > room + .5) { l.n--; break; } }
  }
  for (const l of lists) counts.set(l.p, l.n);
  return counts;
}

/**
 * Mount once per route paint; dispose before replacing the markup. No broker calls or writes: the
 * only request is a read of `refreshUrl` every `refreshMs`, so ages, statuses and items that fall
 * due move on while the page is left open. Pass refreshUrl: null to show fixed data.
 */
// onRead(data) hears every successful read, so the shell can take its newer session clock.
export function mountFirstPage(root, data, { showAmounts = false, recording = false, refreshUrl = '/api/first', refreshMs = 60_000, onRead = null } = {}) {
  let disposed = false, frame = 0, charts = null, lastPrices = [], lastClock = data?.clock, inFlight = false, deadlineTimer = 0, earlyRead = 0;
  const fixed = matchMedia(FIRST_FIXED), wide = matchMedia(FIRST_WIDE), phone = matchMedia('(max-width: 599px)');
  // The page ages on the server's clock: the reading's own time plus the time since it arrived, or
  // this machine's clock when that is later. A machine clock running behind cannot keep a reading
  // fresh, and one running ahead only ages it sooner.
  let received = { at: Date.parse(data?.at), local: Date.now() };
  const serverNow = () => { const local = Date.now(); return Number.isFinite(received.at) ? Math.max(local, received.at + local - received.local) : local; };
  // Every deadline in the reading (freshUntil, stateUntil, a timed event, the 10 and 30 minute
  // steps), sorted; the shown markup was rendered for how many of them had passed.
  let deadlines = [];
  const collect = () => {
    const found = [];
    const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      if ((k === 'freshUntil' || k === 'stateUntil') && typeof x === 'string') found.push(Date.parse(x)); else walk(x); } };
    walk(data);
    for (const e of arr(data?.calendar?.rows)) if (e?.at) found.push(Date.parse(e.at));
    if (Number.isFinite(received.at)) found.push(received.at + FIRST_UNCHECKED_MS + 1, received.at + FIRST_UNREAD_MS + 1);
    deadlines = found.filter(Number.isFinite).sort((a, b) => a - b);
  };
  collect();
  const viewKey = now => `${firstReadAge(data, now).level}|${localDay(now, data.clock?.timeZone)}|${deadlines.filter(d => d <= now).length}`;
  const readTime = () => Number.isFinite(Date.parse(data?.at)) ? Date.parse(data.at) : Date.now();
  let shownKey = viewKey(readTime());
  if (!root.querySelector('[data-first-page]')) { root.innerHTML = String(renderFirstPage(data, { showAmounts, recording, now: serverNow() })); shownKey = viewKey(serverNow()); }
  const page = () => root.querySelector('[data-first-page]');

  // Rows 9 to 16 of the tape move to the fourth column only in the four-column layout.
  function placeTape() {
    const near = root.querySelector('[data-first-fit="tape"]'), farList = root.querySelector('[data-first-fit="tape-far"]');
    if (!near || !farList) return;
    const all = [...rowsIn(near), ...rowsIn(farList)].sort((a, b) => a.dataset.tapeIndex - b.dataset.tapeIndex);
    const split = wide.matches ? Math.ceil(Math.min(all.length, 16) / 2) : Infinity;
    all.forEach((r, i) => { const into = i < split ? near : farList; into.insertBefore(r, into.querySelector(':scope > .first-fold')); });
  }
  function layout() {
    frame = 0;
    if (disposed || !page()) return;
    // The page fills the window under whatever sits above it (the shell's top bar).
    page().style.setProperty('--first-top', `${Math.max(0, Math.round(page().getBoundingClientRect().top + scrollY))}px`);
    placeTape();
    if (fixed.matches) todayNeed();
    fitFirstLists(root, fixed.matches);
    tightenMiddle();
    if (charts) drawCharts();
  }
  // The Today band is at least the height its orders need plus two rows of What changed (spec 2.3), so
  // orders never clip and What changed folds before them. Orders and the middle column keep their
  // natural heights, which depend only on width, so this settles in one pass.
  function todayNeed() {
    const band = root.querySelector('.first-today'), h = el => el?.getBoundingClientRect().height ?? 0;
    const left = root.querySelector('.first-t-left'), mid = root.querySelector('.first-t-mid');
    // A withdrawn Today band has no decisions to make room for.
    if (!band || !left || !mid) { page().style.removeProperty('--first-today-need'); page().style.removeProperty('--first-today-room'); return; }
    const gap = el => parseFloat(getComputedStyle(el).rowGap) || 0, row = parseFloat(getComputedStyle(page()).getPropertyValue('--first-row')) || 24;
    const changes = root.querySelector('.first-changes'), changeRows = changes ? rowsIn(changes.querySelector('[data-first-fit]')).length : 0;
    // Questions and orders are measured with all their rows shown, whatever the last fit folded; a
    // block squeezed by its column still reports its content height.
    for (const box of left.querySelectorAll('[data-first-fit="waiting"], [data-first-fit="orders"]')) showCandidates(box);
    const fixedPart = [...left.children].filter(b => b !== changes).reduce((sum, b) => sum + Math.max(h(b), b.scrollHeight) + gap(left), 0);
    const changesMin = changes ? [...changes.children].filter(c => !c.matches('[data-first-fit]')).reduce((sum, c) => sum + h(c), 0) + Math.min(changeRows, 2) * row + (changeRows > 2 ? row : 0) + (changeRows ? 0 : row) : 0;
    const midNeed = [...mid.children].reduce((sum, b) => sum + h(b), 0) + gap(mid) * Math.max(0, mid.children.length - 1);
    const grid = band.querySelector('.first-band-grid');
    const need = h(band.querySelector('.first-band-head')) + (parseFloat(getComputedStyle(grid).paddingTop) || 0) + Math.max(fixedPart + changesMin, midNeed);
    // Glance keeps its minimum, so Breadth and the heads of every list stay on screen; past that,
    // questions and then orders fold too.
    const box = getComputedStyle(page()), room = page().clientHeight - (parseFloat(box.paddingTop) || 0) - (parseFloat(box.paddingBottom) || 0) - gap(page()) - glanceMin();
    page().style.setProperty('--first-today-need', `${Math.ceil(Math.max(0, Math.min(need, room)))}px`);
    page().style.setProperty('--first-today-room', `${Math.floor(Math.max(0, room))}px`);
  }
  // The least Glance can show: its middle column at its tightest (charts hidden, Breadth on one line)
  // and three rows plus the fold row of holdings and the tape.
  function glanceMin() {
    const glance = root.querySelector('.first-glance'), grid = glance?.querySelector('.first-band-grid'), mid = root.querySelector('.first-g-mid');
    if (!glance || !grid || !mid) return 0;
    const h = el => el?.getBoundingClientRect().height ?? 0, row = parseFloat(getComputedStyle(page()).getPropertyValue('--first-row')) || 24;
    const steps = ['first-tight', 'first-tighter', 'first-tightest'], had = steps.filter(c => mid.classList.contains(c));
    mid.classList.add(...steps);
    // Watching for you grows into the column's leftover height; at least its heading stays.
    const midMin = [...mid.children].reduce((sum, b) => sum + h(b.matches('.first-watching') ? b.querySelector('.first-head') : b), 0) + (parseFloat(getComputedStyle(mid).rowGap) || 0) * Math.max(0, mid.children.length - 1);
    mid.classList.remove(...steps); mid.classList.add(...had);
    const listMin = block => block ? [...block.children].filter(c => !c.matches('[data-first-fit]')).reduce((sum, c) => sum + h(c), 0) + 4 * row : 0;
    return h(glance.querySelector('.first-band-head')) + (parseFloat(getComputedStyle(grid).paddingTop) || 0) + Math.max(midMin, listMin(root.querySelector('.first-holdings')), listMin(root.querySelector('.first-tape')));
  }
  // Returns and breadth have no rows to fold. When a tall Today band leaves Glance short, the breadth
  // chart goes first, then the returns chart and its key, and on the shortest screens Breadth keeps
  // only its first line and returns drop the Gap row (You minus Nasdaq, both still shown). Breadth
  // never disappears: glanceMin reserves room for this tightest state.
  function tightenMiddle() {
    const mid = root.querySelector('.first-g-mid');
    if (!mid) return;
    mid.classList.remove('first-tight', 'first-tighter', 'first-tightest');
    if (!fixed.matches) return;
    for (const step of ['first-tight', 'first-tighter', 'first-tightest']) if (mid.scrollHeight > mid.clientHeight + 1) mid.classList.add(step);
  }
  const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(layout); };
  const resize = new ResizeObserver(schedule);

  // Charts draw once their row is shown; a folded row's chart waits until a refit shows it.
  function drawCharts() {
    const { inlineChart } = charts;
    const one = (el, rows, key, height, label, format, extra = {}) => inlineChart(el, { rows, height, label, format, series: [{ key, label, color: 'var(--color-ink-mid)' }], ...extra });
    for (const el of root.querySelectorAll('[data-first-chart]:not([data-drawn])')) {
      if (!el.clientWidth) continue;
      el.dataset.drawn = '';
      const kind = el.dataset.firstChart, i = +el.dataset.chartIndex;
      if (kind === 'holding') { const h = arr(data.holdings)[i]; one(el, h?.closes60, 'close', 16, `${h?.name}: daily closes`, fmtPrice, { focusable: false }); }
      if (kind === 'tape') { const t = tapeRow(arr(data.tape?.rows)[i] ?? {}); one(el, t.closes30, 'close', 14, `${t.name}: 30 daily closes${t.kind === 'fund' ? ` of the ${t.symbol} fund` : ''}`, fmtPrice, { focusable: false }); }
      if (kind === 'bitcoin') {
        // Dotted lines mark the edges of the plan band the score sits in now.
        const band = arr(data.bitcoin?.bands).find(r => data.bitcoin.score >= r.min && data.bitcoin.score < r.max);
        one(el, data.bitcoin?.history, 'score', 24, 'Bitcoin score over one year', v => `${fmtNum(v, 0)} of 100`, { bands: band ? [band.min, Math.min(100, band.max)] : [], domain: [0, 100] });
      }
      if (kind === 'breadth') one(el, breadthRows(data.breadth), 'pctAbove50d', 44, 'Share of stocks above their 50-day average', v => fmtPct(v, 0));
      if (kind === 'returns') inlineChart(el, { rows: data.returns?.history, height: 56, label: 'Your true return and the Nasdaq 100, in euros', format: sign, zero: true, series: [
        { key: 'portfolioPct', label: 'You', color: 'var(--color-series-1)' },
        { key: 'benchmarkPct', label: 'Nasdaq 100', color: 'var(--color-series-2)' },
      ] });
    }
  }
  // On the phone the first tap on a holding shows its other columns; the second opens the sheet.
  function holdingTap(e) {
    if (!phone.matches || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    const link = e.target.closest('[data-first-holding]');
    const detail = link?.parentElement.querySelector('.first-holding-detail');
    if (!detail?.hidden) return;
    e.preventDefault(); e.stopPropagation();
    detail.hidden = false; link.setAttribute('aria-expanded', 'true');
  }
  function start() {
    resize.disconnect();
    resize.observe(page());
    root.querySelectorAll('[data-first-fit], [data-first-block]').forEach(b => resize.observe(b));
    schedule();
    // The charts only add to the page; if their module fails to load, the page stands without them.
    if (!charts) import('./first-charts.js').then(m => { charts = m; if (!disposed) schedule(); }, error => console.warn('First page charts did not load', error));
  }
  async function refresh() {
    if (disposed || inFlight || document.hidden || !refreshUrl) return;
    // Only typing waits for the next read; update() puts focus and opened rows back, so a focused
    // button never freezes an expired item or an old age on screen.
    if (root.contains(document.activeElement) && document.activeElement.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    inFlight = true;
    let body = null;
    try {
      const response = await fetch(refreshUrl, { cache: 'no-store', credentials: 'same-origin' });
      body = response.ok ? await response.json() : null;
    } catch { /* A failed read keeps the last reading; tick() ages it. */ } finally { inFlight = false; }
    const next = acceptFirstRead(data, body);
    if (disposed || next === data) return;
    if (JSON.stringify({ ...next, at: null }) !== JSON.stringify({ ...data, at: null })) api.update(next);
    else { take(next); tick(); }
    onRead?.(next);
  }
  function take(next) { data = next; received = { at: Date.parse(next?.at), local: Date.now() }; collect(); }
  // Ages the shown reading without a read: repaints when its level, the shown day or the number of
  // passed deadlines changes, and wakes itself at the next deadline. now: a time on the server's clock.
  function tick(now = serverNow()) {
    if (disposed) return;
    if (viewKey(now) !== shownKey) repaint(now);
    clearTimeout(deadlineTimer);
    const next = deadlines.find(d => d > now);
    if (next !== undefined) deadlineTimer = setTimeout(() => tick(), Math.min(next - now + 20, 2 ** 31 - 1));
  }
  const visible = () => { if (!document.hidden) { tick(); refresh(); } };
  const timer = refreshUrl ? setInterval(refresh, refreshMs) : 0, ager = setInterval(() => tick(), 30_000);
  root.addEventListener('click', holdingTap, true);
  for (const q of [fixed, wide]) q.addEventListener('change', schedule);
  document.addEventListener('visibilitychange', visible);
  document.fonts?.ready.then(schedule);
  start();
  const api = {
    fit: schedule,
    tick,
    // The shell's /api/prices stream stays the one live connection; site-prices.js repaints values
    // and levels in place, and this marks a change whose quote is past its age (shared quoteAge).
    // marketClock is the newest session clock the shell holds (this page's or /api/now's); with it
    // the tape column head turns from "Since close" to "Today" at the open.
    applyPrices(rows, marketClock = lastClock) {
      lastPrices = arr(rows); lastClock = marketClock ?? data?.clock;
      applyPrices(lastPrices, root, lastClock);
      const now = serverNow();
      for (const p of lastPrices) for (const el of root.querySelectorAll(`[data-price-symbol="${CSS.escape(p.symbol)}"]`)) {
        if (el.dataset.priceCurrency && el.dataset.priceCurrency !== p.currency) continue;
        const quote = quoteAge(p, now);
        // A level the quote replaced takes the quote's age, like its move.
        for (const v of el.querySelectorAll('[data-price-value]')) if (el.dataset.priceKind !== 'fund' && el.dataset.priceUnit !== 'fund') v.classList.toggle('first-price-old', !quote.current);
        // A kept close day or fund move has its own age (site-prices.js keeps it until a quote from today).
        if (el.dataset.priceKeepMove === 'close') continue;
        if (el.dataset.priceKeepMove !== undefined && (p.quoteDay ?? nyDayOf(p.at)) !== nyDayOf(now)) continue;
        for (const v of el.querySelectorAll('[data-price-change]')) {
          v.classList.toggle('first-price-old', !quote.current);
          v.title = `${quote.label ?? 'Price'} · ${clock(p.at)}${quote.current ? '' : ' · no newer price'}`;
        }
      }
      // Today's return is composed on the server from this same stream. When a current euro or Nasdaq
      // quote is here but Today was built without it, read the page again rather than wait a minute.
      const today = arr(data?.returns?.windows).find(w => w.key === 'today');
      const behind = today && lastPrices.some(p => quoteAge(p, now).current && (
        p.symbol === 'EURUSD=X' && !today.fx?.today || p.symbol === 'QQQ' && today.benchmarkPct == null));
      if (behind && now - earlyRead > 30_000) { earlyRead = now; refresh(); }
    },
    update(next) {
      take(next); lastClock = next.clock ?? lastClock;
      repaint(); tick();
    },
    dispose() {
      disposed = true; resize.disconnect(); cancelAnimationFrame(frame); clearInterval(timer); clearInterval(ager); clearTimeout(deadlineTimer);
      document.removeEventListener('visibilitychange', visible);
      root.removeEventListener('click', holdingTap, true);
      for (const q of [fixed, wide]) q.removeEventListener('change', schedule);
    },
  };
  function repaint(now = serverNow()) {
    // A scheduled read must not move the reader: focus, opened holdings and the opened agreement
    // list return to the same rows. A row that is gone hands focus to the first control of its block.
    const focusable = 'a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const scopeOf = el => el?.closest('[data-row-id]') ?? el?.closest('[data-first-block]');
    const was = scopeOf(active), wasBlock = active?.closest('[data-first-block]')?.dataset.firstBlock;
    const focus = was && { row: was.dataset.rowId, index: [...was.querySelectorAll(focusable)].indexOf(active) };
    const opened = [...root.querySelectorAll('.first-holding-detail:not([hidden])')].map(d => d.closest('[data-row-id]')?.dataset.rowId).filter(Boolean);
    const agreementOpen = root.querySelector('details.first-agreement')?.open, moreOpen = [...root.querySelectorAll('.first-more-check:checked')].map(c => c.id);
    const row = id => root.querySelector(`[data-row-id="${CSS.escape(id)}"]`);
    root.innerHTML = String(renderFirstPage(data, { showAmounts, recording, now }));
    shownKey = viewKey(now);
    for (const id of opened) { row(id)?.querySelector('.first-holding-detail')?.removeAttribute('hidden'); row(id)?.querySelector('[data-first-holding]')?.setAttribute('aria-expanded', 'true'); }
    if (agreementOpen && root.querySelector('details.first-agreement')) root.querySelector('details.first-agreement').open = true;
    for (const id of moreOpen) { const check = root.querySelector(`#${CSS.escape(id)}`); if (check) check.checked = true; }
    if (focus) {
      // The focused control is the row itself (index -1) or the nth control inside its row or block.
      const block = wasBlock ? root.querySelector(`[data-first-block="${CSS.escape(wasBlock)}"]`) : null, kept = focus.row ? row(focus.row) : block;
      const target = !kept ? block?.querySelector(focusable) : focus.index < 0 ? kept : [...kept.querySelectorAll(focusable)][focus.index] ?? kept.querySelector(focusable);
      target?.focus({ preventScroll: true });
    }
    start();
    if (lastPrices.length) api.applyPrices(lastPrices);
  }
  tick();
  return api;
}

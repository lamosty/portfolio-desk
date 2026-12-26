import { arr, html, fmtPct, fmtPrice, fmtNum, dayWord, localTime, humanize, reasonOf } from "./util.js";
import { section, chip, empty, unavailable, banner } from "./ui.js";
import { getPanel } from "./api.js";

const date = value => value ? dayWord(String(value).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"), { year: true }) : "Not recorded";
const right = value => ({ C: "Call", P: "Put", call: "Call", put: "Put" })[value] ?? humanize(value);
const orderType = value => ({ LMT: "Limit", MKT: "Market", STP: "Stop", "STP LMT": "Stop limit", TRAIL: "Trailing stop" })[value] ?? value;
const duration = row => {
  const name = ({ DAY: "Day order", GTC: "Good until cancelled", GTD: "Good until date", IOC: "Immediate or cancel", FOK: "Fill or kill" })[row.timeInForce] ?? row.timeInForce;
  const until = row.goodTill?.replace(/^(\d{4})(\d{2})(\d{2})(.*)$/, (_, y, m, d, rest) => `${date(`${y}-${m}-${d}`)}${rest}`);
  return `${name}${until ? ` · ${until}` : ""}`;
};
const time = value => !value ? "Not recorded" : value.includes("T") ? `${date(value)} · ${localTime(value).split(" ").at(-1)} local time` : date(value);
const price = (value, currency) => value == null ? "Not recorded" : `${fmtPrice(value)}${currency ? ` ${currency}` : ""}`;
const markWords = code => ({ dated_close: "Dated closing prices", saved_account_mark: "Retained account marks", statement_mark: "Dated statement marks", account_snapshot: "Retained broker snapshot marks", mixed: "Mixed dated mark sources" })[code] ?? "Mark basis not recorded";
const instrument = row => html`<div class="live-instrument"><strong>${row.name ?? "Instrument name not recorded"}</strong><span class="num-sm ink-mid">${row.symbol}</span></div>`;
const field = (label, value) => html`<div><dt class="text-label">${label}</dt><dd class="text-body">${value}</dd></div>`;
const card = (row, badge, fields) => html`<article class="live-card">${instrument(row)}<div>${badge}</div><dl class="live-fields">${fields}</dl></article>`;
const part = (value, render) => reasonOf(value) ? unavailable(reasonOf(value)) : render(value);
const condition = row => {
  const scope = row.option ? "Underlying price" : "Price";
  if (row.close) return `${scope} closes strictly below ${row.close.levels.map(v => price(v, row.close.currency)).join(" or ")} in a verified regular US session, through ${date(row.close.eventUntil)}. Report in the next regular session; the existing one-hour post-close window also applies.${row.close.deliveryBy ? ` Delivery deadline: ${time(row.close.deliveryBy)}.` : ""}`;
  if (row.entryMin != null && row.entryMax != null) return `${scope} is between ${price(row.entryMin, "USD")} and ${price(row.entryMax, "USD")}, including both bounds.`;
  if (row.entryMax != null) return `${scope} is at or below ${price(row.entryMax, "USD")}.`;
  if (row.entryMin != null) return `${scope} is at or above ${price(row.entryMin, "USD")}.`;
  return "No price-watch level recorded.";
};
const gates = {
  proposed: "Owner agreement has not been verified.", retired_agreement: "Earlier agreement was retired; fresh agreement is required.",
  quiet_mode: "Quiet mode blocks this interruption.", before_entry_date: "The entry window has not opened.",
  expired_entry: "The entry window ended.", order_limit_closed: "The recorded order limit was withdrawn or expired.",
  unknown_economic_anchor: "The decision timing is not verified.", unconfirmed_condition: "The extra entry condition has not been confirmed.",
  missing_live_trade_provenance: "No verified current exchange trade is saved.", trade_clock_or_price_ineligible: "The saved trade time or price is not eligible.",
  outside_same_regular_session: "No eligible trade from this regular session is saved.", unverified_venue_calendar: "The saved close has no verified venue calendar.",
};
const gateWords = code => gates[code] ?? (code ? "The saved observation does not pass the existing watch checks." : "No decision gate blocks this watch.");
const entryFields = row => html`
  ${field("Entry condition", condition(row))}
  ${row.order ? field("Planned limit", `${humanize(row.order.side)} at ${price(row.order.price, row.order.currency)} per ${row.order.unit === "share" ? "share" : "option premium unit"}.`) : ""}
  ${field("Fill by", date(row.fillBy))}
  ${row.entryNotBefore ? field("Not before", date(row.entryNotBefore)) : ""}
  ${row.entryCondition ? field("Extra condition", `${row.entryCondition} ${row.conditionConfirmed ? "Recorded as confirmed." : "Not confirmed."}`) : ""}
  ${row.option ? field("Option scope", `Price-watch levels refer to the underlying, never an option premium or a simultaneous spread fill.${row.expiry ? ` Option expiry: ${date(row.expiry)}.` : ""}`) : ""}`;

export function liveStatePage(data, meta) {
  if (reasonOf(data)) return unavailable(reasonOf(data), "Live state unavailable");
  return html`<div class="live-state">
    <header class="page-header"><h1 class="text-title">Live state</h1>${meta?.demo ? chip("warn", "Synthetic demo") : chip("neutral", "Saved readings")}</header>
    <p class="text-body live-intro">Holdings, broker orders, desk proposals and price watches stay separate. This page reads saved data; it does not check the broker now. A touched level is never a fill.</p>
    <div class="stack">
    ${section({ title: "Owner mode", body: part(data.ownerMode, mode => html`
      <p class="text-body">${chip("neutral", humanize(mode.mode))} ${mode.until ? `Through ${date(mode.until)}, inclusive (${mode.timeZone}).` : "Current default; no active expiry."}</p>
      ${mode.expired ? html`<p class="text-meta">The recorded ${mode.expired.mode} period ended on ${date(mode.expired.until)}. Normal mode applies; this read does not acknowledge or change it.</p>` : ""}
      <p class="text-meta">${mode.recordedAt ? `Last recorded ${time(mode.recordedAt)}.` : "No saved mode instruction; normal applies."}</p>`) })}
    ${section({ title: "Holdings", body: part(data.account, account => html`
      <p class="text-meta live-context">Account reading: ${time(account.asOf)}. Marks: ${time(account.markAsOf)}. ${markWords(account.markBasis)}. ${account.scope}</p>
      <p class="text-body">Cash ${fmtPct(account.cashPct, 1)} · Invested ${fmtPct(account.investedPct, 1)}</p>
      ${account.note ? html`<p class="text-meta">${account.note}</p>` : ""}
      <div class="live-grid">${arr(account.holdings).map(row => card(row, chip("neutral", "Holding"), html`
        ${field("Portfolio weight", row.weightPct == null ? row.weightUnavailable ?? "Unavailable" : fmtPct(row.weightPct, 1))}
        ${field("Mark date", time(row.markAsOf))}${field("Currency", row.currency || "Not recorded")}
        ${row.option ? field("Contract", `${right(row.option.right)} · strike ${price(row.option.strike, row.currency)} · expires ${date(row.option.expiry)}`) : ""}`))}</div>
      ${!arr(account.holdings).length ? empty("No holdings in the saved covered account reading.") : ""}`) })}
    ${section({ title: "Resting broker orders", hint: "Dated broker evidence", body: part(data.restingOrders, orders => html`
      ${banner("warn", "Current resting orders are not confirmed", `Saved order reading: ${time(orders.asOf)}. ${orders.coverage === "complete" ? "The broker completed that reading; later changes are unknown." : orders.coverage === "unknown" ? "Order coverage is unknown. An empty list cannot establish that there are no orders." : "The broker reading was incomplete. Returned rows are partial evidence."}`)}
      ${orders.reason ? html`<p class="text-meta">${orders.reason}</p>` : ""}
      <div class="live-grid">${arr(orders.orders).map(row => card(row, chip("neutral", "Broker order · saved"), html`
        ${field("Order", `${humanize(row.side)} · ${row.quantity == null ? "Quantity unknown" : fmtNum(row.quantity, 2)} · ${orderType(row.orderType)}`)}
        ${field("Limit / stop", `${price(row.limit, row.currency)} / ${price(row.stop, row.currency)}`)}
        ${field("Duration", duration(row))}
        ${field("Recorded status", row.status || "Unknown")}
        ${field("Filled quantity at that reading", row.filledQuantity == null ? "Not recorded" : fmtNum(row.filledQuantity, 2))}
        ${row.option ? field("Contract", `${right(row.option.right)} · strike ${price(row.option.strike, row.currency)} · expires ${date(row.option.expiry)}`) : ""}
        ${row.comboLegCount ? field("Combination", `${row.comboLegCount} legs; instrument names for individual legs are not recorded.`) : ""}`))}</div>
      ${!arr(orders.orders).length ? empty(orders.coverage === "complete" ? "No open orders were returned at that saved reading. Their absence now is not confirmed." : "No order rows are saved; current order coverage remains unknown.") : ""}`) })}
    ${section({ title: "Planned desk orders", hint: "Proposals, never broker confirmations", body: part(data.plannedOrders, plans => html`
      <p class="text-meta">Latest logged decisions with an open entry deadline. Broker placement, cancellation and execution are not reconciled here. A saved price touch does not remove a proposal as filled.</p>
      <div class="live-grid">${arr(plans.rows).map(row => card(row, chip("neutral", row.agreement === "agreed" ? "Agreed plan · execution unknown" : "Desk proposal"), html`
        ${field("Plan", `${humanize(row.action)}${row.structure ? ` · ${row.structure}` : ""}`)}
        ${field(row.option ? "Planned maximum loss" : "Planned size", row.sizePct == null ? "Not recorded" : `${fmtPct(row.sizePct, 1)} of your portfolio${row.stageFraction != null ? `; this stage is ${fmtPct(row.stageFraction * 100)} of the full plan` : ""}`)}
        ${entryFields(row)}${row.priceObservation ? field("Saved price touch", `${time(row.priceObservation)}; execution unknown.`) : ""}`))}</div>
      ${!arr(plans.rows).length ? empty("No planned orders with an open recorded entry deadline.") : ""}`) })}
    ${section({ title: "Price watches", hint: "Observations, never executions", body: part(data.watches, watches => html`
      <p class="text-meta live-context">Watch assessment as of ${time(watches.asOf)}. ${watches.note}</p>
      <p class="text-body">${watches.installationEnabled ? "Alert installation check: enabled with a verified schedule." : "Alert installation check: not enabled. Alerts are disabled, the alert brief is unavailable, or the schedule is missing, unverified or invalid. Every watch remains unarmed."}</p>
      ${watches.integrityOk === false ? banner("warn", "Saved watch coverage is incomplete", "Some journal records could not be verified. Only accepted saved decisions are shown.") : ""}
      <div class="live-grid">${arr(watches.rows).map(row => card(row, chip(row.armed ? "ok" : "warn", `Armed: ${row.armed ? "yes" : "no"}`), html`
        ${field("Agreement / gate", `${humanize(row.status)}. ${gateWords(row.gate)}`)}
        ${field("Actual firing condition", html`${condition(row)} ${!row.close ? "Requires a fresh regular-session exchange trade, an indicative SmartMid model midpoint, or an observed qualifying one-minute trade price. A candle spanning the band alone does not count." : `Closing prices use ${row.close.adjustment === "splits" ? "split-adjusted" : "unadjusted"} shares, with dividends unadjusted.`}`)}
        ${row.order ? field("Recorded order limit", `${humanize(row.order.side)} at ${price(row.order.price, row.order.currency)} per ${row.order.unit === "share" ? "share" : "option premium unit"}, through ${date(row.order.validUntil)}. This is a planned limit, not broker placement evidence.`) : ""}
        ${!row.close ? field("Deadline", date(row.fillBy)) : ""}
        ${row.entryNotBefore ? field("Not before", date(row.entryNotBefore)) : ""}
        ${row.entryCondition ? field("Extra entry condition", `${row.entryCondition} ${row.conditionConfirmed ? "Confirmed." : "Not confirmed. The alarm may report a price touch; execution remains gated."}`) : ""}
        ${field("Saved price evidence passes decision checks", `${row.observationEligible ? "Yes" : "No"}. ${gateWords(row.observationReason)} The installation check must also pass for an alarm. This is not a delivery receipt or fill.`)}
        ${row.live ? field("Saved exchange trade", `${price(row.live.price, "USD")} · ${time(row.live.at)}`) : ""}
        ${row.indicative ? field("Indicative SmartMid model midpoint", `${price(row.indicative.price, "USD")} · ${time(row.indicative.at)}; not an exchange trade.`) : ""}
        ${row.discovery ? field("Dated observation", `${price(row.discovery.price, row.close?.currency ?? "USD")} · ${time(row.discovery.at)}; ${row.discovery.basis === "dated_eod_not_trigger" ? "saved daily close" : "saved snapshot"}, not a trigger or fill.`) : ""}
        ${row.option ? field("Option scope", "Underlying condition only. No option premium touch or spread fill is inferred.") : ""}`))}</div>
      ${!arr(watches.rows).length ? empty("No open saved price watches.") : ""}`) })}
    </div><footer class="page-footer text-meta">Read-only · no order transmission · each reading keeps its own date.</footer>
  </div>`;
}

export async function renderLiveState(root) {
  root.innerHTML = String(html`<p class="text-meta">Reading saved desk state…</p>`);
  const response = await getPanel("/api/live-state");
  root.innerHTML = String(liveStatePage(response.data, response.meta));
}

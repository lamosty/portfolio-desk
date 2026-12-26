import type { account, whatsNew } from "../tools";
import type { Idea } from "../store";

type Account = Awaited<ReturnType<typeof account>>;
type Changes = Awaited<ReturnType<typeof whatsNew>>;
type Missing = { unavailable: boolean; reason: string };
const day = (value: string) => value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");

/** A display allowlist, not another watch gate or a broker reconciliation engine.
 * Never return decision/evidence identities, raw account rows or private note text. */
export function projectLiveState(acct: Account | Missing, changes: Changes | Missing, names: Record<string, string> = {}, now = Date.now(), installationEnabled = false) {
  // Cached SEC names describe the US route. A foreign holding with a colliding
  // ticker must not borrow that name merely because a US idea uses the symbol.
  const identity = (symbol: string, underlying?: string, currency?: string) => ({ symbol,
    name: currency && currency !== "USD" ? null : names[underlying ?? symbol] ?? null });
  const account = "unavailable" in acct ? acct : {
    asOf: day(acct.asOf), source: acct.source, markAsOf: day(acct.markAsOf), markBasis: acct.markBasis,
    note: acct.note ?? null, cashPct: acct.cashPct, investedPct: acct.investedPct,
    scope: "Only the configured or first broker account is covered. Other accounts and assets are not included.",
    holdings: acct.holdings.map(h => ({ ...identity(h.symbol, "option" in h ? h.option.underlying : undefined, h.currency), weightPct: h.weightPct,
      weightUnavailable: h.weightUnavailable ?? null, currency: h.currency, option: "option" in h ? h.option : null,
      markAsOf: day(h.markAsOf ?? acct.markAsOf), markBasis: h.markBasis ?? acct.markBasis })),
  };
  const resting = "unavailable" in acct ? { ...acct, coverage: "unknown", asOf: null, current: false, orders: [] } : {
    coverage: acct.restingOrders.coverage, asOf: "asOf" in acct.restingOrders ? acct.restingOrders.asOf : null,
    // This page is always a cache read, even if an in-process account memo was live.
    current: false, note: acct.restingOrders.note,
    reason: "reason" in acct.restingOrders ? acct.restingOrders.reason : null,
    orders: acct.restingOrders.orders.map(o => ({ ...identity(o.symbol, o.option?.underlying, o.currency),
      secType: o.secType, currency: o.currency, exchange: o.exchange, side: o.side, quantity: o.quantity,
      orderType: o.orderType, limit: o.limit, stop: o.stop, timeInForce: o.timeInForce, goodTill: o.goodTill,
      status: o.status, filledQuantity: o.filledQuantity, option: o.option ?? null,
      // Combination contract references are machine identities, not display labels.
      comboLegCount: o.comboLegs?.length ?? null })),
  };
  if ("unavailable" in changes) return { account, restingOrders: resting, plannedOrders: changes, watches: changes, ownerMode: changes };
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date(now));
  const terms = (i: Partial<Idea> & Pick<Idea, "symbol" | "action">) => ({ ...identity(i.symbol), action: i.action, structure: i.structure ?? null,
    option: !!i.legs?.length, expiry: i.expiry ?? null, sizePct: i.sizePctNav ?? null, stageFraction: i.stageFraction ?? null,
    entryMin: i.entryMin ?? null, entryMax: i.entryMax ?? null, entryNotBefore: i.entryNotBefore ?? null,
    entryCondition: i.entryCondition ?? null, conditionConfirmed: !!i.entryConditionConfirmedAt && !!i.entryConditionConfirmed,
    fillBy: [i.orderIntent?.validUntil, i.watchIdentity?.fillBy ?? i.fillBy, i.watchIdentity?.horizonEnd, i.expiry].filter((s): s is string => !!s).sort()[0] ?? null,
    order: i.orderIntent ? { side: i.orderIntent.side, price: i.orderIntent.price, currency: i.orderIntent.currency,
      unit: i.orderIntent.unit, validUntil: i.orderIntent.validUntil, state: i.orderIntent.state } : null });
  const plannedOrders = changes.openIdeas.ideas.flatMap(row => {
    const i = row.decision;
    // A wait verdict can mean waiting for these entry conditions. Only the
    // latest action, explicit withdrawal and lifetime decide whether it is open.
    if (!i || i.marketWatch || !/^(buy|add|sell|trim|exit|reduce|cut)\b/i.test(i.action)) return [];
    const fillBy = [i.orderIntent?.validUntil, i.watchIdentity?.fillBy ?? row.entry.fillBy ?? i.fillBy,
      i.watchIdentity?.horizonEnd, i.expiry].filter((s): s is string => !!s).sort()[0];
    if (i.orderIntent?.state === "withdrawn" || !fillBy || fillBy < today || row.horizon.ended || i.expiry && i.expiry < today) return [];
    if (!i.orderIntent && i.entryMin === undefined && i.entryMax === undefined) return [];
    // A historical touch in follow-through never cancels a planned order as filled.
    return [{ ...terms(i), fillBy, decisionAt: i.createdAt, priceObservation: row.entry.observedOn ?? null,
      agreement: i.watchIdentity?.consentStatus ?? "proposed" }];
  });
  const watches = { asOf: changes.priceWatch.asOf, installationEnabled, rows: changes.priceWatch.plans.map(p => ({ ...terms(p.decision),
    status: p.status, armed: installationEnabled && p.open && p.status === "agreed" && p.alarmExclusion === null,
    gate: p.alarmExclusion, conditionUnconfirmed: p.conditionUnconfirmed,
    conditionEligible: p.conditionEligible, observationEligible: p.alarmEligible,
    observationReason: p.exclusion,
    close: p.decision.marketWatch ? { levels: p.decision.marketWatch.levels, currency: p.decision.marketWatch.currency,
      adjustment: p.decision.marketWatch.adjustment, eventUntil: [p.decision.marketWatch.eventUntil,
        "watchIdentity" in p.decision ? p.decision.watchIdentity?.horizonEnd : "horizonEnd" in p.decision ? p.decision.horizonEnd : undefined].filter((s): s is string => !!s).sort()[0]!,
      deliveryBy: p.decision.marketWatch.deliveryBy ?? null } : null,
    live: p.live ? { price: p.live.price, at: p.live.at } : null,
    indicative: p.indicative ? { price: p.indicative.price, at: p.indicative.at } : null,
    discovery: p.discovery ? { price: p.discovery.price, at: p.discovery.at, basis: p.discovery.basis } : null,
  })), integrityOk: changes.priceWatch.integrity.length === 0,
    note: "Armed requires the existing alert installation check and the saved decision gates to pass. The installation check requires alerts to be enabled, the alert brief to be available and the schedule to be verified and valid. It does not establish that a process is running or that delivery works. An eligible price observation is never a broker fill." };
  return { account, restingOrders: resting, plannedOrders: { rows: plannedOrders }, watches,
    ownerMode: { mode: changes.ownerMode.mode, until: changes.ownerMode.until, timeZone: changes.ownerMode.timeZone,
      expired: changes.ownerMode.expired, recordedAt: changes.ownerMode.note?.createdAt ?? null } };
}

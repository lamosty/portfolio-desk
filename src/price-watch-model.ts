import { createHash } from "node:crypto";
import type { Idea } from "./store";
import type { Quote } from "./data/marketdata";
import type { Bar } from "./data/bars";
import { quoteSession, sessionClock, usRegularCloseMinute } from "./data/volume";
import { indicativeEvidence, minuteCoverage, type AlarmInterval } from "./calc/price-watch-evidence";
import { checkPageMetadata, inheritPageMetadata } from "./idea-page-metadata";

export type AgreementEvidence = { kind: "telegram" | "note"; reference: string; digest: string };
export type OwnerAgreement = { agreedAt: string; words: string; evidence: AgreementEvidence; quietInterruption?: true };
export type MarketWatch = { kind: "close_below"; levels: number[]; eventUntil: string; deliveryPolicy: "next_regular_close"; deliveryBy?: string; currency: "USD"; adjustment: "none" | "splits" };
export type WatchIdentity = { anchorId: string; anchorAt: string; generation: string; termsHash: string; fillBy?: string; horizonEnd: string;
  agreement?: OwnerAgreement & { identity: string }; retired: string[]; consentStatus?: "agreed" | "proposed" | "revoked" };
export type Decision = Idea & { ownerAgreement?: OwnerAgreement; revokeAgreement?: true; marketWatch?: MarketWatch; watchIdentity?: WatchIdentity; publicationId?: string };
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const date = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const instant = (value: string) => Number.isFinite(Date.parse(value));
const agreementAliases = (a: OwnerAgreement) => [digest(JSON.stringify([a.evidence.kind, a.evidence.reference])), digest(JSON.stringify([a.agreedAt, a.words.normalize("NFKC").trim().replace(/\s+/g, " ")]))];
export const plusDays = (day: string, n: number) => new Date(Date.parse(day + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
export function sessionInstant(day: string, minute: number): number {
  // Resolve a wall clock against the calendar's timezone, including DST.
  let at = Date.parse(day + "T12:00:00Z");
  for (let i = 0; i < 3; i++) {
    const local = sessionClock(new Date(at).toISOString());
    const delta = (Date.parse(day) - Date.parse(local.date)) / 864e5 * 1440 + minute - local.minute;
    at += delta * 60_000;
  }
  return at;
}
export function nextSession(day: string): string | undefined {
  for (let n = 1; n <= 10; n++) { const d = plusDays(day, n); if (usRegularCloseMinute(d) !== undefined) return d; }
}
export const isConditional = (i: Decision) => !!i.marketWatch || i.entryMin !== undefined || i.entryMax !== undefined;
export function economicTerms(i: Decision, anchorAt: string) {
  const anchor = sessionClock(anchorAt).date;
  const horizonEnd = plusDays(anchor, i.horizonDays);
  const fillBy = isConditional(i) && !i.marketWatch ? i.fillBy ?? plusDays(anchor, 10) : undefined;
  const keys = ["symbol", "action", "direction", "structure", "bucket", "sizePctNav", "entryMin", "entryMax", "exitPrice", "invalidation", "entryNotBefore", "entryCondition", "expiry", "legs", "contracts", "marketWatch"] as const;
  return { ...Object.fromEntries(keys.map(k => [k, i[k] ?? null])), fillBy: fillBy ?? null, horizonEnd,
    ...(i.exitBasis !== undefined ? { exitBasis: i.exitBasis } : {}),
    ...(i.exitUntil !== undefined ? { exitUntil: i.exitUntil } : {}),
    ...(i.stageFraction != null ? { stageFraction: i.stageFraction } : {}),
    ...(i.orderIntent != null ? { orderIntent: { kind: i.orderIntent.kind, side: i.orderIntent.side, price: i.orderIntent.price,
      currency: i.orderIntent.currency, unit: i.orderIntent.unit, validUntil: i.orderIntent.validUntil, state: i.orderIntent.state,
      ...(i.orderIntent.quantity !== undefined ? { quantity: i.orderIntent.quantity } : {}),
      ...(i.orderIntent.placeAfter !== undefined ? { placeAfter: i.orderIntent.placeAfter } : {}) } } : {}) };
}

/** Preserve the original consent binding only for an unchanged explicit limit.
 * Reference quote repricing is not a new order; structural/risk changes still retire it. */
function boundedReferenceReprice(i: Decision, previous: Decision, anchorAt: string) {
  const order=previous.orderIntent, legs=i.legs, oldLegs=previous.legs;
  if(!Number.isSafeInteger(i.contracts)||i.contracts!<1||i.contracts!>100||!Number.isFinite(i.sizePctNav)||i.sizePctNav!<=0||i.sizePctNav!>100||!order||order.state!=="open"||order.unit!=="option_premium_unit"||!legs||!oldLegs||legs.length!==1||oldLegs.length!==1||!previous.watchIdentity?.agreement)return false;
  const refs=new Set(["price","priceSource","dataSource","fieldSources","fieldTimes","quotedAt","priceBasis","priceQuality"]);
  const shape=(rows:NonNullable<Decision["legs"]>)=>rows.map(l=>Object.fromEntries(Object.entries(l).filter(([key])=>!refs.has(key))));
  if([...legs,...oldLegs].some(l=>!["buy","sell"].includes(l.action)||!["call","put"].includes(l.right)||!Number.isFinite(l.strike)||l.strike<=0||!Number.isFinite(l.strike*100*i.contracts!)))return false;
  if(JSON.stringify(shape(legs))!==JSON.stringify(shape(oldLegs)))return false;
  const canonical=(d:Decision)=>economicTerms({...d,legs:previous.legs},anchorAt);
  if(JSON.stringify(canonical(i))!==JSON.stringify(canonical(previous)))return false;
  if(JSON.stringify(legs)===JSON.stringify(oldLegs))return true;
  const leg=legs[0]!,at=Date.parse(leg.quotedAt??""),logged=Date.parse(i.createdAt);
  return Number.isFinite(leg.price)&&leg.price>0&&Number.isFinite(leg.price*100*i.contracts!)&&leg.priceSource==="quote"&&["ibkr","marketdata"].includes(leg.dataSource??"")
    && ["bid","ask","mid"].includes(leg.priceBasis??"")&&["valid","executable","mid-only"].includes(leg.priceQuality??i.priceQuality??"")
    && sessionClock(i.createdAt).date<=order.validUntil&&Number.isFinite(at)&&at>Date.parse(oldLegs[0]!.quotedAt??previous.createdAt)&&at<=logged&&logged-at<=300000
    && (order.side==="buy"?leg.price<=order.price:leg.price>=order.price);
}
function checkTerms(i: Decision) {
  if (!instant(i.createdAt) || !Number.isInteger(i.horizonDays) || i.horizonDays < 1 || i.horizonDays > 1500) throw new Error("Invalid decision anchor or horizon.");
  for (const n of [i.entryMin, i.entryMax]) if (n !== undefined && (!Number.isFinite(n) || n <= 0)) throw new Error("Invalid entry bound.");
  if (i.entryMin !== undefined && i.entryMax !== undefined && i.entryMin > i.entryMax) throw new Error("Invalid entry band.");
  if (i.exitBasis !== undefined && !["touch", "close"].includes(i.exitBasis)) throw new Error("Invalid exit basis.");
  for (const d of [i.fillBy, i.entryNotBefore, i.expiry, i.exitUntil]) if (d && !date(d)) throw new Error("Invalid decision date.");
  if (i.marketWatch) {
    const w = i.marketWatch;
    if (i.action !== "market_watch" || w.kind !== "close_below" || w.currency !== "USD" || !["none", "splits"].includes(w.adjustment) || w.deliveryPolicy !== "next_regular_close"
      || !date(w.eventUntil) || w.deliveryBy && !instant(w.deliveryBy) || !w.levels.length || w.levels.length > 10
      || w.levels.some((n, j) => !Number.isFinite(n) || n <= 0 || j > 0 && n >= w.levels[j - 1]!)) throw new Error("Invalid market closing watch.");
  }
}

/** Only the journal writer supplies verifyEvidence. Replay uses already-validated records. */
export function normalizeDecision(i: Decision, previous: Decision | undefined, verifyEvidence?: (a: OwnerAgreement) => void): Decision {
  i = inheritPageMetadata(i, previous);
  if (!isConditional(i) && !previous?.watchIdentity && !i.ownerAgreement && !i.revokeAgreement && i.stageFraction === undefined && i.orderIntent === undefined && i.ownerResponse === undefined && i.discussions === undefined) return { ...i, watchIdentity: undefined };
  checkTerms(i);
  const old = previous?.watchIdentity;
  const initialAnchor = old?.anchorAt ?? previous?.createdAt ?? i.createdAt;
  const terms = economicTerms(i, initialAnchor);
  const changed = !!old && digest(JSON.stringify(terms)) !== old.termsHash && !(previous && boundedReferenceReprice(i,previous,initialAnchor));
  const anchorAt = changed ? i.createdAt : initialAnchor;
  const resolved = economicTerms(i, anchorAt);
  const termsHash = old && !changed ? old.termsHash : digest(JSON.stringify(resolved));
  checkPageMetadata(i, { from: sessionClock(anchorAt).date, through: [resolved.horizonEnd, resolved.fillBy, i.expiry].filter((s): s is string => !!s).sort()[0]! });
  if (i.ownerResponse) {
    const r = i.ownerResponse, previousResponse = previous?.ownerResponse;
    const inherited = previousResponse && JSON.stringify(previousResponse) === JSON.stringify(r);
    if (previousResponse && !changed && previousResponse.termsHash === termsHash && !inherited)
      throw new Error("An answered unchanged proposal cannot be reopened or replace its response.");
    if (!inherited && (r.termsHash !== termsHash || Date.parse(r.at) < Date.parse(anchorAt) || Date.parse(r.at) > Date.parse(i.createdAt)))
      throw new Error("Owner response must witness the current intent and genuine response time.");
    if (!inherited) verifyEvidence?.({ agreedAt: r.at, words: r.words, evidence: r.evidence });
  }
  const retired = new Set(old?.retired ?? []);
  if ((changed || i.revokeAgreement || /^(cancel|withdraw)\b/.test(i.action)) && old?.agreement) { retired.add(old.agreement.identity); for (const alias of agreementAliases(old.agreement)) retired.add(alias); }
  let agreement = changed || i.revokeAgreement || /^(cancel|withdraw)\b/.test(i.action) ? undefined : old?.agreement;
  if (i.ownerAgreement) {
    const a = i.ownerAgreement;
    if (!previous || changed || i.revokeAgreement || !isConditional(i) || !instant(a.agreedAt) || Date.parse(a.agreedAt) < Date.parse(initialAnchor)
      || Date.parse(a.agreedAt) > Date.parse(i.createdAt) || !a.words.trim() || a.words.length > 2000 || !/^[a-f0-9]{64}$/.test(a.evidence.digest)) throw new Error("Agreement must preserve the current decision and name valid owner evidence.");
    const identity = digest(JSON.stringify([a.evidence.kind, a.evidence.reference, a.evidence.digest]));
    if (retired.has(identity) || agreementAliases(a).some(k => retired.has(k)) || agreement && (agreement.identity !== identity || agreement.agreedAt !== a.agreedAt || agreement.words !== a.words || agreement.quietInterruption !== a.quietInterruption)) throw new Error("Agreement evidence is retired or replaces active consent without revocation.");
    verifyEvidence?.(a);
    agreement = { ...a, identity };
  }
  const watchIdentity: WatchIdentity = { anchorId: changed ? i.id : old?.anchorId ?? previous?.id ?? i.id, anchorAt, generation: changed ? i.id : old?.generation ?? previous?.id ?? i.id,
    termsHash, horizonEnd: resolved.horizonEnd, ...(resolved.fillBy ? { fillBy: resolved.fillBy } : {}), retired: [...retired], ...(agreement ? { agreement } : {}),
    consentStatus: agreement ? "agreed" : i.revokeAgreement || /^(cancel|withdraw)\b/.test(i.action) ? "revoked" : changed ? "proposed" : old?.consentStatus ?? "proposed" };
  return { ...i, watchIdentity };
}

export function latestDecisions(ideas: Decision[]): Decision[] {
  const heads = new Map<string, Decision>(), ids = new Map<string, Decision>();
  for (const i of ideas) {
    const old = i.amends ? ids.get(i.amends) : undefined;
    const root = old?.rootId ?? old?.id ?? i.rootId ?? i.id;
    // Historical records are readable; never import a legacy supplied approval.
    let current = { ...i, ...(old ? { rootId: root } : {}) };
    if (!i.watchIdentity && Number.isFinite(Date.parse(i.createdAt)) && Number.isFinite(i.horizonDays)) {
      try { current = normalizeDecision({ ...current, ownerAgreement: undefined }, heads.get(root)); } catch { /* Explicit missing anchor below. */ }
    }
    heads.set(root, current); ids.set(i.id, current);
  }
  return [...heads.values()];
}

export function tradeEvidence(q: Quote | undefined, now: number, after = 0): { price: number; at: string } | { reason: string } {
  if (!q || q.source !== "ibkr" || q.marketDataType !== 1 || q.fieldSources?.last !== "ibkr" || !q.lastTradeAt || q.fieldTimes?.last !== q.lastTradeAt) return { reason: "missing_live_trade_provenance" };
  const at = Date.parse(q.lastTradeAt);
  if (!Number.isFinite(q.last) || q.last! <= 0 || !Number.isFinite(at) || !Number.isFinite(after) || at <= after || at > now || now - at > 300_000) return { reason: "trade_clock_or_price_ineligible" };
  if (quoteSession(q.lastTradeAt) !== "regular" || quoteSession(new Date(now).toISOString()) !== "regular" || sessionClock(q.lastTradeAt).date !== sessionClock(new Date(now).toISOString()).date) return { reason: "outside_same_regular_session" };
  return { price: q.last!, at: q.lastTradeAt };
}
export function bandDistance(i: Decision, price: number): number | null {
  if (!Number.isFinite(price) || price <= 0 || i.entryMin === undefined && i.entryMax === undefined) return null;
  const edge = i.entryMin !== undefined && price < i.entryMin ? i.entryMin : i.entryMax !== undefined && price > i.entryMax ? i.entryMax : price;
  return Math.abs(edge / price - 1) * 100;
}
export function gateReason(i: Decision, now: number, mode = "normal", alarm = false): string | undefined {
  const w = i.watchIdentity;
  if (!w) return "unknown_economic_anchor";
  if (!w.agreement) return w.retired.length ? "retired_agreement" : "proposed";
  if (mode === "quiet" && !/^(sell|trim|exit|reduce|cut)\b/.test(i.action) && !w.agreement.quietInterruption) return "quiet_mode";
  if (!alarm && i.entryCondition && (!i.entryConditionConfirmed || !i.entryConditionConfirmedAt || !instant(i.entryConditionConfirmedAt))) return "unconfirmed_condition";
  const day = sessionClock(new Date(now).toISOString()).date;
  if(alarm&&i.orderIntent&&(i.orderIntent.state!=="open"||day>i.orderIntent.validUntil))return "order_limit_closed";
  if (i.entryNotBefore && day < i.entryNotBefore) return "before_entry_date";
  if (!i.marketWatch && day > [w.fillBy, w.horizonEnd, i.expiry].filter((s): s is string => !!s).sort()[0]!) return "expired_entry";
}
export function afterInstant(i: Decision) { return Math.max(Date.parse(i.watchIdentity?.anchorAt ?? i.createdAt), Date.parse(i.watchIdentity?.agreement?.agreedAt ?? i.createdAt), i.entryConditionConfirmedAt ? Date.parse(i.entryConditionConfirmedAt) : 0); }
export type TriggerPacket = { key: string; rootId: string; headId: string; generation: string; agreementIdentity: string; kind: "trade" | "close" | "indicative" | "interval"; level?: number; observation?: Quote; interval?: AlarmInterval; close?: Bar; conditionUnconfirmed?: boolean; evidenceBasis?: string; priceScope?: "share" | "underlying";
  observedAt: string; price: number; expiresAt: string; decision: Decision; pollId: string; publicationId: string };
export function triggerKey(i: Decision, kind: TriggerPacket["kind"], level?: number) { return digest(JSON.stringify([i.rootId ?? i.id, i.watchIdentity?.generation, i.watchIdentity?.agreement?.identity, kind, level ?? null])); }
export function tradePacket(i: Decision, q: Quote | undefined, now: number, pollId: string, publicationId: string, mode = "normal", alarm=false): (TriggerPacket & {kind:"trade"}) | undefined {
  if (i.marketWatch || gateReason(i, now, mode,alarm)) return;
  const e = tradeEvidence(q, now, alarm ? alarmAfterInstant(i) : afterInstant(i));
  if ("reason" in e || bandDistance(i, e.price) !== 0 || q?.symbol !== i.symbol) return;
  const day = sessionClock(e.at).date, end = usRegularCloseMinute(day);
  if (end === undefined) return;
  const expiresAt = Math.min(Date.parse(e.at) + 300_000, sessionInstant(day, end));
  if (now >= expiresAt) return;
  return { key: triggerKey(i, "trade"), rootId: i.rootId ?? i.id, headId: i.id, generation: i.watchIdentity!.generation, agreementIdentity: i.watchIdentity!.agreement!.identity, kind: "trade", observedAt: e.at, price: e.price,
    expiresAt: new Date(expiresAt).toISOString(), decision: i, pollId, publicationId, priceScope:i.legs?.length?"underlying":"share",conditionUnconfirmed: unconfirmed(i), evidenceBasis:"exchange_trade" };
}
export function closePackets(i: Decision, rows: Bar[], now: number, pollId: string, publicationId: string, mode = "normal", alarm=false): (TriggerPacket & {kind:"close"})[] {
  if (!i.marketWatch || gateReason(i, now, mode,alarm)) return [];
  const w = i.marketWatch;
  const today = sessionClock(new Date(now).toISOString()).date;
  const eligible = rows.filter(b => {
    const end = usRegularCloseMinute(b.date), at = end === undefined ? NaN : sessionInstant(b.date, end);
    const p = b.provenance;
    return !rows.some(other => other.date === b.date && (other.complete === false || other.close !== b.close)) && b.date <= today && b.date <= w.eventUntil && b.date <= i.watchIdentity!.horizonEnd && (!i.entryNotBefore || b.date >= i.entryNotBefore) && b.complete === true && Number.isFinite(b.close) && b.close > 0 && p?.session === "regular"
      && p.calendar === undefined && ["ibkr", "marketdata", "marketdata.app", "ibkr-tws-historical-bars", "marketdata-app"].includes(p.source) && p.currency === w.currency
      && (p.adjustment === w.adjustment || w.adjustment === "none" && p.adjustment === "unadjusted price; dividends unadjusted" || w.adjustment === "splits" && p.adjustment === "split-adjusted price; dividends unadjusted")
      && p.fetchedAt && Date.parse(p.fetchedAt) >= at && Date.parse(p.fetchedAt) <= now && at > (alarm?alarmAfterInstant(i):afterInstant(i)) && now > at;
  }).sort((a, b) => b.date.localeCompare(a.date));
  const out: (TriggerPacket & {kind:"close"})[] = [];
  for (const b of eligible) {
    const next = nextSession(b.date), close = next ? usRegularCloseMinute(next) : undefined;
    if (!next || close === undefined) continue;
    const expiry = Math.min(sessionInstant(next, close), w.deliveryBy ? Date.parse(w.deliveryBy) : Infinity);
    const sameDayPostClose=today===b.date && now>sessionInstant(b.date,usRegularCloseMinute(b.date)!) && now<=sessionInstant(b.date,usRegularCloseMinute(b.date)!)+60*60000;
    if (now >= expiry || !sameDayPostClose && (quoteSession(new Date(now).toISOString()) !== "regular" || today !== next && today !== b.date)) continue;
    for (const level of w.levels) if (b.close < level && !out.some(p => p.level === level)) out.push({ key: triggerKey(i, "close", level), rootId: i.rootId ?? i.id, headId: i.id,
      generation: i.watchIdentity!.generation, agreementIdentity: i.watchIdentity!.agreement!.identity, kind: "close", level, observedAt: new Date(sessionInstant(b.date, usRegularCloseMinute(b.date)!)).toISOString(), price: b.close,
      expiresAt: new Date(expiry).toISOString(), decision: i, pollId, publicationId, close:b, evidenceBasis:"completed_regular_close",conditionUnconfirmed:unconfirmed(i) });
  }
  return out;
}

export function indicativePacket(i:Decision,q:Quote|undefined,now:number,pollId:string,publicationId:string,mode="normal"):TriggerPacket|undefined {
  if(i.marketWatch||gateReason(i,now,mode,true)||q?.symbol!==i.symbol)return;
  const e=indicativeEvidence(q,now,alarmAfterInstant(i));if(!e||bandDistance(i,e.price)!==0)return;
  const end=usRegularCloseMinute(sessionClock(e.at).date);if(end===undefined)return;
  const expiresAt=Math.min(Date.parse(e.at)+300000,sessionInstant(sessionClock(e.at).date,end));if(now>=expiresAt)return;
  return {key:triggerKey(i,"trade"),rootId:i.rootId??i.id,headId:i.id,generation:i.watchIdentity!.generation,agreementIdentity:i.watchIdentity!.agreement!.identity,kind:"indicative",observedAt:e.at,price:e.price,expiresAt:new Date(expiresAt).toISOString(),decision:i,pollId,publicationId,observation:q,priceScope:i.legs?.length?"underlying":"share",conditionUnconfirmed:unconfirmed(i),evidenceBasis:e.basis};
}
const unconfirmed=(i:Decision)=>!!i.entryCondition&&(!i.entryConditionConfirmed||!i.entryConditionConfirmedAt||!instant(i.entryConditionConfirmedAt));
export function alarmAfterInstant(i:Decision){return Math.max(Date.parse(i.watchIdentity?.anchorAt??i.createdAt),Date.parse(i.watchIdentity?.agreement?.agreedAt??i.createdAt));}
export function intervalPacket(i:Decision,e:AlarmInterval|undefined,now:number,pollId:string,publicationId:string,mode="normal"):TriggerPacket|undefined {
  if(!e||e.symbol!==i.symbol||i.marketWatch||gateReason(i,now,mode,true))return;
  const c=minuteCoverage(e,now);if(!c)return;
  const after=alarmAfterInstant(i),day=sessionClock(new Date(now).toISOString()).date;
  const eligible=c.bars.filter(b=>Date.parse(b.time)>after&&sessionClock(b.time).date===day);
  // OHLC values are observed trade prices. Never infer that a gap between low
  // and high traded every intervening price, or that option premiums touched.
  for(const b of eligible){
    const p=[b.open,b.high,b.low,b.close].find(p=>p!==undefined&&bandDistance(i,p)===0);if(p===undefined)continue;
    const close=usRegularCloseMinute(day);if(close===undefined)continue;
    const expiry=Math.min(now+300000,sessionInstant(day,close)+60*60000);if(now>=expiry)continue;
    return {key:triggerKey(i,"trade"),rootId:i.rootId??i.id,headId:i.id,generation:i.watchIdentity!.generation,agreementIdentity:i.watchIdentity!.agreement!.identity,kind:"interval",observedAt:b.time,price:p,expiresAt:new Date(expiry).toISOString(),decision:i,pollId,publicationId,interval:e,priceScope:i.legs?.length?"underlying":"share",conditionUnconfirmed:unconfirmed(i),evidenceBasis:e.source==="marketdata"?"delayed_settled_trade_minute":"settled_trade_minute"};
  }
}

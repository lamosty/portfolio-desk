import { deskTimeZone, config } from "./config";
import { readJournal } from "./idea-journal";
import { bandDistance, closePackets, gateReason, latestDecisions, isConditional, nextSession, tradeEvidence, tradePacket, type Decision } from "./price-watch-model";
import { indicativeEvidence,minuteCoverage,type AlarmInterval } from "./calc/price-watch-evidence";
import { sessionClock } from "./data/volume";
import { cachedQuote } from "./data/marketdata";
import type { Quote } from "./data/marketdata";
import { bars } from "./data/bars";
import type { Bar } from "./data/bars";
import { readNotes } from "./store";
import { readPriceDeliveryProjection } from "./price-delivery";

export function ownerModeState(root = config().dataDir, now = Date.now()) {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(now));
  const note = readNotes(root).filter(n => /^Owner mode: (quiet|normal|active) until \d{4}-\d{2}-\d{2}$/.test(n.title)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.file.localeCompare(b.file)).at(-1);
  const m = note?.title.match(/^Owner mode: (quiet|normal|active) until (\d{4}-\d{2}-\d{2})$/);
  return { mode: m && m[2]! >= day ? m[1]! : "normal", expired: !!m && m[1] !== "normal" && m[2]! < day };
}
export function currentOwnerMode(root = config().dataDir, now = Date.now()) {
  return ownerModeState(root, now).mode;
}
export function projectPriceWatch(ideas: Decision[], observations: Record<string, Quote | undefined>, now: number, mode = "normal", closes: Record<string, Bar | undefined> = {}) {
  return latestDecisions(ideas).filter(i => isConditional(i) || i.watchIdentity?.retired.length).map(i => {
    const quote = observations[i.symbol], evidence = tradeEvidence(quote, now), gate = gateReason(i, now, mode);
    const indicative=indicativeEvidence(quote,now);
    const live = "reason" in evidence ? null : { ...evidence, source: "ibkr", marketDataType: 1, basis: "exchange_trade" };
    const discoveryPrice = quote?.last;
    const close = closes[i.symbol], snapshotAt = quote?.updated ?? quote?.receivedAt;
    const day = sessionClock(new Date(now).toISOString()).date, w = i.watchIdentity;
    const status = w?.agreement ? "agreed" : w?.consentStatus ?? "proposed";
    const open = status !== "revoked" && (!w || (i.marketWatch ? day <= (nextSession(i.marketWatch.eventUntil) ?? i.marketWatch.eventUntil) : day <= [w.fillBy, w.horizonEnd, i.expiry].filter((s): s is string => !!s).sort()[0]!));
    const alarmEligible = i.marketWatch ? closePackets(i, close ? [close] : [], now, "view", "view", mode).length > 0 : !!tradePacket(i, quote, now, "view", "view", mode,true) || !!indicative && bandDistance(i,indicative.price)===0 && !gateReason(i,now,mode,true);
    const conditionEligible=!gate&&(i.marketWatch?closePackets(i,close?[close]:[],now,"view","view",mode).length>0:!!tradePacket(i,quote,now,"view","view",mode));
    const discovery = discoveryPrice && snapshotAt && Number.isFinite(Date.parse(snapshotAt)) && Date.parse(snapshotAt) <= now
      ? { price: discoveryPrice, at: snapshotAt, distancePct: bandDistance(i, discoveryPrice), basis: "dated_snapshot_not_trigger" }
      : close && close.complete !== false && Number.isFinite(close.close) && close.close > 0 && close.date <= new Date(now).toISOString().slice(0, 10)
        ? { price: close.close, at: close.date, distancePct: bandDistance(i, close.close), basis: "dated_eod_not_trigger" } : null;
    return { decision: i, rootId: i.rootId ?? i.id, status, open, conditionEligible,alarmEligible,alarmExclusion:gateReason(i,now,mode,true)??null,conditionUnconfirmed:gate==="unconfirmed_condition",indicative:indicative??null,
      evidenceAt: i.watchIdentity?.agreement?.agreedAt ?? null, live, liveDistancePct: live ? bandDistance(i, live.price) : null,
      discovery, proposedNear: open && status === "proposed" && discovery?.distancePct !== null && discovery?.distancePct !== undefined && discovery.distancePct <= 3,
      exclusion: gate ?? (i.marketWatch && close?.provenance?.calendar !== undefined ? "unverified_venue_calendar" : "reason" in evidence ? evidence.reason : null) };
  }).sort((a, b) => (a.liveDistancePct ?? Infinity) - (b.liveDistancePct ?? Infinity) || a.rootId.localeCompare(b.rootId));
}
export function savedPriceWatch(root = config().dataDir, now = Date.now(), limit?: number) {
  const journal = readJournal(root), observations: Record<string, Quote | undefined> = {};
  // Receipt snapshots are runner-owned; ordinary cached quotes can be newer.
  for (const r of journal.receipts) if (r.journalKind === "poll_result" && Array.isArray(r.quotes)) for (const q of r.quotes as Quote[]) observations[q.symbol] = q;
  for (const i of latestDecisions(journal.ideas)) {
    const q = cachedQuote(i.symbol, root);
    if (q && !(observations[i.symbol] && indicativeEvidence(observations[i.symbol],now) && "reason" in tradeEvidence(q,now)) && (!observations[i.symbol] || Date.parse(q.receivedAt ?? q.updated ?? "") > Date.parse(observations[i.symbol]?.receivedAt ?? observations[i.symbol]?.updated ?? ""))) observations[i.symbol] = q;
  }
  const closes = root === config().dataDir ? Object.fromEntries(journal.ideas.map(i => [i.symbol, bars(i.symbol).at(-1)])) : {};
  const view = projectPriceWatch(journal.ideas, observations, now, currentOwnerMode(root, now), closes);
  const open = view.filter(p => p.open);
  const delivery = readPriceDeliveryProjection(journal, now);
  return { asOf: new Date(now).toISOString(), plans: limit === undefined ? open : open.slice(0, limit), total: open.length, closed: view.filter(p => !p.open).map(p => ({ rootId: p.rootId, status: p.status, deadline: p.decision.watchIdentity?.fillBy ?? p.decision.marketWatch?.eventUntil })), integrity: journal.integrity,
    delivery: delivery.rows.map(r => ({ packetKey: r.packet.key, incidentId: r.incidentId, symbol: r.packet.decision.symbol, level: r.packet.level, price: r.packet.price, observedAt: r.packet.observedAt, expiresAt: r.packet.expiresAt, state: r.state, reason: r.reason, incident: r.incident, attempts: r.attempts.length, retryAt: r.retryAt === undefined ? undefined : new Date(r.retryAt).toISOString(), bookkeepingPending: r.bookkeepingPending })),
    deliveryErrors: delivery.errors,
    intervalCoverage:journal.receipts.filter(r=>r.journalKind==="poll_result"&&Array.isArray(r.intervals)).slice(-1).flatMap(r=>(r.intervals as AlarmInterval[]).map(e=>({symbol:e.symbol,...minuteCoverage(e,Date.parse(e.observedAt))}))),
    receipts: journal.receipts.filter(r => ["poll_claim", "poll_result", "enqueue", "preparation", "delivery_claim", "terminal"].includes(r.journalKind)).slice(-50).map(r => ({ kind: r.journalKind, id: r.id, at: r.at, pollId: r.pollId, occurrenceAt: r.occurrenceAt, outcome: r.outcome, keys: r.keys, packetKey: (r.packet as { key?: string } | undefined)?.key })), activation: "requires_explicit_enable_and_verified_installation_cadence" };
}
export function refreshSymbols(ideas: Decision[], quotes: Record<string, Quote | undefined>, now: number, max: number) {
  const rows = projectPriceWatch(ideas, quotes, now).filter(r => r.open && isConditional(r.decision));
  rows.sort((a, b) => Number(b.status === "agreed") - Number(a.status === "agreed") || (a.liveDistancePct ?? a.discovery?.distancePct ?? Infinity) - (b.liveDistancePct ?? b.discovery?.distancePct ?? Infinity) || a.rootId.localeCompare(b.rootId));
  const symbols = [...new Set(rows.map(r => r.decision.symbol))];
  return { symbols: symbols.slice(0, Math.max(0, Math.min(50, max))), skipped: symbols.slice(Math.max(0, Math.min(50, max))) };
}

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { verifyOwnerEvidence } from "./idea-journal";
import { localDay, capitalRequired, conditionsHold, limitPrice, regularSession, usableQuote, type OrderPolicy, type OrderQuote, type OrderTerms } from "./orders-model";
import { OrderStore, type Attempt, type OrderConsent } from "./orders-store";

export type BrokerOrder = { ref: string; orderId: number; status: "open" | "cancelled" | "filled" | "rejected"; filled: number; quantity: number; price: number; symbol?: string; secType?: string; side?: string };
export type BrokerFill = { id: string; ref: string; quantity: number };
export type BrokerBook = { paper: boolean; reconciled?: boolean; navUsd: number; orders: BrokerOrder[]; fills: BrokerFill[]; stockShares: Record<string, number> };
export interface OrderBroker {
  snapshot(): Promise<BrokerBook>;
  quotes(terms: OrderTerms): Promise<{ underlying: OrderQuote; instrument: OrderQuote }>;
  nextOrderId(): number;
  place(attempt: Attempt, terms: OrderTerms, guard: () => void): Promise<void>;
  modify(attempt: Attempt, terms: OrderTerms, guard: () => void): Promise<void>;
  cancel(order: Pick<BrokerOrder, "orderId" | "ref">): Promise<void>;
}
export class BrokerRejection extends Error { constructor(readonly code: number) { super(`IBKR refused the paper order (code ${code}).`); } }
export function ordersStopped(store: OrderStore) {
  try {
    lstatSync(join(store.root, "orders.stop"));
    if (store.getSetting("stopped") !== "yes") store.setSetting("stopped", "yes");
    return true;
  }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return true; }
  return store.getSetting("stopped") === "yes";
}
export function brokerUnavailable(store: OrderStore) {
  store.transaction(() => {
    if (store.getSetting("brokerDown") !== "yes") store.notice("Paper broker disconnected or unavailable. No orders will be placed. Open orders may remain at IBKR until their expiry; check the paper gateway if cancellation is needed.");
    store.setSetting("brokerDown", "yes");
  });
}
function retire(store: OrderStore, c: OrderConsent, reason: string) {
  if (c.state === "retired" || c.state === "filled") return;
  c.state = "retired"; store.save(c); store.notice(`Paper order retired: ${c.terms.instrument.symbol}. ${reason}`);
}
function confirmedFill(c: OrderConsent, a: Attempt, book: BrokerBook) {
  const orders = book.orders.filter(o => o.ref === a.ref);
  if (orders.length > 1 || orders.some(o => o.orderId !== a.orderId || o.quantity !== a.quantity)) throw new Error("Order reconciliation mismatch.");
  const executions = [...new Map(book.fills.filter(f => f.ref === a.ref).map(f => [f.id, f])).values()];
  const filled = Math.max(a.filled, ...orders.map(o => o.filled), executions.reduce((sum, f) => sum + f.quantity, 0));
  if (!Number.isSafeInteger(filled) || filled < 0 || filled > a.quantity || c.attempts.reduce((sum, other) => sum + (other === a ? filled : other.filled), 0) > c.terms.quantity) throw new Error("Order fills do not reconcile.");
  return filled;
}
/** One bounded invocation; the CLI holds a kernel flock across all broker I/O. No LLM participates. */
export async function runOrders(store: OrderStore, broker: OrderBroker, policy: OrderPolicy, now = Date.now) {
  const all = store.all();
  // No account or quote polling when there is neither an armed consent nor unresolved work.
  if (!all.some(c => c.state === "armed" || c.attempts.some(a => ["claimed", "open", "cancelling"].includes(a.state))) && !ordersStopped(store)) return;
  let book: BrokerBook;
  try { book = await broker.snapshot(); }
  catch { brokerUnavailable(store); return; }
  if (!book.paper) { store.notice("Live orders are refused. The connected broker is not the configured paper account."); return; }
  store.setSetting("brokerDown", "no");
  // A successful open-order download is enough to stop risk even when the separate
  // executions/completed-order read failed. It is never enough to start another attempt.
  if (book.reconciled === false) {
    if (store.getSetting("reconciliationUnavailable") !== "yes") store.notice("Paper fill reconciliation is unavailable. No new orders will be sent; cancelling open desk orders until fills can be checked.");
    store.setSetting("reconciliationUnavailable", "yes");
    for (const o of book.orders.filter(o => o.status === "open" && o.ref.startsWith("oml-desk:"))) {
      try { await broker.cancel(o); } catch { brokerUnavailable(store); }
    }
    return;
  }
  store.setSetting("reconciliationUnavailable", "no");
  const availableShares = { ...book.stockShares };
  for (const o of book.orders) if (o.status === "open" && o.secType === "STK" && o.side === "SELL" && o.symbol)
    availableShares[o.symbol] = (availableShares[o.symbol] ?? 0) - Math.max(0, o.quantity - o.filled);
  // Absence from a broker download is not proof that a crashed send was rejected.
  // Its share reservation survives process death just like its transmission claim.
  for (const c of all) if (c.terms.instrument.kind === "stock" && c.terms.side === "SELL") for (const a of c.attempts)
    if (["claimed", "open", "cancelling"].includes(a.state) && !book.orders.some(o => o.ref === a.ref))
      availableShares[c.terms.instrument.symbol] = (availableShares[c.terms.instrument.symbol] ?? 0) - Math.max(0, a.quantity - a.filled);
  const cancellations = new Set<string>();
  const cancel = async (o: Pick<BrokerOrder, "orderId" | "ref">, c?: OrderConsent, a?: Attempt, reason = "Orders stopped.") => {
    if (cancellations.has(o.ref)) return;
    cancellations.add(o.ref);
    if (c && a) { a.state = "cancelling"; a.reason = reason; store.save(c); }
    // Cancel is idempotent; an uncertain cancellation is reconciled on the next invocation.
    try { await broker.cancel(o); }
    catch {
      const key = `cancelUnconfirmed:${o.ref}`;
      if (store.getSetting(key) !== "yes") store.notice(`Paper cancellation unconfirmed. ${reason} Check open desk orders in the paper gateway.`);
      store.setSetting(key, "yes");
    }
  };
  const stopSweep = async () => {
    if (!ordersStopped(store) && policy.enabled) return;
    // Include sends made after the opening broker snapshot, even when their
    // acknowledgement was lost. Cancellation does not authorize another attempt.
    for (const c of store.all()) for (const a of c.attempts.filter(a => ["claimed", "open", "cancelling"].includes(a.state))) await cancel(a, c, a);
    for (const o of book.orders.filter(o => o.status === "open" && o.ref.startsWith("oml-desk:"))) await cancel(o);
  };
  for (const c of all) {
    try {
    const t = c.terms, session = regularSession(now());
    for (const a of c.attempts) {
      const matched = book.orders.find(o => o.ref === a.ref);
      a.filled = confirmedFill(c, a, book);
      if (matched?.status === "filled" && a.filled !== a.quantity) throw new Error("Filled order quantity is unavailable.");
      const total = c.attempts.reduce((sum, v) => sum + v.filled, 0);
      if (a.filled === a.quantity) a.state = "filled";
      else if (matched?.status === "cancelled" || matched?.status === "rejected") {
        if (a.state !== matched.status) store.notice(`Paper order ${matched.status}: ${t.instrument.symbol}, ${a.filled} of ${a.quantity} filled. ${a.reason ?? "Broker confirmed the terminal status."}`);
        a.state = matched.status;
      } else if (matched?.status === "open") {
        a.price = matched.price;
        if (a.state === "claimed") { a.state = "open"; store.notice(`Paper order transmitted: ${t.side} ${a.quantity} ${t.instrument.symbol}, limit ${a.price} USD.`); }
      }
      if (total === t.quantity && c.state !== "filled") { c.state = "filled"; store.notice(`Paper order filled: ${t.side} ${t.quantity} ${t.instrument.symbol}.`); }
      store.save(c);
    }
    if (c.state === "armed") {
      if (!store.current(c)) retire(store, c, "The idea was amended or repriced; a fresh ORDER agreement is required.");
      else if (t.endDate < session.day) retire(store, c, "The agreed end date passed.");
    }
    const active = c.attempts.filter(a => ["claimed", "open", "cancelling"].includes(a.state));
    if (active.length > 1) throw new Error("Multiple active attempts require broker reconciliation.");
    if (book.orders.some(o => o.status === "open" && o.ref.startsWith(`oml-desk:${c.id}:`) && !c.attempts.some(a => a.ref === o.ref))) {
      retire(store, c, "An unrecognized broker attempt needs manual reconciliation.");
      for (const o of book.orders.filter(o => o.status === "open" && o.ref.startsWith(`oml-desk:${c.id}:`))) await cancel(o);
      continue;
    }
    const a = active[0];
    const stopped = ordersStopped(store) || !policy.enabled;
    if (a && (stopped || c.state !== "armed" || now() >= a.expiresAt || !session.open || a.state === "cancelling")) {
      await cancel(a, c, a, stopped ? "Orders stopped or installation disabled." : c.state !== "armed" ? "Consent retired." : "The attempt window ended."); continue;
    }
    if (stopped || c.state !== "armed" || a?.state === "cancelling") continue;
    // A claimed attempt without a broker match may have transmitted before a crash. Freeze;
    // missing open orders or today's executions NEVER prove that it is safe to send again.
    if (a && !book.orders.some(o => o.ref === a.ref && o.status === "open")) continue;
    if (!session.open || !t.allowOpening30Minutes && session.minute < 600) continue;
    if (!a && c.attempts.some(v => v.day === session.day)) continue;
    if (a && now() - a.changedAt < 30_000) continue;
    let q: Awaited<ReturnType<OrderBroker["quotes"]>>;
    try { q = await broker.quotes(t); } catch { if (a) await cancel(a, c, a, "Fresh prices are unavailable."); continue; }
    const observed = now();
    if (!usableQuote(q.instrument, observed, policy.maxSpreadPct) || !conditionsHold(t, q.underlying, observed)) {
      if (a) await cancel(a, c, a, "Agreed conditions or the live bid/ask check failed."); continue;
    }
    // The owner can stop during any awaited read; recheck the file and latest idea immediately
    // before every write to IBKR, not just at the start of a minute's invocation.
    if (ordersStopped(store) || !store.current(c) || !regularSession(now()).open) {
      if (a) await cancel(a, c, a, "Orders stopped, consent changed or session ended during the price read.");
      continue;
    }
    const price = limitPrice(t, q.instrument, a?.price);
    const guard = () => {
      if (ordersStopped(store) || !store.current(c) || !regularSession(now()).open || !usableQuote(q.instrument, now(), policy.maxSpreadPct)
        || !conditionsHold(t, q.underlying, now())) throw new Error("Paper order write became ineligible.");
    };
    if (a) {
      if (now() >= a.expiresAt) { await cancel(a, c, a, "The attempt window ended."); continue; }
      if (price === a.price) continue;
      a.price = price; a.changedAt = now(); store.save(c); // modification claim survives response loss
      try { await broker.modify(a, t, guard); } catch (e) {
        if (e instanceof BrokerRejection) { store.notice(`Paper order change rejected: ${t.instrument.symbol}. ${e.message} The previous limit may still be open.`); continue; }
        brokerUnavailable(store); await stopSweep(); return;
      }
      continue;
    }
    if (!c.evidence || c.agreedAt === undefined) throw new Error("Order consent evidence is missing.");
    verifyOwnerEvidence(store.root, { agreedAt: c.evidence.time, words: c.evidence.words, evidence: { kind: "telegram", reference: c.evidence.time, digest: c.evidence.digest } });
    const remaining = t.quantity - c.attempts.reduce((sum, v) => sum + v.filled, 0);
    if (remaining <= 0) continue;
    if (!(Number.isFinite(book.navUsd) && book.navUsd > 0)) {
      if (store.getSetting("portfolioUnavailable") !== "yes") store.notice("Paper portfolio value is unavailable. Waiting to verify the order cap; no new order will be sent.");
      store.setSetting("portfolioUnavailable", "yes"); continue;
    }
    store.setSetting("portfolioUnavailable", "no");
    const capital = t.instrument.kind === "stock" ? remaining * Math.max(t.bound, q.instrument.ask) : capitalRequired(t, remaining);
    if (capital > book.navUsd * policy.maxOrderPctPortfolio / 100
      || t.instrument.kind === "stock" && t.side === "SELL" && (availableShares[t.instrument.symbol] ?? 0) < remaining) {
      retire(store, c, "The portfolio cap or covered-share requirement failed."); continue;
    }
    const startedAt = now(), n = c.attempts.length + 1;
    const count = store.all().flatMap(v => v.attempts).filter(v => localDay(v.startedAt) === localDay(startedAt)).length;
    if (count >= policy.maxTransmittedPerDay) continue;
    const attempt: Attempt = { n, ref: `oml-desk:${c.id}:${n}`, day: session.day, orderId: broker.nextOrderId(), quantity: remaining, filled: 0, price,
      startedAt, expiresAt: Math.min(startedAt + 600_000, session.closeAt), changedAt: startedAt, state: "claimed" };
    c.attempts.push(attempt); store.save(c); // durable, never retried if acceptance is uncertain
    if (t.instrument.kind === "stock" && t.side === "SELL") availableShares[t.instrument.symbol] = (availableShares[t.instrument.symbol] ?? 0) - remaining;
    try { await broker.place(attempt, t, guard); attempt.state = "open"; store.save(c); store.notice(`Paper order transmitted: ${t.side} ${remaining} ${t.instrument.symbol}, limit ${price} USD. Cancels within 10 minutes.`); }
    catch (e) {
      if (e instanceof BrokerRejection) { attempt.state = "rejected"; attempt.reason = e.message; store.save(c); store.notice(`Paper order rejected: ${t.instrument.symbol}. ${e.message}`); continue; }
      brokerUnavailable(store); await stopSweep(); return;
    }
    } catch {
      // A malformed/unsupported consent must never prevent later consents' exits or
      // expiry cancellations. Storage failures still escape if this durable write fails.
      retire(store, c, "The consent or its broker evidence failed validation; check the paper gateway.");
      for (const a of c.attempts.filter(a => ["claimed", "open", "cancelling"].includes(a.state))) await cancel(a, c, a, "Consent validation failed.");
    }
  }
  await stopSweep();
}

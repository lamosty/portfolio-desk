import { EventName, type IBApi, type Contract, type Order, type OrderState } from "@stoqey/ib";
import { z } from "zod";

const number = z.number().nullable();
export const restingOrderSchema = z.object({
  symbol: z.string(), secType: z.string(), currency: z.string(), exchange: z.string(),
  side: z.string(), quantity: number, orderType: z.string(), limit: number, stop: number,
  timeInForce: z.string(), goodTill: z.string().nullable(), status: z.string(), filledQuantity: number,
  option: z.object({ underlying: z.string(), right: z.string(), strike: number, expiry: z.string(), multiplier: number }).optional(),
  comboLegs: z.array(z.object({ conId: number, ratio: number, side: z.string(), exchange: z.string() })).optional(),
});
export const restingOrdersSchema = z.object({ coverage: z.enum(["complete", "unavailable"]), asOf: z.iso.datetime(),
  orders: z.array(restingOrderSchema), reason: z.string().optional() });
export type RestingOrders = z.infer<typeof restingOrdersSchema>;

// IB's unset doubles/integers are numbers, not genuine prices or quantities. Never
// turn missing fields into zero (zero filled quantity, however, is useful evidence).
function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e308 && Math.abs(value) !== 2147483647 ? value : null;
}
function identity(value: unknown): number | undefined {
  const n = numeric(value);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
type Status = { id: number; client?: number; perm?: number; status: string; filled: number | null };
type Row = { account: string; id: number; client?: number; perm?: number; value: z.infer<typeof restingOrderSchema> };

/** A request on the existing guarded read client only. No binding or writer API.
 * reqAllOpenOrders has no request id; its end event is the only empty-list proof.
 * Broker identities stay here and never enter persisted or public order rows. */
export async function readRestingOrders(ib: IBApi, account: string, timeoutMs: number): Promise<RestingOrders> {
  const rows = new Map<string, Row>(), statuses: Status[] = [];
  let anonymous = 0, incomplete = false, settled = false, timer: ReturnType<typeof setTimeout> | undefined;
  let finish!: (reason?: string) => void;
  const same = (a: Row, b: Status) => a.perm !== undefined && b.perm !== undefined ? a.perm === b.perm
    : a.id === b.id && (b.client === undefined || a.client === b.client);
  const open = (id: number, c: Contract, o: Order, state: OrderState) => {
    if (settled) return;
    if (!o.account) { incomplete = true; return; } // Cannot certify which book this row belongs to.
    const perm = identity(o.permId) || undefined, client = identity(o.clientId), orderId = identity(id);
    const hasClientIdentity = client !== undefined && orderId !== undefined && !(client === 0 && orderId === 0);
    const key = perm !== undefined ? `p:${perm}` : hasClientIdentity ? `c:${client}:${orderId}` : `unknown:${anonymous++}`;
    if (key.startsWith("unknown:") && o.account === account) incomplete = true;
    // A permanent id arriving later can certify an earlier client/id row, but two
    // permanent ids (including manual orderId=0 orders) must remain distinct.
    if (perm !== undefined && hasClientIdentity) {
      const provisional = `c:${client}:${orderId}`;
      if (rows.get(provisional)?.perm === undefined) rows.delete(provisional);
    }
    rows.set(key, { account: o.account, id, perm, client, value: {
      symbol: String(c.localSymbol ?? c.symbol ?? ""), secType: String(c.secType ?? ""), currency: String(c.currency ?? ""), exchange: String(c.exchange ?? ""),
      side: String(o.action ?? "unknown"), quantity: numeric(o.totalQuantity), orderType: String(o.orderType ?? "unknown"), limit: numeric(o.lmtPrice), stop: numeric(o.auxPrice),
      timeInForce: String(o.tif ?? "unknown"), goodTill: o.goodTillDate || null, status: String(state.status ?? "unknown"), filledQuantity: numeric(o.filledQuantity),
      ...(["OPT", "FOP"].includes(String(c.secType)) ? { option: { underlying: String(c.symbol ?? ""), right: String(c.right ?? ""), strike: numeric(c.strike), expiry: String(c.lastTradeDateOrContractMonth ?? ""), multiplier: c.multiplier ? numeric(Number(c.multiplier)) : null } } : {}),
      ...(c.comboLegs ? { comboLegs: c.comboLegs.map(l => ({ conId: numeric(l.conId), ratio: numeric(l.ratio), side: String(l.action ?? "unknown"), exchange: String(l.exchange ?? "") })) } : {}),
    } });
  };
  const status = (id: number, status: string, filled: number, _remaining: number, _avg: number, permId?: number, _parent?: number, _last?: number, clientId?: number) => {
    if (settled) return;
    statuses.push({ id, status, filled: numeric(filled), perm: identity(permId) || undefined, client: identity(clientId) });
  };
  const end = () => finish();
  const error = (_error: Error, code: number) => {
    if ([2100, 2103, 2104, 2105, 2106, 2107, 2108, 2109, 2119, 2150, 2158, 1101, 1102].includes(Number(code))) return;
    finish(`Open-order read unavailable (broker error ${Number(code)}); returned rows may be incomplete.`);
  };
  const disconnected = () => finish("Open-order read disconnected; returned rows may be incomplete.");
  let reason: string | undefined;
  try {
    await new Promise<void>(resolve => {
      finish = why => { if (!settled) { settled = true; reason = why; resolve(); } };
      ib.on(EventName.openOrder, open); ib.on(EventName.orderStatus, status); ib.on(EventName.openOrderEnd, end);
      ib.on(EventName.error, error); ib.on(EventName.disconnected, disconnected);
      timer = setTimeout(() => finish("Open-order read timed out before completion; returned rows may be incomplete."), timeoutMs);
      try { ib.reqAllOpenOrders(); }
      catch { finish("Open-order request unavailable; returned rows may be incomplete."); }
    });
  } finally {
    clearTimeout(timer);
    ib.off(EventName.openOrder, open); ib.off(EventName.orderStatus, status); ib.off(EventName.openOrderEnd, end);
    ib.off(EventName.error, error); ib.off(EventName.disconnected, disconnected);
  }
  const all = [...rows.values()];
  for (const s of statuses) {
    const matches = all.filter(r => same(r, s));
    if (matches.length === 1) Object.assign(matches[0]!.value, { status: s.status, filledQuantity: s.filled });
  }
  if (incomplete && !reason) reason = "Some open orders lacked account or broker identity; coverage is incomplete.";
  return { coverage: reason ? "unavailable" : "complete", asOf: new Date().toISOString(), orders: all.filter(r => r.account === account).map(r => r.value), ...(reason ? { reason } : {}) };
}

/** Saved rows describe what was seen then, never orders known to rest now. Legacy
 * readings without order evidence cannot certify even an empty historical list. */
export function restingOrdersView(snapshot: { restingOrders?: RestingOrders } | undefined, live: boolean) {
  const saved = snapshot?.restingOrders;
  return saved ? { ...saved, source: live ? "ibkr_live" : "ibkr_last_live", current: live && saved.coverage === "complete",
    note: live ? "All visible open orders for the configured/first account at the reading time; other API clients' later changes are not subscribed."
      : "Dated last-live order evidence only; these orders are not confirmed to rest now." }
    : { coverage: "unknown" as const, source: "none", current: false, orders: [], note: "No saved open-order coverage. An empty list does not establish that there are no orders." };
}

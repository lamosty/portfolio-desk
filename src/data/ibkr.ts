import { requireProviderAccess } from "./access";
import { EventName, IBApi, type Contract, type ErrorCode } from "@stoqey/ib";
import { config, secret } from "../config";
import { requireBrokerOn } from "./broker-endpoint";
import { keepAccountReading } from "./account-readings";
import { readRestingOrders, type RestingOrders } from "./resting-orders";

// Read-only live account snapshot from TWS / IB Gateway: positions with market values, account
// values (net liquidation, cash, FX rates), today's executions and open orders. It never places or modifies
// orders. It uses its own clientId so it can run alongside OML's connection.

export type LivePosition = {
  symbol: string;
  conId?: number;
  exchange?: string;
  primaryExchange?: string;
  secType: string;
  currency: string;
  quantity: number;
  marketPrice: number;
  /** Saved statement marks retain their row's reporting day. */
  pricingDate?: string;
  marketValue: number;
  avgCost: number;
  unrealizedPnl: number;
  option?: { underlying: string; right: string; strike: number; expiry: string; multiplier: number };
};

export type LiveFill = { execId?: string; conId?: number; time: string; symbol: string; underlying: string; secType: string; side: string; quantity: number; price: number; currency: string };

export type LiveSnapshot = {
  /** Selected account identity, used internally to keep performance histories separate. */
  account?: string;
  fetchedAt: string;
  accounts: number;
  baseCurrency: string;
  netLiquidation: number;
  netLiquidationAvailable?: boolean;
  totalCash: number;
  /** Native currency cash and base-currency margin buffer; absent is unknown. */
  cashByCurrency?: Record<string, number>;
  excessLiquidity?: number;
  fx: Record<string, number>;
  positions: LivePosition[];
  fills: LiveFill[];
  restingOrders?: RestingOrders;
};

const INFORMATIONAL = new Set([2104, 2106, 2107, 2108, 2158, 2119, 2100, 2150, 1100, 1101, 1102]);

// One connection at a time per process: account and market reads share the same client id.
let queue: Promise<unknown> = Promise.resolve();
export function serializeIBKR<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
export function ibkrClientId(): number {
  // Explicit environment ids remain useful for coordinated installations. A config-file id
  // is shared by all MCP/job processes, so unassigned processes need a process-unique id.
  return process.env.DESK_IBKR_CLIENT_ID ? config().ibkr.clientId : 10000 + process.pid;
}
const historyFarms = new WeakMap<IBApi, boolean>();
export function ibkrUSHistoryAvailable(ib: IBApi): boolean { return historyFarms.get(ib) !== false; }
const connectionFailures = new WeakMap<IBApi, Promise<never>>();
const DISCONNECTED = "IBKR connection unavailable: IB Gateway is running but not connected to the broker; reconnect it or sign in again.";
/** Socket/account-cache availability is not broker connectivity. IB sends these notices on
 * info in this library (or error in other versions). Allow startup/reconnect notices to settle. */
function brokerConnection(ib: IBApi) {
  let coreBroken = false, generation = 0;
  const restored = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined, fail!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const broken = () => coreBroken;
  const update = (message: string, code: number) => {
    const wasBroken = broken();
    // A healthy data farm does not certify the broker connection or its cached positions.
    // Only the broker's core restoration notices clear a known 1100/2110 outage.
    if ([1100, 2110].includes(code)) coreBroken = true;
    else if ([1101, 1102].includes(code)) {
      coreBroken = false;
      // Restoration invalidates pre-event data even if this client never saw the outage.
      generation++;
    }
    if (!wasBroken && broken()) generation++;
    if (broken()) {
      timer ??= setTimeout(() => { if (broken()) fail(new Error(DISCONNECTED)); }, 500);
    } else {
      clearTimeout(timer); timer = undefined;
      for (const done of restored) done(); restored.clear();
    }
  };
  const info = (message: string, code: number) => update(message, Number(code));
  const error = (message: Error, code: ErrorCode) => update(message.message, Number(code));
  ib.on(EventName.info, info); ib.on(EventName.error, error);
  return { failure, isBroken: broken, get generation() { return generation; },
    async check() { while (broken()) await Promise.race([new Promise<void>(resolve => restored.add(resolve)), failure]); },
    dispose() { clearTimeout(timer); restored.clear(); ib.off(EventName.info, info); ib.off(EventName.error, error); },
  };
}
export async function withIBKRClient<T>(run: (ib: IBApi) => Promise<T>): Promise<T> {
  if (process.env.DESK_DEMO === "1") throw new Error("Synthetic demo uses generated EOD statements; broker disabled.");
  requireBrokerOn();
  requireProviderAccess("IBKR");
  return serializeIBKR(async () => {
    const ib = new IBApi({ host: secret("IBKR_TWS_HOST") ?? "127.0.0.1", port: Number(secret("IBKR_TWS_PORT") ?? 4001) });
    ib.on(EventName.error, () => {}); // Also absorb socket errors between stages/during disconnect.
    const health = brokerConnection(ib);
    connectionFailures.set(ib, health.failure);
    ib.on(EventName.info, (message: string, code: number) => {
      if (/ushmds(?:$|[^a-z])/i.test(message) && [2105, 2106].includes(code)) historyFarms.set(ib, code === 2106);
    });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let error!: (_err: Error, code: ErrorCode) => void, ready!: () => void;
      try {
        await Promise.race([health.failure, new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error("IBKR connection timeout")), config().ibkr.timeoutMs);
          error = (_err, code) => { if ([502, 504, 326].includes(Number(code))) reject(new Error(`IBKR connection error ${code}`)); };
          ready = resolve;
          ib.on(EventName.error, error); ib.once(EventName.nextValidId, ready);
          ib.connect(ibkrClientId());
        })]);
      } finally { clearTimeout(timer); ib.off(EventName.error, error); ib.off(EventName.nextValidId, ready); }
      for (let attempt = 0; attempt < 2; attempt++) {
        const startedBroken = health.isBroken(), generation = health.generation;
        let result: T;
        try { result = await Promise.race([run(ib), health.failure]); }
        catch (error) {
          await health.check(); // Prefer the known disconnect to a secondary request error.
          if (startedBroken || health.generation !== generation) continue;
          throw error;
        }
        await health.check(); // A fast cached download must not escape an unresolved disconnect.
        if (!startedBroken && health.generation === generation) return result;
        // Reconnection certifies the connection, not data downloaded while disconnected.
        // Repeat the read once after restoration, including the required executions request.
      }
      throw new Error("IBKR connection changed repeatedly during the read; retry for fresh broker data.");
    } finally { health.dispose(); connectionFailures.delete(ib); ib.disconnect(); }
  });
}

export async function liveSnapshot(): Promise<LiveSnapshot> {
  const snapshot = await withIBKRClient(readSnapshot);
  keepAccountReading(snapshot);
  return snapshot;
}

async function readSnapshot(ib: IBApi): Promise<LiveSnapshot> {
  const cfg = config();
  const withTimeout = async <T>(p: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([p, connectionFailures.get(ib)!, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`IBKR timeout: ${what}`)), cfg.ibkr.timeoutMs);
    })]); } finally { clearTimeout(timer); }
  };

  const listeners: [EventName, (...args: any[]) => void][] = [];
  const listen = (event: EventName, listener: (...args: any[]) => void, once = false) => {
    listeners.push([event, listener]);
    const subscribe = (once ? ib.once : ib.on) as (event: EventName, listener: (...args: any[]) => void) => IBApi;
    subscribe.call(ib, event, listener);
  };
  let fatal: ((e: Error) => void) | undefined;
  const error = (err: Error, code: ErrorCode, reqId: number) => {
    if (INFORMATIONAL.has(Number(code))) return;
    if (reqId === -1 && Number(code) >= 2000) return;
    fatal?.(new Error(`IBKR error ${code}: ${err.message}`));
  };
  ib.on(EventName.error, error);

  try {
    const accounts = await withTimeout(
      new Promise<string[]>((res, rej) => {
        fatal = rej;
        listen(EventName.managedAccounts, (list: string) => res(list.split(",").map((s) => s.trim()).filter(Boolean)), true);
        ib.reqManagedAccts();
      }),
      "accounts",
    );
    const account = cfg.ibkr.account ?? accounts[0];
    if (!account) throw new Error("IBKR returned no managed accounts");

    const accountValues = new Map<string, { key: string; value: string; currency: string }>();
    const portfolio = new Map<string, LivePosition>();
    await withTimeout(
      new Promise<void>((res, rej) => {
        fatal = rej;
        listen(EventName.updateAccountValue, (key: string, value: string, currency: string, accountName = account) => {
          if (accountName !== account) return;
          const identity = JSON.stringify([accountName, key, currency]);
          // Reinsert to keep observation order when selecting the base-currency value.
          accountValues.delete(identity);
          accountValues.set(identity, { key, value, currency });
        });
        listen(EventName.updatePortfolio, (c: Contract, pos: number, marketPrice: number, marketValue: number, avgCost?: number, unrealized?: number, _realized?: number, accountName = account) => {
          if (accountName !== account) return;
          const identity = JSON.stringify([accountName, c.conId || [c.secType, c.localSymbol ?? c.symbol, c.currency,
            c.lastTradeDateOrContractMonth, c.strike, c.right, c.multiplier, c.tradingClass]]);
          if (!pos) { portfolio.delete(identity); return; }
          const secType = String(c.secType ?? "");
          const mult = Number(c.multiplier ?? 1) || 1;
          portfolio.set(identity, {
            symbol: String(c.localSymbol ?? c.symbol ?? ""),
            ...(c.conId ? { conId: c.conId } : {}),
            ...(c.exchange ? { exchange: c.exchange } : {}),
            ...(c.primaryExch ? { primaryExchange: c.primaryExch } : {}),
            secType,
            currency: String(c.currency ?? ""),
            quantity: pos,
            marketPrice,
            marketValue,
            avgCost: secType === "OPT" ? (avgCost ?? 0) / mult : (avgCost ?? 0),
            unrealizedPnl: unrealized ?? 0,
            ...(secType === "OPT"
              ? { option: { underlying: String(c.symbol ?? ""), right: String(c.right ?? ""), strike: Number(c.strike ?? 0), expiry: String(c.lastTradeDateOrContractMonth ?? ""), multiplier: mult } }
              : {}),
          });
        });
        listen(EventName.accountDownloadEnd, () => res(), true);
        ib.reqAccountUpdates(true, account);
      }),
      "account updates",
    );
    ib.reqAccountUpdates(false, account);

    const fills: LiveFill[] = [];
    await withTimeout(
      new Promise<void>((res, rej) => {
        fatal = rej;
        const reqId = 9101;
        listen(EventName.execDetails, (id: number, c: Contract, e: { execId?: string; time?: string; side?: string; shares?: number; price?: number; acctNumber?: string }) => {
          if (id !== reqId || (e.acctNumber && e.acctNumber !== account)) return;
          fills.push({ ...(e.execId ? { execId: e.execId } : {}), ...(Number.isSafeInteger(c.conId) && c.conId! > 0 ? { conId: c.conId } : {}), time: String(e.time ?? ""), symbol: String(c.localSymbol ?? c.symbol ?? ""), underlying: String(c.symbol ?? ""), secType: String(c.secType ?? ""), side: e.side === "SLD" ? "SELL" : "BUY", quantity: Number(e.shares ?? 0), price: Number(e.price ?? 0), currency: String(c.currency ?? "") });
        });
        listen(EventName.execDetailsEnd, () => res(), true);
        ib.reqExecutions(reqId, {});
      }),
      "executions",
    );

    // Order-only request failures preserve the verified holdings/fills. The outer
    // connection guard still rejects the whole reading on a genuine broker outage.
    fatal = undefined;
    const restingOrders = await readRestingOrders(ib, account, cfg.ibkr.timeoutMs);
    const values = [...accountValues.values()];
    const net = values.findLast(v => v.key === "NetLiquidation" && v.currency !== "" && v.currency !== "BASE")
      ?? values.findLast(v => v.key === "NetLiquidation");
    const baseCurrency = net?.currency || "unknown";
    const cash = values.findLast(v => v.key === "TotalCashValue" && v.currency === baseCurrency)
      ?? values.findLast(v => v.key === "TotalCashValue" && v.currency === "BASE");
    const fx: Record<string, number> = { [baseCurrency]: 1 };
    for (const v of values) if (v.key === "ExchangeRate" && v.currency && v.currency !== "BASE") fx[v.currency] = Number(v.value);
    const cashByCurrency: Record<string, number> = {};
    for (const v of values) if (v.key === "CashBalance" && /^[A-Z]{3}$/.test(v.currency) && v.currency !== "BASE" && Number.isFinite(Number(v.value))) cashByCurrency[v.currency] = Number(v.value);
    const excess = values.findLast(v => v.key === "ExcessLiquidity" && (v.currency === baseCurrency || v.currency === "BASE"));

    return {
      account,
      fetchedAt: new Date().toISOString(),
      accounts: accounts.length,
      baseCurrency,
      netLiquidation: Number(net?.value ?? 0),
      netLiquidationAvailable: net !== undefined && Number.isFinite(Number(net.value)),
      totalCash: Number(cash?.value ?? 0),
      ...(Object.keys(cashByCurrency).length ? { cashByCurrency } : {}),
      ...(excess && Number.isFinite(Number(excess.value)) ? { excessLiquidity: Number(excess.value) } : {}),
      fx,
      positions: [...portfolio.values()],
      fills,
      restingOrders,
    };
  } finally { fatal = undefined; ib.off(EventName.error, error); for (const [event, listener] of listeners) ib.off(event, listener); }
}

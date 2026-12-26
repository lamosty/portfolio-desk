import { politeFetch, type PolitePolicy } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { sessionClock, usRegularCloseMinute } from "./volume";
import { sessionInstant } from "../price-watch-model";
import { bars } from "./bars";
import { realHistory } from "../web/market-history";
import { config } from "../config";

const ENDPOINT = "https://api.hyperliquid.xyz/info";
export type MainInfoRequest = { type: "metaAndAssetCtxs" } | { type: "candleSnapshot"; req: { coin: string; interval: "1m" | "1h" | "1d"; startTime: number; endTime: number } };
export type StressInfoRequest = MainInfoRequest | { type: "metaAndAssetCtxs"; dex: "xyz" };

/** Main dex only: HIP-3's dex selector must not leak into BTC polling. */
export async function hyperliquidMainInfo(body: MainInfoRequest, signal: AbortSignal,
  options: { fetch?: typeof fetch; httpPolicy?: PolitePolicy } = {}): Promise<unknown> {
  requireProviderAccess("Hyperliquid");
  if ("dex" in body) throw new Error("Main-dex requests cannot select a dex.");
  return publicInfo(body, signal, options);
}

/** Only the index metadata selects xyz; candle requests identify their contract by its full name. */
export async function hyperliquidStressInfo(body: StressInfoRequest, signal: AbortSignal,
  options: { fetch?: typeof fetch; httpPolicy?: PolitePolicy } = {}): Promise<unknown> {
  if (!("dex" in body)) return hyperliquidMainInfo(body, signal, options);
  if (body.dex !== "xyz" || body.type !== "metaAndAssetCtxs") throw new Error("Invalid stress dex.");
  requireProviderAccess("Hyperliquid");
  return publicInfo(body, signal, options);
}
async function publicInfo(body: StressInfoRequest, signal: AbortSignal,
  options: { fetch?: typeof fetch; httpPolicy?: PolitePolicy }): Promise<unknown> {
  const deadline = (options.httpPolicy?.now ?? Date.now)() + 20_000;
  const response = await politeFetch(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }, { ...options.httpPolicy, fetch: options.fetch, deadline });
  if (!response.ok) throw new Error(`Hyperliquid HTTP ${response.status}`);
  return response.json();
}
const LABEL = "Hyperliquid perpetual-contract price, not an exchange quote";
const FIVE_MINUTES = 300_000;
const positive = (v: unknown): number | undefined => {
  if (typeof v !== "number" && (typeof v !== "string" || !v.trim())) return;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const PROXIES: Record<string, string> = { QQQ: "XYZ100", SPY: "SP500", USO: "CL", BNO: "BRENTOIL", GLD: "GOLD", IAU: "GOLD" };
export function stressIndexCoin(symbol: string): string {
  if (symbol !== "QQQ" && symbol !== "SPY") throw new Error("Unsupported stress index symbol.");
  const name = config().hyperliquid?.proxies?.[symbol] ?? PROXIES[symbol]!;
  if (!/^[A-Z0-9]+$/.test(name)) throw new Error("Invalid stress index contract.");
  return `xyz:${name}`;
}
const UNDERLYINGS: Record<string, string> = { XYZ100: "^NDX", SP500: "^GSPC", CL: "CL=F", BRENTOIL: "BZ=F", GOLD: "GC=F" };
const MARKET = [["XYZ100", "Nasdaq 100"], ["SP500", "S&P 500"], ["CL", "WTI"], ["BRENTOIL", "Brent"], ["GOLD", "Gold"]] as const;

/** The close is completed at the boundary itself; use the published early-close calendar.
 * Unknown calendar years produce no supplemental prices rather than a guessed session. */
export function lastCompletedUsClose(now: string): { date: string; at: string } | undefined {
  if (!Number.isFinite(Date.parse(now))) return;
  const clock = sessionClock(now);
  if (clock.date < "2026-01-01" || clock.date > "2028-12-31") return;
  let day = clock.date;
  for (let i = 0; i < 10; i++) {
    const end = usRegularCloseMinute(day);
    if (end !== undefined && (day < clock.date || clock.minute >= end)) return { date: day, at: new Date(sessionInstant(day, end)).toISOString() };
    day = new Date(Date.parse(`${day}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
  }
}

function regularHours(now: string) {
  const clock = sessionClock(now), end = usRegularCloseMinute(clock.date);
  return end !== undefined && clock.minute >= 570 && clock.minute < end;
}

type Unavailable = { unavailable: string };
type Snapshot = { at: string; prices: Map<string, number> };
export type UnderlyingClose = { date: string; price: number };
export type PerpetualPrice = { coin: string; label: string; price: number; at: string; changeSinceUsClosePct: number | null; usCloseAt: string; basis: string; proxy?: string };
type Options = { now?: () => number; fetch?: typeof fetch; httpPolicy?: PolitePolicy; underlyingClose?: (symbol: string, date: string) => UnderlyingClose | undefined };

function savedUnderlyingClose(symbol: string, date: string): UnderlyingClose | undefined {
  const rows = symbol.startsWith("^") || symbol.endsWith("=F") ? realHistory(symbol)?.bars ?? [] : bars(symbol);
  const row = rows.findLast(b => b.date === date && b.complete !== false);
  return row ? { date: row.date, price: row.close } : undefined;
}

export function createHyperliquid(options: Options = {}) {
  // Read the clock at call time: the default instance is built at import, and a
  // frozen reference would ignore a clock installed later (as test probes do).
  const now = options.now ?? (() => Date.now());
  const underlyingClose = options.underlyingClose ?? savedUnderlyingClose;
  let snapshot: { until: number; value: Snapshot | Unavailable } | undefined;
  let pending: Promise<Snapshot | Unavailable> | undefined;
  const closes = new Map<string, { until: number; value: number | undefined }>();
  const pendingCloses = new Map<string, Promise<number | undefined>>();

  async function post(body: unknown): Promise<unknown> {
    requireProviderAccess("Hyperliquid");
    const deadline = (options.httpPolicy?.now ?? Date.now)() + 20_000;
    const response = await politeFetch(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }, { ...options.httpPolicy, fetch: options.fetch, deadline });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function readSnapshot(): Promise<Snapshot | Unavailable> {
    if (snapshot && now() < snapshot.until) return snapshot.value;
    if (pending) return pending;
    pending = (async () => {
      let value: Snapshot | Unavailable;
      try {
        const data = await post({ type: "metaAndAssetCtxs", dex: "xyz" });
        if (!Array.isArray(data) || data.length !== 2 || !Array.isArray(data[0]?.universe) || !Array.isArray(data[1]) || data[0].universe.length !== data[1].length)
          throw new Error("Invalid metadata/context pairing");
        const prices = new Map<string, number>();
        for (let i = 0; i < data[0].universe.length; i++) {
          const name = data[0].universe[i]?.name, price = positive(data[1][i]?.markPx);
          if (typeof name !== "string" || !/^xyz:[A-Z0-9]+$/.test(name) || prices.has(name) || price === undefined)
            throw new Error("Invalid contract name or mark price");
          prices.set(name, price);
        }
        value = { at: new Date(now()).toISOString(), prices };
      } catch {
        // Do not echo request/response text or local policy details into tool results.
        value = { unavailable: "Hyperliquid public prices unavailable (request failed or invalid response)." };
      }
      snapshot = { until: now() + 60_000, value };
      return value;
    })();
    try { return await pending; } finally { pending = undefined; }
  }

  async function loadCandleClose(coin: string, closeAt: string): Promise<number | undefined> {
    const key = `${coin}:${closeAt}`, hit = closes.get(key);
    if (hit && now() < hit.until) return hit.value;
    let value: number | undefined;
    try {
      const end = Date.parse(closeAt);
      const data = await post({ type: "candleSnapshot", req: { coin, interval: "5m", startTime: end - FIVE_MINUTES, endTime: end } });
      if (Array.isArray(data)) {
        // Hyperliquid's T is inclusive (close minus one millisecond). Never use
        // the next candle, which may also be returned at the endTime boundary.
        const rows = data.filter(c => c?.s === coin && c?.i === "5m" && c?.t === end - FIVE_MINUTES && c?.T === end - 1);
        if (rows.length === 1) value = positive(rows[0].c);
      }
    } catch { /* A missing candle may use a clearly named underlying close below. */ }
    if (closes.size >= 512) closes.delete(closes.keys().next().value!);
    closes.set(key, { until: value === undefined ? now() + 60_000 : Infinity, value });
    return value;
  }

  async function candleClose(coin: string, closeAt: string) {
    const key = `${coin}:${closeAt}`;
    const hit = closes.get(key);
    if (hit && now() < hit.until) return hit.value;
    if (cachedDataOnly()) return;
    const pending = pendingCloses.get(key);
    if (pending) return pending;
    const work = loadCandleClose(coin, closeAt);
    pendingCloses.set(key, work);
    try { return await work; } finally { pendingCloses.delete(key); }
  }

  async function price(name: string, data: Snapshot, close: { date: string; at: string }): Promise<PerpetualPrice | Unavailable> {
    const coin = `xyz:${name}`, mark = data.prices.get(coin);
    if (mark === undefined) return { unavailable: "No matching Hyperliquid perpetual contract." };
    let base = await candleClose(coin, close.at), basis = "Perpetual candle close at the last US regular-session close.";
    if (base === undefined) {
      const underlying = UNDERLYINGS[name] ?? name;
      let saved: UnderlyingClose | undefined;
      try { saved = underlyingClose(underlying, close.date); } catch { /* Missing local history stays missing. */ }
      base = saved?.date === close.date ? positive(saved.price) : undefined;
      basis = base === undefined ? "Unavailable: no perpetual candle or underlying close for the last US session."
        : `Underlying daily close (${underlying}, ${close.date}); includes the contract/underlying gap and any difference in daily close timing.`;
    }
    return { coin, label: LABEL, price: mark, at: data.at, changeSinceUsClosePct: base === undefined ? null : Math.round((mark / base - 1) * 100_000) / 1000,
      usCloseAt: close.at, basis };
  }

  async function context() {
    const at = new Date(now()).toISOString();
    if (regularHours(at)) return;
    const close = lastCompletedUsClose(at);
    if (!close) return;
    if (cachedDataOnly() && (!snapshot || now() >= snapshot.until)) return { close, data: { unavailable: "Hyperliquid has no fresh in-process cache; stored-only reads do not refresh prices." } };
    return { close, data: await readSnapshot() };
  }

  return {
    async quotes(symbols: string[]): Promise<Record<string, PerpetualPrice | Unavailable> | undefined> {
      const ctx = await context();
      if (!ctx) return;
      const out: Record<string, PerpetualPrice | Unavailable> = {};
      const proxies = { ...PROXIES, ...config().hyperliquid?.proxies };
      for (const symbol of new Set(symbols.map(s => s.toUpperCase()))) {
        const name = proxies[symbol] ?? symbol;
        if (!/^[A-Z0-9]+$/.test(name)) continue;
        if ("unavailable" in ctx.data) { out[symbol] = { ...ctx.data }; continue; }
        if (!ctx.data.prices.has(`xyz:${name}`)) continue;
        const row = await price(name, ctx.data, ctx.close);
        out[symbol] = proxies[symbol] && !("unavailable" in row) ? { ...row, proxy: name === "XYZ100" || name === "SP500"
          ? "index perpetual, not this fund's price" : ["CL", "BRENTOIL", "GOLD"].includes(name)
            ? "commodity perpetual, not this fund's price" : "perpetual proxy" } : row;
      }
      return out;
    },
    async market() {
      const ctx = await context();
      if (!ctx) return;
      if ("unavailable" in ctx.data) return { label: LABEL, ...ctx.data };
      const rows = [];
      for (const [name, label] of MARKET) rows.push({ name: label, ...await price(name, ctx.data, ctx.close) });
      return { label: LABEL, rows };
    },
  };
}

export const hyperliquid = createHyperliquid();

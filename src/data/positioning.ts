import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { get } from "./marketdata";
import { sessionClock } from "./volume";

export type PositionContract = {
  id: string; expiration: string; side: "call" | "put"; strike: number;
  openInterest?: number; gamma?: number; iv?: number; expirationTime?: string; updated: string;
};
type Chain = { asOf: string; underlyingPrice: number; underlyingAsOf?: string; contracts: PositionContract[]; source: string };
const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const positive = (n: unknown): n is number => nonnegative(n) && n > 0;
const rounded = (n: number) => Math.round(n * 100) / 100;
const time = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? new Date(n * 1000).toISOString() : undefined;

function gammaFlip(rows: PositionContract[], asOf: number, spot: number, complete: boolean) {
  const model = "Black-Scholes European approximation; provider IV frozen per contract, ACT/365 time remaining at the Greek observation, r=0 and dividend yield=0. Standard 100-share contracts, calls positive/puts negative. Expiry timestamp from provider, otherwise 16:00 New York. This modeled flip can differ from provider-Greek GEX; not observed dealer holdings.";
  const unavailable = (reason: string) => ({ levels: [] as number[], nearestSpotLevel: null as number | null, unavailable: reason, model });
  if (!rows.length || !complete || !positive(spot) || !Number.isFinite(asOf)) return unavailable("Need a complete aligned OI window and a valid underlying price.");
  const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b);
  const min = strikes[0]!, max = strikes.at(-1)!;
  const groups = new Map<string, { strike: number; iv: number; years: number; oi: number }>();
  for (const r of rows) {
    if (!nonnegative(r.openInterest)) return unavailable("Missing open interest; no partial-window flip.");
    if (r.openInterest === 0) continue;
    const at20 = `${r.expiration}T20:00:00Z`;
    const expiry = r.expirationTime ? Date.parse(r.expirationTime) : Date.parse(at20) + (960 - sessionClock(at20).minute) * 60_000;
    const years = (expiry - asOf) / (365 * 864e5);
    if (!positive(r.iv) || !positive(years)) return unavailable("Positive-OI contracts need observed IV and positive time remaining; no invented 0DTE maturity or IV.");
    // Equal call/put IV and expiry have identical modeled gamma. Cancel them exactly before
    // evaluating, so round-off cannot invent crossings for a perfectly balanced profile.
    const key = `${r.strike}|${r.iv}|${years}`, old = groups.get(key);
    const oi = (old?.oi ?? 0) + (r.side === "call" ? r.openInterest : -r.openInterest);
    groups.set(key, { strike: r.strike, iv: r.iv, years, oi });
  }
  const terms = [...groups.values()].filter((r) => r.oi !== 0);
  if (!terms.length) return { ...unavailable("Modeled GEX is zero throughout the range; no isolated sign-changing flip."), range: { from: min, to: max } };
  const value = (price: number) => {
    const logs = terms.map((r) => {
      const width = r.iv * Math.sqrt(r.years), d1 = (Math.log(price / r.strike) + .5 * width ** 2) / width;
      // 100 shares * .01 = 1. Log scaling preserves the sign even when far-tail dollar
      // gamma underflows; a numeric zero from underflow is never reported as a flip.
      return Math.log(Math.abs(r.oi) * price / width) - .5 * Math.log(2 * Math.PI) - .5 * d1 ** 2;
    });
    const scale = Math.max(...logs);
    const signed = logs.reduce((n, log, i) => n + Math.sign(terms[i]!.oi) * Math.exp(log - scale), 0);
    return { sign: Math.sign(signed), dollars: signed * Math.exp(scale) };
  };
  // Sample uniformly, at all observed strikes and at each modeled exposure peak. Refine
  // every bracket by bisection; strike-bar/cumulative-GEX interpolation is not a spot flip.
  const grid = [...new Set([...strikes, ...Array.from({ length: 257 }, (_, i) => min + (max - min) * i / 256), ...terms.map((r) => r.strike * Math.exp(.5 * r.iv ** 2 * r.years)).filter((s) => s >= min && s <= max)])].sort((a, b) => a - b);
  const levels: number[] = [];
  let previous: { price: number; sign: number } | undefined;
  for (const price of grid) {
    const sign = value(price).sign;
    if (!sign) continue;
    if (previous && previous.sign !== sign) {
      let lo = previous.price, hi = price;
      for (let i = 0; i < 45; i++) {
        const mid = (lo + hi) / 2, atMid = value(mid).sign;
        if (!atMid) { lo = hi = mid; break; }
        if (atMid === previous.sign) lo = mid; else hi = mid;
      }
      const root = Math.round((lo + hi) / 2 * 1e4) / 1e4;
      if (!levels.includes(root)) levels.push(root);
    }
    previous = { price, sign };
  }
  return { levels, nearestSpotLevel: [...levels].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot) || a - b)[0] ?? null,
    range: { from: min, to: max }, modeledNetGexAtSpotPer1Pct: rounded(value(spot).dollars), model,
    search: "Sign-changing roots within the observed strike range, sampled on 256 uniform intervals plus every strike and modeled exposure peak, then 45 bisections. All located roots returned; nearestSpotLevel is only the closest by price. No extrapolation; sampled search is not proof that every possible crossing was found.",
    ...(!levels.length ? { unavailable: "No sign-changing flip found within the observed strike range." } : {}) };
}

/** Dollar delta change for a 1% spot move: gamma * OI * 100 shares * spot² * .01.
 * These are standard-contract provider Greeks, not an observed dealer inventory. */
export function positioningView(chain: Chain, today: string) {
  const dedup = new Map<string, PositionContract>();
  for (const row of chain.contracts) {
    if (!row.id || !positive(row.strike) || !/^\d{4}-\d{2}-\d{2}$/.test(row.expiration) || row.expiration < today || !Number.isFinite(Date.parse(row.updated)) || Date.parse(row.updated) > Date.now()) continue;
    const old = dedup.get(row.id);
    if (!old || Date.parse(row.updated) > Date.parse(old.updated)) dedup.set(row.id, row);
  }
  const expirations = [...new Set([...dedup.values()].map((r) => r.expiration))].sort().slice(0, 3);
  const nearest = [...dedup.values()].filter((r) => expirations.includes(r.expiration));
  const latest = Math.max(...nearest.map((r) => Date.parse(r.updated)));
  const aligned = [...dedup.values()].filter((r) => Math.floor(Date.parse(r.updated) / 60_000) === Math.floor(latest / 60_000));
  const rows = aligned.filter((r) => expirations.includes(r.expiration));
  const byStrike = (contracts: PositionContract[]) => {
    return [...new Set(contracts.map((r) => r.strike))].sort((a, b) => a - b).map((strike) => {
      const side = (kind: "call" | "put") => {
        const rs = contracts.filter((r) => r.strike === strike && r.side === kind);
        // A missing side is not a known zero; an explicit zero-OI contract contributes zero.
        const oi = rs.length && rs.every((r) => nonnegative(r.openInterest)) ? rs.reduce((n, r) => n + r.openInterest!, 0) : null;
        const gamma = oi !== null && positive(chain.underlyingPrice) && rs.every((r) => r.openInterest === 0 || nonnegative(r.gamma))
          ? rounded(rs.reduce((n, r) => n + (r.openInterest === 0 ? 0 : r.gamma! * r.openInterest! * 100 * chain.underlyingPrice ** 2 * .01), 0)) : null;
        return { openInterest: oi, dollarGammaPer1Pct: gamma };
      };
      const call = side("call"), put = side("put");
      return { strike, call, put, assumedDealerGammaPer1Pct: call.dollarGammaPer1Pct !== null && put.dollarGammaPer1Pct !== null ? rounded(call.dollarGammaPer1Pct - put.dollarGammaPer1Pct) : null };
    });
  };
  const strikes = byStrike(rows);
  const wall = (side: "call" | "put") => {
    if (!strikes.length || nearest.filter((r) => r.side === side).length !== rows.filter((r) => r.side === side).length || strikes.some((r) => r[side].dollarGammaPer1Pct === null)) return null;
    const max = Math.max(...strikes.map((r) => r[side].dollarGammaPer1Pct!));
    return max > 0 ? { strikes: strikes.filter((r) => r[side].dollarGammaPer1Pct === max).map((r) => r.strike), dollarGammaPer1Pct: max } : null;
  };
  return {
    asOf: Number.isFinite(latest) ? new Date(latest).toISOString() : null, snapshotAsOf: chain.asOf,
    source: chain.source, underlyingPrice: positive(chain.underlyingPrice) ? chain.underlyingPrice : null, underlyingAsOf: chain.underlyingAsOf ?? null,
    assumption: "Published GEX convention: call open interest counts as dealer-long gamma (+); put open interest as dealer-short gamma (−). This is assumed positioning, not observed dealer holdings. Per-strike call/put dollar gamma remain separate positive gross amounts so callers can apply another view.",
    method: "Provider gamma × open interest × standard 100-share multiplier × underlying price² × 0.01; USD delta change per 1% spot move. netDealerGammaPer1Pct is net GEX: unrounded call exposures minus put exposures, rounded once after summing. Walls are the strike(s) with largest gross call/put dollar gamma across the nearest three available unexpired expirations, not support/resistance. OI is the provider's last reported OI, not intraday trading; its effective date is not supplied. Only the freshest quote minute is combined; missing OI/Greeks or excluded older quotes in selected expiries leave totals/walls null, not zero.",
    coverage: { received: chain.contracts.length, aligned: aligned.length, selected: rows.length, excludedOtherMinutes: dedup.size - aligned.length, selectedExpiryContracts: nearest.length, excludedSelectedOtherMinutes: nearest.length - rows.length, usableGamma: rows.filter((r) => nonnegative(r.openInterest) && (r.openInterest === 0 || nonnegative(r.gamma))).length },
    netDealerGammaPer1Pct: strikes.length && nearest.length === rows.length && strikes.every((r) => r.assumedDealerGammaPer1Pct !== null) ? rounded(rows.reduce((n, r) => n + (r.openInterest === 0 ? 0 : (r.side === "call" ? 1 : -1) * r.gamma! * r.openInterest! * 100 * chain.underlyingPrice ** 2 * .01), 0)) : null,
    zeroGamma: gammaFlip(rows, latest, chain.underlyingPrice, nearest.length === rows.length),
    callWall: wall("call"), putWall: wall("put"), strikes,
    expirations: expirations.map((expiration) => ({ expiration, strikes: byStrike(rows.filter((r) => r.expiration === expiration)) })),
    ...(!rows.length ? { unavailable: "No dated, unexpired standard contracts." } : {}),
  };
}

function stored(symbol: string): Chain | undefined {
  const own = join(config().dataDir, "options-chain", symbol);
  const dirs = [join(config().dataDir, "cache", "positioning", symbol), existsSync(own) ? own : join(config().omlDir, "data", "options-chain", symbol)];
  const candidates: Chain[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse()) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
        if (dir === dirs[0]) { candidates.push(raw as Chain); break; }
        if (raw.greeksProvenance?.source !== "provider") continue;
        // OCC roots containing a digit are adjusted contracts, whose multiplier is not known here.
        const contracts: PositionContract[] = (raw.contracts ?? []).filter((r: any) => /^[A-Z. ]+\d{6}[CP]\d{8}$/.test(r.occSymbol ?? "") && ["C", "P"].includes(r.right)).map((r: any) => ({
          id: r.occSymbol, expiration: r.expiration, side: r.right === "C" ? "call" : "put", strike: r.strike,
          openInterest: r.openInterest, gamma: r.gamma, iv: r.impliedVolatility, expirationTime: r.expirationTime, updated: r.quoteAsOf ?? raw.asOf,
        }));
        candidates.push({ asOf: raw.asOf, underlyingPrice: raw.underlyingPrice, underlyingAsOf: raw.underlyingAsOf, contracts, source: "stored provider chain" });
        break;
      } catch { /* An interrupted snapshot does not hide older valid snapshots. */ }
    }
  }
  return candidates.filter((r) => Number.isFinite(Date.parse(r.asOf)) && Date.parse(r.asOf) <= Date.now()).sort((a, b) => Date.parse(b.asOf) - Date.parse(a.asOf))[0];
}

export async function optionPositioning(symbol: string, refresh = false) {
  symbol = symbol.toUpperCase();
  let chain = stored(symbol), refreshUnavailable: string | undefined;
  if (refresh) {
    try {
      const today = sessionClock(new Date().toISOString()).date;
      const to = new Date(Date.parse(today) + 180 * 864e5).toISOString().slice(0, 10);
      const c = await get(`/v1/options/chain/${encodeURIComponent(symbol)}/`, { expiration: "all", from: today, to, nonstandard: "false", mode: "cached", columns: "optionSymbol,expiration,side,strike,openInterest,gamma,iv,underlyingPrice,updated" }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 360 });
      const contracts: PositionContract[] = [];
      for (let i = 0; i < (c.optionSymbol?.length ?? 0); i++) {
        const updated = time(c.updated?.[i]), expiration = time(c.expiration?.[i])?.slice(0, 10), side = c.side?.[i];
        if (!updated || !expiration || (side !== "call" && side !== "put")) continue;
        contracts.push({ id: String(c.optionSymbol![i]), expiration, expirationTime: time(c.expiration?.[i]), side, strike: c.strike?.[i] as number, openInterest: c.openInterest?.[i] as number | undefined, gamma: c.gamma?.[i] as number | undefined, iv: c.iv?.[i] as number | undefined, updated });
      }
      if (!contracts.length) throw new Error("Provider returned no dated standard option contracts.");
      const prices = new Set((c.underlyingPrice ?? []).filter(positive));
      chain = { asOf: new Date().toISOString(), underlyingPrice: prices.size === 1 ? [...prices][0]! : NaN, contracts, source: "MarketData cached provider chain" };
      const dir = join(config().dataDir, "cache", "positioning", symbol); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${today}.json`), JSON.stringify(chain));
    } catch (e) { refreshUnavailable = (e as Error).message; }
  }
  return { symbol, ...(chain ? positioningView(chain, sessionClock(new Date().toISOString()).date) : { unavailable: "No stored provider-Greek chain. Optional fetch=true costs up to one credit per symbol." }), ...(refreshUnavailable ? { refreshUnavailable } : {}),
    costEstimate: { maxNewRequests: refresh ? 1 : 0, maxNewCredits: refresh ? 1 : 0, refreshCreditsPerSymbol: 1, note: "Stored chains and cache hits cost zero. Cached both-side Greeks/OI without price fields cost one credit per symbol; no per-contract requests." } };
}

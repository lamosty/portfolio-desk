import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeHolderJson } from "../big-holders";
import { politeFetch } from "./polite-http";

const DAY = 86_400_000;
export type FundSource = { symbol: string; url: string; terms: string; allowed: boolean; reason: string };
// Selection is dated 2026-11-27, by reported assets; terms were read before collection.
// Permission must be established here before any issuer request, including a manual label import.
export const BITCOIN_FUNDS: FundSource[] = [
  { symbol: "IBIT", url: "https://www.ishares.com/us/products/333011/ishares-bitcoin-trust-etf", terms: "https://www.blackrock.com/corporate/compliance/terms-and-conditions", allowed: false, reason: "automated monitoring requires permission" },
  { symbol: "FBTC", url: "https://www.fidelity.com/etfs/fbtc", terms: "https://pcs.fidelity.com/public/nb/default/resourceslibrary/articles/termsofuse", allowed: false, reason: "automated or repeated access requires approval" },
  { symbol: "GBTC", url: "https://etfs.grayscale.com/gbtc", terms: "https://www.grayscale.com/terms-of-service", allowed: false, reason: "automated monitoring forbidden" },
  { symbol: "BTC", url: "https://etfs.grayscale.com/btc", terms: "https://www.grayscale.com/terms-of-service", allowed: false, reason: "automated monitoring forbidden" },
  { symbol: "ARKB", url: "https://www.21shares.com/en-us/product/arkb", terms: "https://www.21shares.com/en-us/terms-of-use", allowed: false, reason: "occasional-use license does not authorize daily collection" },
];
const observationSchema = z.object({ symbol: z.string(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), btc: z.number().nonnegative(),
  shares: z.number().positive().nullable(), perShare: z.number().positive().nullable(), source: z.string().url(), readAt: z.number().nonnegative() });
export type FundObservation = z.infer<typeof observationSchema>;
const stateSchema = z.object({ version: z.literal(1), attempted: z.record(z.string(), z.string()), observations: z.array(observationSchema).max(5_000), errors: z.array(z.string()) });
export type FundState = z.infer<typeof stateSchema>;
export function readFundState(root: string): FundState {
  const file = join(root, "bitcoin-funds.json");
  return existsSync(file) ? stateSchema.parse(JSON.parse(readFileSync(file, "utf8"))) : { version: 1, attempted: {}, observations: [], errors: [] };
}
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Issuer-reported BTC is preferred. Share counts let us separate creations from fee erosion.
 * Holdings deltas include fees and are explicitly proxies, not exact creations/redemptions. */
export function fundChanges(observations: FundObservation[], symbol: string) {
  const rows = [...new Map(observations.filter(o => o.symbol === symbol).map(o => [o.date, o])).values()].sort((a, b) => a.date.localeCompare(b.date));
  return rows.slice(1).map((current, i) => { const prior = rows[i]!, days = (Date.parse(current.date) - Date.parse(prior.date)) / DAY;
    const shares = current.shares !== null && prior.shares !== null && current.perShare !== null;
    const next = new Date(prior.date); do { next.setUTCDate(next.getUTCDate() + 1); } while ([0, 6].includes(next.getUTCDay()));
    return { date: current.date, btc: shares ? (current.shares! - prior.shares!) * current.perShare! : current.btc - prior.btc,
      basis: shares ? "shares created/redeemed times BTC per share" : "reported holdings change including fees", complete: days > 0 && isoDay(next.getTime()) === current.date };
  });
}

export async function refreshBitcoinFunds(o: { root: string; now: number; signal: AbortSignal; dryRun?: boolean;
  sources?: FundSource[]; request?: (url: string, init?: RequestInit) => Promise<Response>; parse?: (source: FundSource, body: string, at: number) => FundObservation }) {
  const state = readFundState(o.root), today = isoDay(o.now); state.errors = [];
  for (const source of o.sources ?? BITCOIN_FUNDS) {
    if (!source.allowed || state.attempted[source.symbol] === today) continue;
    state.attempted[source.symbol] = today;
    if (!o.dryRun) writeHolderJson(o.root, "bitcoin-funds.json", state);
    try {
      // A newly licensed issuer also needs an explicit parser; never guess a number from page prose.
      if (!o.parse) throw new Error("Issuer parser has not been installed");
      const r = await (o.request ?? politeFetch)(source.url, { signal: o.signal, redirect: "error" });
      if (!r.ok) { void r.body?.cancel(); throw new Error("Issuer request failed"); }
      const row = observationSchema.parse(o.parse(source, await r.text(), o.now));
      if (row.symbol !== source.symbol || row.source !== source.url || row.date > today || o.now - Date.parse(row.date) > 7 * DAY) throw new Error("Issuer date or identity invalid");
      state.observations = [...state.observations.filter(x => x.symbol !== row.symbol || x.date !== row.date), row].filter(x => o.now - Date.parse(x.date) <= 400 * DAY);
    } catch { state.errors.push(`${source.symbol}: issuer reading unavailable; retained earlier observations.`); }
  }
  if (!o.dryRun) writeHolderJson(o.root, "bitcoin-funds.json", state);
  return state;
}

export function formatBitcoinFunds(state: FundState, now: number, sources = BITCOIN_FUNDS, onchain: Record<string, number> = {}): string {
  const yesterday = isoDay(now - DAY), entries: string[] = []; let total = 0, five = 0, covered = 0, fiveCovered = 0;
  for (const s of sources) {
    const chain = `labelled on-chain ${onchain[s.symbol] === undefined ? "unavailable" : `${(onchain[s.symbol]! / 1e8).toFixed(2)} BTC`}`;
    if (!s.allowed) { entries.push(`${s.symbol} not covered (${s.reason}); ${chain}`); continue; }
    const changes = fundChanges(state.observations, s.symbol), last = changes.find(c => c.date === yesterday);
    const recent = changes.filter(c => c.date <= yesterday).slice(-5);
    if (last?.complete) { total += last.btc; covered++; }
    if (recent.length === 5 && recent.every(c => c.complete) && recent.at(-1)?.date === yesterday) { five += recent.reduce((n, c) => n + c.btc, 0); fiveCovered++; }
    entries.push(`${s.symbol} ${last?.complete ? `${last.btc.toFixed(2)} BTC (${last.basis})` : "unavailable"}; ${chain}`);
  }
  return `Bitcoin fund flows, ${yesterday}: ${entries.join("; ")}. Total ${covered ? `${total.toFixed(2)} BTC across ${covered}/${sources.length} funds` : "unavailable"}; 5-day sum ${fiveCovered ? `${five.toFixed(2)} BTC across ${fiveCovered}/${sources.length} funds` : "unavailable"}. Context only, no tested edge. Holdings changes can include fees; missing days are not zero flows.`;
}

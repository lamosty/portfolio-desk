import { savedPriceWatch, refreshSymbols } from "../price-watch";
import { readJournal } from "../idea-journal";
import { config } from "../config";
import { cachedQuote, earnings } from "../data/marketdata";
import { beforeResults } from "../data/earnings";
import { heldWeights } from "./shared";
import { freshnessFields } from "../data/freshness";


// ---------- quotes ----------

export async function priceWatchTool(args: { refresh?: boolean; limit?: number }) {
  let refresh: unknown;
  if (args.refresh) {
    const journal = readJournal(config().dataDir);
    const selected = refreshSymbols(journal.ideas, Object.fromEntries(journal.ideas.map(i => [i.symbol, cachedQuote(i.symbol)])), Date.now(), config().marketdata.maxQuoteSymbols);
    // Same finite process-owned refresh as the runner: deadline tears down the
    // provider child rather than leaving a raced request in the background.
    const { boundedQuoteRefresh } = await import("../price-watch-runner");
    refresh = { ...await boundedQuoteRefresh(selected.symbols, AbortSignal.timeout(30_000)), skipped: selected.skipped };
  }
  const watch = savedPriceWatch(config().dataDir, Date.now(), args.limit);
  const held = await heldWeights();
  const results = new Map(await Promise.all([...new Set(watch.plans.filter(p => held.has(p.decision.symbol) && (/^(sell|trim|exit|reduce|cut)\b/i.test(p.decision.action) || p.decision.exitPrice !== undefined)).map(p => p.decision.symbol))].map(async sym => {
    try { return [sym, beforeResults(await earnings(sym))] as const; }
    catch { return [sym, undefined] as const; }
  })));
  return { ...watch, plans: watch.plans.map(p => {
    const upcoming = results.get(p.decision.symbol);
    const marked = discoveryFreshness(p);
    return upcoming ? { ...marked, beforeResults: upcoming, note: upcoming.note } : marked;
  }), ...(refresh ? { refresh } : {}) };
}

/** A plan's discovery price from a dated snapshot says late during US regular hours
 * (src/data/freshness.ts); an end-of-day discovery is already labelled by its basis. */
export function discoveryFreshness<T extends { discovery?: { at: string; basis: string } | null }>(plan: T, now?: string): T {
  const d = plan.discovery;
  return d && d.basis === "dated_snapshot_not_trigger" ? { ...plan, discovery: { ...d, ...freshnessFields(d.at, now) } } : plan;
}

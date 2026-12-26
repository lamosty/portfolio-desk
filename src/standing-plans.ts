import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "./config";
import { addDays } from "./mirror";
import { deskHistoryBars } from "./data/bars";
import { flexPositions, flexTrades, type FlexTrade } from "./data/flex";
import { savedAccountReadings, readingFillDate, establishedAccount } from "./data/account-readings";
import type { LiveSnapshot } from "./data/ibkr";
import { standingPlanScores, standingPlanRow, standingPlanStatus, scoreDescription } from "./calc/standing-plans";
import { standingPlanIdentity } from "./calc/standing-plan-evidence";
import { standingPlanSteps, stepBudget } from "./calc/standing-plan-steps";
import { savedStandingPlanEvidence, savedPlanRatios, savedPlanPurchaseFacts, savedPlanNativeInputs } from "./data/standing-plan-evidence";
import { BTC_BAND_RULE_DESCRIPTION, readBtcBandRuleView } from "./data/btc-band-view";
import { loadStandingPlanOverrides } from "./store-readers";
import { standingPlanOverrideFor } from "./agreements";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; } catch { return false; }
});
const positive = z.number().positive().finite();
const currency = z.string().regex(/^[A-Z]{3}$/);
const schema = z.array(z.object({
  planId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/).optional(),
  name: z.string().min(1).max(120), confirmedOn: date, firstWeek: date,
  instruments: z.array(z.object({ symbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 .^/\-]{0,31}$/), currency, conId: z.number().int().positive().optional() })).min(1),
  scoreSymbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 .^/\-]{0,31}$/),
  averageBars: z.number().int().min(1).max(10000), rankBars: z.number().int().min(30).max(10000),
  weekStartDay: z.number().int().min(0).max(6), timeZone: z.string().refine(s => { try { new Intl.DateTimeFormat("en", { timeZone: s }); return true; } catch { return false; } }),
  weeklyBaseAmount: positive, currency, goalValue: positive.optional(),
  goal: z.object({ amount: positive, currency }).strict().optional(),
  table: z.array(z.object({ min: z.number().min(0).max(100), max: z.number().positive().max(100.0000001),
    multiplier: z.number().nonnegative().finite().optional(), instruction: z.literal("review a sale").optional() })).min(1).max(100),
  doneBand: z.tuple([positive, positive]),
}).superRefine((p, ctx) => {
  if (new Date(`${p.firstWeek}T00:00:00Z`).getUTCDay() !== p.weekStartDay || p.confirmedOn > p.firstWeek
    || p.doneBand[0] > 100 || p.doneBand[1] < 100 || p.doneBand[0] > p.doneBand[1]
    || new Set(p.instruments.map(i => `${i.symbol}:${i.currency}`)).size !== p.instruments.length)
    ctx.addIssue({ code: "custom", message: "Invalid standing plan." });
  let end = 0;
  for (const r of p.table) {
    if (r.min !== end || r.max <= r.min || (r.multiplier === undefined) === (r.instruction === undefined))
      ctx.addIssue({ code: "custom", message: "Invalid standing plan table." });
    end = r.max;
  }
  if (end <= 100) ctx.addIssue({ code: "custom", message: "Standing plan table must include 100." });
})).superRefine((plans, ctx) => {
  const ids = plans.flatMap(p => p.planId ? [p.planId] : []);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "Standing plan IDs must be unique." });
});
export type StandingPlan = z.infer<typeof schema>[number];
const dayFormats = new Map<string, Intl.DateTimeFormat>();
const dayAt = (at: string, timeZone: string) => {
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormats.set(timeZone, format);
  }
  return format.format(new Date(at));
};
const money = (n: number) => Math.round(n * 100) / 100;
const validRate = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
// One contract can trade under several local symbols, so a known contract id decides;
// use the symbol only when no contract id is known.
const matches = (p: StandingPlan, t: { symbol: string; currency: string; conId?: number; assetClass?: string; secType?: string }) =>
  (t.assetClass ?? t.secType ?? "STK") === "STK" && p.instruments.some(i => i.currency === t.currency && (i.conId !== undefined && t.conId !== undefined ? i.conId === t.conId : i.symbol === t.symbol));
/** Contract ids the broker's trade record pairs with one local symbol and currency, for fills read without one. */
export function tradeContractIds(trades: Pick<FlexTrade, "symbol" | "currency" | "conId">[]) {
  const seen = new Map<string, Set<number>>();
  for (const t of trades) if (t.conId !== undefined) { const key = `${t.symbol}|${t.currency}`; if (!seen.has(key)) seen.set(key, new Set()); seen.get(key)!.add(t.conId); }
  return new Map([...seen].flatMap(([key, ids]) => ids.size === 1 ? [[key, [...ids][0]!] as const] : []));
}

export type PlanEvidence = {
  now: string; history: ReturnType<typeof flexTrades>; historyBaseCurrency?: string;
  readings: LiveSnapshot[];
  /** Local symbol and currency to contract id, from the trade record (tradeContractIds). */
  contractIds?: Map<string, number>;
};

/** Full ledger is returned to callers; whats_new exposes only four recent rows.
 * Fills are used only beyond statement coverage, with native IDs deduplicated across
 * retained readings. Historical statement FX and reading-time fill FX stay distinct. */
export function standingPlanLedger(plan: StandingPlan, priceBars: Parameters<typeof standingPlanScores>[0], evidence: PlanEvidence) {
  const today = dayAt(evidence.now, plan.timeZone), hist = evidence.history;
  const scores = standingPlanScores(priceBars.filter(b => b.date <= today), plan.averageBars, plan.rankBars);
  const readings = evidence.readings.filter(s => s.fetchedAt <= evidence.now).toSorted((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  const latest = readings.at(-1);
  const fills = new Map<string, { reading: LiveSnapshot; fill: LiveSnapshot["fills"][number]; date: string }>();
  // Without execution IDs, use only the newest read for a date; never deduplicate by price/size.
  const newestPerDay = new Map<string, LiveSnapshot>();
  for (const s of readings) newestPerDay.set(dayAt(s.fetchedAt, "America/New_York"), s);
  const withContract = <T extends { symbol: string; currency: string; conId?: number }>(fill: T): T => {
    const conId = fill.conId ?? evidence.contractIds?.get(`${fill.symbol}|${fill.currency}`);
    return conId === undefined ? fill : { ...fill, conId };
  };
  for (const s of readings) for (let index = 0; index < s.fills.length; index++) {
    const fill = withContract(s.fills[index]!), date = readingFillDate(fill);
    if (!date || date <= (hist?.coveredUntil ?? "") || date > today) continue;
    if (!fill.execId && newestPerDay.get(date) !== s) continue;
    fills.set(fill.execId ?? `${s.fetchedAt}:${index}`, { reading: s, fill, date });
  }
  // A timestamp without an established trading date cannot certify an empty
  // unreported interval. Native execution identity can resolve it from a dated
  // retained fill or the authoritative statement; otherwise keep the gap visible.
  const undatedFills = readings.flatMap(reading => reading.fills.filter(fill =>
    matches(plan, withContract(fill)) && !readingFillDate(fill)
    && dayAt(reading.fetchedAt, "America/New_York") > (hist?.coveredUntil ?? "")
    && (!fill.execId || !fills.has(fill.execId) && !hist?.trades.some(t => t.execId === fill.execId))));
  const ledger = [];
  for (let week = plan.firstWeek; week <= today; week = addDays(week, 7)) {
    const end = addDays(week, 6), through = end < today ? end : today;
    const point = scores.findLast(s => s.date < week), row = point ? standingPlanRow(point.score, plan.table) : null;
    const scheduled = row ? plan.weeklyBaseAmount * (row.multiplier ?? 0) : null;
    let bought = 0, sold = 0, conversionMissing = false;
    const rateSources = new Set<string>(), sources = new Set<string>();
    const executions: { date: string; symbol: string; conId?: number; assetClass?: string; secType?: string; side: string; quantity: number; price: number; currency: string; rate: number | null; amount: number | null; rateSource: string }[] = [];
    const add = (t: Pick<FlexTrade, "date" | "symbol" | "currency" | "quantity" | "price" | "side">, rate: number | undefined, source: string) => {
      const useRate = t.currency === plan.currency ? 1 : rate;
      const rateSource = t.currency === plan.currency ? "Same currency; no conversion." : source;
      const amount = validRate(useRate) ? Math.abs(t.quantity * t.price) * useRate : null;
      if (amount === null) conversionMissing = true;
      else if (t.side === "BUY") bought += amount; else sold += amount;
      rateSources.add(rateSource);
      executions.push({ ...t, rate: useRate ?? null, amount: amount === null ? null : money(amount), rateSource });
    };
    for (const t of hist?.trades ?? []) {
      if (t.date < week || t.date > through || !matches(plan, t) || (hist?.account && t.account && t.account !== hist.account)) continue;
      sources.add("Broker trade record");
      add(t, evidence.historyBaseCurrency === plan.currency ? t.fxRateToBase : undefined, "Broker execution-day exchange rate in the trade record.");
    }
    for (const { fill, date, reading } of fills.values()) {
      if (date < week || date > through || !matches(plan, fill)) continue;
      sources.add("Saved execution fills");
      add({ ...fill, date, side: ["SELL", "SLD"].includes(fill.side) ? "SELL" : "BUY" }, reading.baseCurrency === plan.currency ? reading.fx[fill.currency] : undefined,
        `Saved account exchange rate at ${reading.fetchedAt}; estimate, not execution-day broker FX.`);
    }
    let covered = true, undatedCoverage = false, evidenceThrough: string | null = null;
    const missingDays: string[] = [];
    for (let d = week; d <= through; d = addDays(d, 1)) {
      if (hist?.coveredFrom && hist.coveredFrom <= d && hist.coveredUntil >= d) {
        sources.add("Broker trade record"); evidenceThrough = d;
      } else if (d === today && latest && dayAt(latest.fetchedAt, "America/New_York") === d && dayAt(latest.fetchedAt, plan.timeZone) === d) {
        if (undatedFills.length) {
          covered = false; undatedCoverage = true; missingDays.push(d);
          sources.add("Saved execution fills with unavailable trading dates");
        } else {
          sources.add("Saved execution fills through the account reading"); evidenceThrough = d;
        }
      } else { covered = false; missingDays.push(d); }
    }
    // Holdings changes can show net units, but cannot certify absence of purchases:
    // a buy and sale can cancel, and transfers are not executions. Never manufacture
    // gross purchases or a "not bought" verdict from unchanged holdings.
    let holdingChange = null;
    if (missingDays.length && latest) {
      const before = readings.findLast(s => dayAt(s.fetchedAt, plan.timeZone) < missingDays[0]!);
      if (before && dayAt(before.fetchedAt, plan.timeZone) >= addDays(week, -1) && dayAt(latest.fetchedAt, plan.timeZone) <= end) {
        const changes = plan.instruments.map(i => {
          const a = before.positions.find(p => matches({ ...plan, instruments: [i] }, p));
          const b = latest.positions.find(p => matches({ ...plan, instruments: [i] }, p));
          const units = (b?.quantity ?? 0) - (a?.quantity ?? 0);
          const rate = i.currency === plan.currency ? 1 : latest.baseCurrency === plan.currency ? latest.fx[i.currency] : undefined;
          return { symbol: i.symbol, units, estimatedNetValue: b && validRate(rate) ? money(units * b.marketPrice * rate) : units === 0 ? 0 : null };
        });
        holdingChange = { from: before.fetchedAt, through: latest.fetchedAt, changes,
          basis: "Change in saved holdings, valued at the later account mark and exchange rate. Net estimate only; purchases, sales and transfers cannot be separated." };
        sources.add("Saved holdings change; net estimate only");
      }
    }
    const knownBought = conversionMissing ? null : money(bought), knownSold = conversionMissing ? null : money(sold);
    const units = plan.instruments.map(i => {
      const trades = executions.filter(t => matches({ ...plan, instruments: [i] }, t));
      const bought = trades.filter(t => t.side === "BUY").reduce((s, t) => s + Math.abs(t.quantity), 0);
      const sold = trades.filter(t => t.side === "SELL").reduce((s, t) => s + Math.abs(t.quantity), 0);
      return { symbol: i.symbol, currency: i.currency, bought, sold, net: Math.round((bought - sold) * 1e8) / 1e8 };
    });
    const net = knownBought === null || knownSold === null ? null : money(knownBought - knownSold);
    // Units of different products are never added. A fully reversed acquisition is
    // zero progress even when its buy/sale cash flows leave a small gain or loss.
    const netAdded = units.some(u => u.net > 0) ? net : 0;
    const activityNote = units.some(u => u.bought > 0) && units.every(u => u.net <= 0)
      ? "Bought and sold again; no net units added to the plan." : units.some(u => u.sold > 0) && !units.some(u => u.bought > 0)
      ? "Sales only; net units and cash flow are negative." : null;
    // Executions already seen are facts. Days the broker statement has not reached yet can only add
    // executions the desk has not seen, so a lagging statement never overrides a seen purchase: seen
    // net additions decide bought or partly bought, and only a week with none seen stays unknown.
    const seenOnly = !covered && !conversionMissing && netAdded !== null && netAdded > 0 && scheduled !== null;
    const adherence = scheduled === null || netAdded === null || !covered ? null : scheduled === 0 ? "No purchase scheduled" :
      netAdded >= scheduled * plan.doneBand[0] / 100 && netAdded <= scheduled * plan.doneBand[1] / 100 ? "Within the done band" :
      netAdded > scheduled * plan.doneBand[1] / 100 ? "Above the done band" : "Below the done band";
    ledger.push({ week, through, score: point ? { ...point, row } : null, multiplier: row?.multiplier ?? null,
      instruction: row?.instruction ?? null, scheduled: scheduled === null ? null : money(scheduled),
      bought: knownBought, sold: knownSold, net, units, activityNote,
      status: standingPlanStatus(scheduled, netAdded, (covered || seenOnly) && !conversionMissing, plan.doneBand), adherence,
      evidence: { sources: [...sources], through: evidenceThrough, complete: covered, missingDays, rateSources: [...rateSources],
        statementThrough: hist?.coveredUntil || null, ...(seenOnly ? { statusFromSeenExecutions: true } : {}),
        ...(latest && through === today ? { fillsAsOf: latest.fetchedAt } : {}), ...(undatedCoverage || conversionMissing ? { note: [
          ...(undatedCoverage ? ["A matching saved execution has no established trading date. The unreported interval cannot certify purchases or their absence."] : []),
          ...(conversionMissing ? ["A matching execution has no verified conversion into the plan currency; totals are unavailable."] : []),
        ].join(" ") } : {}) },
      holdingChange, executions });
  }
  return ledger;
}

/** Every plan's instruments with their saved broker identities; none when the file is absent or invalid. */
export function standingPlanInstruments(dataDir = config().dataDir): StandingPlan["instruments"] {
  try { return schema.parse(JSON.parse(readFileSync(join(dataDir, "standing-plans.json"), "utf8"))).flatMap(p => p.instruments); }
  catch { return []; }
}
export function standingPlans(setupNotes: string[], now = new Date().toISOString(), options: { detail?: boolean; dataDir?: string } = {}) {
  const dataDir = options.dataDir ?? config().dataDir;
  let plans: StandingPlan[];
  try { plans = schema.parse(JSON.parse(readFileSync(join(dataDir, "standing-plans.json"), "utf8"))); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") setupNotes.push("Standing plans setup: standing-plans.json could not be read or is malformed. Use the documented example and check the dates, windows, currency and contiguous table. No private values are shown.");
    return [];
  }
  if (!plans.length) return [];
  const overridesRes = loadStandingPlanOverrides(dataDir);
  const pauseUnverified = !overridesRes.ok;
  if (pauseUnverified) {
    setupNotes.push("Standing plans: the agreements store is unavailable; plan pauses could not be verified and no amount is scheduled.");
  }
  const overrides = overridesRes.ok ? overridesRes.overrides : [];
  const scoped = options.dataDir !== undefined;
  const nowMs = Number.isFinite(Date.parse(now)) ? Date.parse(now) : undefined;
  try {
    const account = flexPositions(options.dataDir);
    const readings = savedAccountReadings(account?.account, undefined, undefined, scoped || nowMs !== undefined ? { dataDir: options.dataDir, nowMs } : undefined);
    const latest = readings.at(-1);
    const owner = establishedAccount(account?.account, scoped);
    const saved = savedStandingPlanEvidence(owner, readings, now, options.dataDir), budget = stepBudget();
    const identities = plans.map(standingPlanIdentity);
    const allTrades = flexTrades("0000-01-01", undefined, options.dataDir);
    const contractIds = tradeContractIds(owner && allTrades && allTrades.account === owner ? allTrades.trades : []);
    return plans.map(plan => {
      const rawHistory = flexTrades(plan.firstWeek, undefined, options.dataDir), scope = establishedAccount(account?.account, scoped);
      const history = scope && rawHistory?.account === scope ? rawHistory : undefined;
      const priceBars = deskHistoryBars(plan.scoreSymbol, options.dataDir);
      const ledger = standingPlanLedger(plan, priceBars, { now, history, historyBaseCurrency: account?.baseCurrency, readings, contractIds });
      const today = dayAt(now, plan.timeZone);
      const currentScore = standingPlanScores(priceBars.filter(b => b.date <= today), plan.averageBars, plan.rankBars).at(-1);
      const identity = standingPlanIdentity(plan), ambiguous = identities.filter(i => i.planId === identity.planId).length !== 1;
      const ratios = savedPlanRatios(plan, saved);
      const indicativeSteps = standingPlanSteps(priceBars.filter(b => b.date <= today), {
        referenceSymbol: plan.scoreSymbol, averageBars: plan.averageBars, rankBars: plan.rankBars, table: plan.table,
        ...savedPlanNativeInputs(plan, currentScore?.date, saved, options.dataDir), detail: options.detail }, budget);
      let value = 0, valuationAvailable = !!latest && latest.baseCurrency === plan.currency;
      for (const p of latest?.positions ?? []) if (matches(plan, p)) {
        const rate = p.currency === plan.currency ? 1 : latest?.fx[p.currency];
        if (!validRate(rate)) valuationAvailable = false; else value += p.marketValue * rate;
      }
      // Goal conversion uses only this reading's rates, including cross-currency goals.
      const goal = plan.goal ?? (plan.goalValue ? { amount: plan.goalValue, currency: plan.currency } : undefined);
      const goalRate = goal && latest ? goal.currency === latest.baseCurrency ? 1 : latest.fx[goal.currency] : undefined;
      let goalValue = 0, goalAvailable = !!latest && !!goal && validRate(goalRate);
      for (const p of latest?.positions ?? []) if (matches(plan, p)) {
        const rate = p.currency === latest?.baseCurrency ? 1 : latest?.fx[p.currency];
        if (!validRate(rate) || !validRate(goalRate)) goalAvailable = false;
        else goalValue += p.marketValue * rate / goalRate;
      }
      const goalProgressPct = goalAvailable && goal ? money(goalValue / goal.amount * 100) : null;
      const nav = latest?.netLiquidationAvailable === false ? undefined : latest?.netLiquidation;
      const current = ledger.at(-1);
      const purchaseFacts = current ? savedPlanPurchaseFacts(plan, current, saved) : null;
      const pageScheduledPct = current?.scheduled !== null && current?.scheduled !== undefined && ratios.weeklyBasePctPortfolio !== null
        ? current.scheduled / plan.weeklyBaseAmount * ratios.weeklyBasePctPortfolio : null;
      const scheduled = ledger.every(w => w.scheduled !== null) ? money(ledger.reduce((s, w) => s + w.scheduled!, 0)) : null;
      const complete = ledger.every(w => w.evidence.complete && w.bought !== null && w.sold !== null);
      const bought = complete ? money(ledger.reduce((s, w) => s + w.bought!, 0)) : null;
      const sold = complete ? money(ledger.reduce((s, w) => s + w.sold!, 0)) : null;
      const net = bought === null || sold === null ? null : money(bought - sold);
      const bitcoinPlan = /bitcoin|\bBTC/i.test(`${plan.name} ${plan.scoreSymbol}`);
      let bandRule: ReturnType<typeof readBtcBandRuleView> = null;
      if (bitcoinPlan && !ambiguous) {
        try { bandRule = readBtcBandRuleView(identity.planId, { baseCurrency: latest?.baseCurrency ?? plan.currency, navBase: nav ?? null, readingAt: latest?.fetchedAt ?? null }, dataDir); }
        catch { setupNotes.push("Standing plans: the saved bitcoin band rule could not be read; its lines, action and sale cash are unavailable."); }
      }
      const pauseOverride = standingPlanOverrideFor(overrides, { id: identity.planId, name: plan.name, configuredId: plan.planId !== undefined }, plans.map(p => p.name), identities.map(i => i.planId));
      const paused = pauseOverride?.status === "paused" && today >= pauseOverride.since
        ? { since: pauseOverride.since, words: pauseOverride.words, source: pauseOverride.source } : undefined;
      const effectiveScheduled = pauseUnverified ? null : paused ? 0 : current?.scheduled ?? null;
      return { name: plan.name, confirmedOn: plan.confirmedOn, currency: plan.currency,
        planId: ambiguous ? null : identity.planId, planIdentity: { origin: identity.origin, reason: ambiguous ? "ambiguous_identity" : null },
        ...(paused ? { paused } : {}),
        ...(pauseUnverified ? { pauseUnverified: true as const } : {}),
        ...ratios, indicativeSteps, bandRule,
        rule: `Each week starts on ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][plan.weekStartDay]} in ${plan.timeZone}. Multiply the weekly base amount of ${plan.weeklyBaseAmount} ${plan.currency} by the row for the last complete daily bar before that week. ${plan.doneBand[0]}–${plan.doneBand[1]}% of that amount in net additions counts as done. A sale row asks for review; it does not schedule a sale.${bitcoinPlan ? ` ${BTC_BAND_RULE_DESCRIPTION}` : ""}`,
        measure: scoreDescription(plan.averageBars),
        windows: { averageBars: plan.averageBars, rankBars: plan.rankBars, minimumReadings: 30, includesCurrentReading: true },
        scoreSymbol: plan.scoreSymbol, table: plan.table,
        currentScore: currentScore ? { ...currentScore, row: standingPlanRow(currentScore.score, plan.table) } : null,
        thisWeek: current ? {
          ...current,
          ...(pauseUnverified
            ? { status: "unverified" as const, scheduled: null, pauseVerificationError: overridesRes.error }
            : paused
              ? { status: "paused" as const, scheduled: 0, pausedSince: paused.since, pausedWords: paused.words }
              : {}),
          executions: undefined,
          scheduledPctPortfolio: effectiveScheduled === 0 ? 0 : effectiveScheduled !== null && nav && nav > 0 && latest?.baseCurrency === plan.currency ? money(effectiveScheduled / nav * 100) : null,
          purchaseFacts, pageScheduledPctPortfolio: pauseUnverified ? null : paused ? 0 : pageScheduledPct !== null && Number.isFinite(pageScheduledPct) ? pageScheduledPct : null,
        } : null,
        goal: goal ?? null, goalProgressPct,
        goalProgress: { value: goalAvailable ? money(goalValue) : null, goal: goal?.amount ?? null, currency: goal?.currency ?? null,
          progressPct: goalProgressPct,
          sharePctPortfolio: valuationAvailable && nav && nav > 0 ? money(value / nav * 100) : null,
          asOf: latest?.fetchedAt ?? null, source: "Saved account reading and its exchange rates",
          ...(!valuationAvailable ? { note: "No usable saved account reading in the plan currency; goal progress is unavailable." } : {}) },
        lastFourWeeks: ledger.slice(-4).map(({ executions, ...w }) => ({ ...w, purchaseFacts: savedPlanPurchaseFacts(plan, w, saved) })),
        totals: { since: plan.firstWeek, scheduled, bought, sold, net, difference: scheduled === null || net === null ? null : money(scheduled - net),
          observedBought: ledger.every(w => w.bought !== null) ? money(ledger.reduce((s, w) => s + w.bought!, 0)) : null,
          complete: bought !== null, note: "Difference is scheduled minus net additions. Totals show gross purchases, gross sales and their net. Uncovered weeks make the full total unavailable; observed purchases remain visible. Whether to make up any difference is the owner's decision." } };
    });
  } catch {
    setupNotes.push("Standing plans data: saved bars, trades or account readings could not be evaluated. Repair the saved evidence; other desk data remains available.");
    return [];
  }
}
